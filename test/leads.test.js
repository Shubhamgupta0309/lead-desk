import { test } from 'node:test';
import assert from 'node:assert/strict';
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
