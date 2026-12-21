import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { startTestServer, addUser } from './helpers.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('daily summary includes late-night IST leads regardless of server TZ', async () => {
  const prevTZ = process.env.TZ;
  process.env.TZ = 'UTC';
  const t = await startTestServer({ clock: () => new Date('2026-05-02T03:30:00.000Z') }); // 09:00 IST on 2026-05-02
  try {
    const insert = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run('Too Early', 'early@mail.example', 'msg', 'sales', '2026-04-30T18:25:00.000Z'); // 2026-04-30 23:55 IST
    insert.run('Post Midnight', 'night@mail.example', 'msg', 'sales', '2026-04-30T20:00:00.000Z'); // 2026-05-01 01:30 IST
    insert.run('Midday', 'day@mail.example', 'msg', 'sales', '2026-05-01T06:30:00.000Z'); // 2026-05-01 12:00 IST
    insert.run('Late Evening', 'late@mail.example', 'msg', 'sales', '2026-05-01T18:00:00.000Z'); // 2026-05-01 23:30 IST
    insert.run('Next Day', 'today@mail.example', 'msg', 'sales', '2026-05-01T18:35:00.000Z'); // 2026-05-02 00:05 IST

    const res = await t.request('/api/internal/digest', { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.date, '2026-05-01');
    assert.deepEqual(
      res.body.leads.map((l) => l.name),
      ['Post Midnight', 'Midday', 'Late Evening'],
    );
  } finally {
    if (prevTZ === undefined) delete process.env.TZ;
    else process.env.TZ = prevTZ;
    await t.close();
  }
});

test('leads today counter persists across app restarts and resets at IST midnight', async () => {
  const prevTZ = process.env.TZ;
  process.env.TZ = 'UTC';
  let now = new Date('2026-05-01T18:00:00.000Z'); // 23:30 IST on 2026-05-01
  const t = await startTestServer({ clock: () => now });
  let server2;
  try {
    const createRes = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Night Lead', email: 'night2@mail.example', message: 'Hi' },
    });
    assert.equal(createRes.status, 201);

    // Simulate a cold start / second Lambda instance sharing the same SQLite database.
    const app2 = createApp({ db: t.db, clock: () => now });
    server2 = await new Promise((resolve) => {
      const s = app2.listen(0, () => resolve(s));
    });
    const base2 = `http://127.0.0.1:${server2.address().port}`;
    const statsOnInstance2 = await fetch(`${base2}/api/stats`).then((r) => r.json());
    assert.equal(statsOnInstance2.leadsToday, 1);

    // Advance past IST midnight (00:15 IST on 2026-05-02 = 2026-05-01T18:45:00Z).
    now = new Date('2026-05-01T18:45:00.000Z');
    const statsAfterMidnight = await fetch(`${base2}/api/stats`).then((r) => r.json());
    assert.equal(statsAfterMidnight.leadsToday, 0);
  } finally {
    if (server2) await new Promise((r) => server2.close(r));
    if (prevTZ === undefined) delete process.env.TZ;
    else process.env.TZ = prevTZ;
    await t.close();
  }
});

test('leads list avoids N+1 queries and uses indexes', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'member', team: 'sales' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');

    for (let i = 0; i < 200; i++) {
      const ownerId = i % 2 === 0 ? 2 : null;
      const created = new Date(Date.UTC(2026, 4, 1, 0, i)).toISOString();
      const { lastInsertRowid } = insertLead.run(`Lead ${i}`, `lead${i}@mail.example`, 'Message', 'sales', ownerId, created);
      for (let n = 0; n < i % 3; n++) {
        insertNote.run(lastInsertRowid, 2, `Note ${n}`, `Note ${n}`);
      }
    }

    let queryCount = 0;
    const origPrepare = t.db.prepare.bind(t.db);
    t.db.prepare = (sql) => {
      queryCount += 1;
      return origPrepare(sql);
    };

    const res = await t.request('/api/leads', { userId: 1 });
    t.db.prepare = origPrepare;

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 200);
    assert.ok(queryCount <= 2, `Expected <= 2 queries, got ${queryCount}`);

    // Lead 199 is newest (created at minute 199): ownerId null, 199 % 3 = 1 note
    assert.equal(res.body[0].name, 'Lead 199');
    assert.equal(res.body[0].owner_name, null);
    assert.equal(res.body[0].notes_count, 1);

    // Lead 198: ownerId 2 (User 2), 198 % 3 = 0 notes
    assert.equal(res.body[1].name, 'Lead 198');
    assert.equal(res.body[1].owner_name, 'User 2');
    assert.equal(res.body[1].notes_count, 0);
  } finally {
    await t.close();
  }
});

test('managers and members are restricted to authorized leads across list, detail, and notes', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
    addUser(t.db, { id: 4, role: 'member', team: 'sales' });
    addUser(t.db, { id: 5, role: 'member', team: 'sales' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const salesOwnId = Number(
      insertLead.run('Sales Own', 's1@mail.example', 'msg', 'sales', 4, '2026-05-01T10:00:00.000Z').lastInsertRowid,
    );
    const salesOtherId = Number(
      insertLead.run('Sales Other', 's2@mail.example', 'msg', 'sales', 5, '2026-05-01T10:01:00.000Z').lastInsertRowid,
    );
    const accountsId = Number(
      insertLead.run('Accounts Lead', 'a1@mail.example', 'msg', 'accounts', null, '2026-05-01T10:02:00.000Z')
        .lastInsertRowid,
    );

    const salesMgrList = await t.request('/api/leads', { userId: 2 });
    assert.equal(salesMgrList.status, 200);
    assert.deepEqual(
      salesMgrList.body.map((l) => l.name),
      ['Sales Other', 'Sales Own'],
    );

    const accountsMgrList = await t.request('/api/leads', { userId: 3 });
    assert.equal(accountsMgrList.status, 200);
    assert.deepEqual(
      accountsMgrList.body.map((l) => l.name),
      ['Accounts Lead'],
    );

    const salesMemberList = await t.request('/api/leads', { userId: 4 });
    assert.equal(salesMemberList.status, 200);
    assert.deepEqual(
      salesMemberList.body.map((l) => l.name),
      ['Sales Own'],
    );

    const adminList = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminList.status, 200);
    assert.equal(adminList.body.length, 3);

    // Cross-team detail & note creation must be denied
    const crossDetail = await t.request(`/api/leads/${accountsId}`, { userId: 2 });
    assert.equal(crossDetail.status, 404);

    const crossNote = await t.request(`/api/leads/${accountsId}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Unauthorized note' },
    });
    assert.equal(crossNote.status, 404);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(accountsId).n, 0);

    // Member cannot read another member's lead detail or add a note to it
    const otherDetail = await t.request(`/api/leads/${salesOtherId}`, { userId: 4 });
    assert.equal(otherDetail.status, 404);
    const ownDetail = await t.request(`/api/leads/${salesOwnId}`, { userId: 4 });
    assert.equal(ownDetail.status, 200);
  } finally {
    await t.close();
  }
});

test('migration backfills pre-existing note bodies into content without overwriting existing content', async () => {
  const db = openDb(':memory:');
  let server;
  try {
    // Simulate a production DB where 001..003 already ran:
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const file of ['001_init.sql', '002_notes.sql']) {
      db.exec(readFileSync(new URL(`../server/migrations/${file}`, import.meta.url), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, '2026-01-01T00:00:00.000Z');
    }

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run('Lead', 'l@mail.example', 'Hi', 'sales')
        .lastInsertRowid,
    );
    const legacyNoteId = Number(
      db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Legacy note body')
        .lastInsertRowid,
    );

    // Apply 003 (which already ran in production with the inverted WHERE clause)
    db.exec(readFileSync(new URL('../server/migrations/003_notes_content.sql', import.meta.url), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(
      '003_notes_content.sql',
      '2026-01-02T00:00:00.000Z',
    );
    const postNoteId = Number(
      db
        .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
        .run(leadId, 1, 'Old body', 'Edited content')
        .lastInsertRowid,
    );

    // Run remaining migrations (004+)
    migrate(db);

    assert.equal(db.prepare('SELECT content FROM notes WHERE id = ?').get(legacyNoteId).content, 'Legacy note body');
    assert.equal(db.prepare('SELECT content FROM notes WHERE id = ?').get(postNoteId).content, 'Edited content');

    const app = createApp({ db });
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/${leadId}`, {
      headers: { 'x-user-id': '1' },
    }).then((r) => r.json());

    assert.deepEqual(
      res.notes.map((n) => n.text),
      ['Legacy note body', 'Edited content'],
    );
  } finally {
    if (server) await new Promise((r) => server.close(r));
    db.close();
  }
});

test('concurrent and repeated submissions with the same submission_id create one lead and one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Repeat User',
      email: 'repeat@mail.example',
      message: 'Please call me',
      team: 'sales',
      submission_id: 'sub-uuid-1234',
    };

    // Simulate slow-connection double tap (concurrent requests) + a sequential retry
    const [r1, r2] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);
    const r3 = await t.request('/api/leads', { method: 'POST', body: payload });

    assert.ok([200, 201].includes(r1.status));
    assert.ok([200, 201].includes(r2.status));
    assert.equal(r3.status, 200);
    assert.equal(r2.body.id, r1.body.id);
    assert.equal(r3.body.id, r1.body.id);

    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

    // Submissions without submission_id continue to be accepted independently
    const a = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'One', email: 'one@mail.example', message: 'Hi 1' },
    });
    const b = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Two', email: 'two@mail.example', message: 'Hi 2' },
    });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 3);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 3);
  } finally {
    await t.close();
  }
});
