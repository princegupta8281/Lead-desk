import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers.js';

test('digest includes early IST leads when server TZ is UTC', async () => {
  const prevTz = process.env.TZ;
  process.env.TZ = 'UTC';
  try {
    const t = await startTestServer({ clock: () => new Date('2026-12-24T03:30:00.000Z') });
    t.db
      .prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('Early IST', 'early@mail.example', 'Hi', 'sales', '2026-12-22T20:00:00.000Z');
    const res = await t.request('/api/internal/digest', { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.date, '2026-12-23');
    assert.equal(res.body.count, 1);
    assert.equal(res.body.leads[0].email, 'early@mail.example');
    await t.close();
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }
});
