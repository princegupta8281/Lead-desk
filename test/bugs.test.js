import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers.js';
import { openDb } from '../server/db.js';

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

test('leadsToday is shared across app instances and counts from IST midnight', async () => {
  const db = openDb(':memory:');
  const now = new Date();
  const clock = () => now;
  const a = await startTestServer({ db, clock });
  const b = await startTestServer({ db, clock });

  const istYmd = new Date(now.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const istMidnightMs = new Date(`${istYmd}T00:00:00+05:30`).getTime();
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'Before Midnight',
    'before@mail.example',
    'Hi',
    'sales',
    new Date(istMidnightMs - 1000).toISOString(),
  );
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'After Midnight',
    'after@mail.example',
    'Hi',
    'sales',
    new Date(istMidnightMs).toISOString(),
  );

  await a.request('/api/leads', {
    method: 'POST',
    body: { name: 'Via A', email: 'viaa@mail.example', message: 'Hi' },
  });

  const statsB = await b.request('/api/stats');
  assert.equal(statsB.status, 200);
  assert.equal(statsB.body.leadsToday, 2);

  await a.close();
  await b.close();
});
