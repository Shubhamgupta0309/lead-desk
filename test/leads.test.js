import { test } from 'node:test';
import assert from 'node:assert/strict';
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
