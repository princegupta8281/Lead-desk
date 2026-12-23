import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';
import { openDb, migrate } from '../server/db.js';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

test('GET /api/leads uses a single query with owner_name and notes_count', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'sales' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const ids = [];
  for (let i = 0; i < 10; i++) {
    ids.push(
      Number(insertLead.run(`Lead ${i}`, `l${i}@mail.example`, 'Hi', 'sales', i % 2 === 0 ? 2 : null).lastInsertRowid),
    );
  }
  t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(ids[0], 1, 'Note 1', 'Note 1');
  t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(ids[0], 1, 'Note 2', 'Note 2');

  let queries = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (...args) => {
    queries += 1;
    return origPrepare(...args);
  };

  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 10);
  assert.equal(queries, 2);

  const byId = new Map(res.body.map((l) => [l.id, l]));
  assert.equal(byId.get(ids[0]).owner_name, 'User 2');
  assert.equal(byId.get(ids[0]).notes_count, 2);
  assert.equal(byId.get(ids[1]).owner_name, null);
  assert.equal(byId.get(ids[1]).notes_count, 0);

  await t.close();
});

test('managers only see their team leads and leadScope guards detail and notes', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });

  const salesLeadId = Number(
    t.db
      .prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)')
      .run('Sales Lead', 's@mail.example', 'Hi', 'sales', 4).lastInsertRowid,
  );
  const accountsLeadId = Number(
    t.db
      .prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)')
      .run('Accounts Lead', 'a@mail.example', 'Hi', 'accounts', 3).lastInsertRowid,
  );

  const adminList = await t.request('/api/leads', { userId: 1 });
  assert.equal(adminList.body.length, 2);

  const managerList = await t.request('/api/leads', { userId: 2 });
  assert.equal(managerList.status, 200);
  assert.deepEqual(managerList.body.map((l) => l.id), [salesLeadId]);

  assert.equal((await t.request(`/api/leads/${accountsLeadId}`, { userId: 2 })).status, 404);
  assert.equal(
    (await t.request(`/api/leads/${accountsLeadId}/notes`, { method: 'POST', userId: 2, body: { text: 'No' } })).status,
    404,
  );
  assert.equal((await t.request(`/api/leads/${salesLeadId}`, { userId: 2 })).status, 200);
  assert.equal(
    (await t.request(`/api/leads/${salesLeadId}/notes`, { method: 'POST', userId: 2, body: { text: 'Ok' } })).status,
    201,
  );
  assert.equal((await t.request(`/api/leads/${accountsLeadId}`, { userId: 4 })).status, 404);
  assert.equal(
    (await t.request(`/api/leads/${accountsLeadId}/notes`, { method: 'POST', userId: 4, body: { text: 'No' } })).status,
    404,
  );

  await t.close();
});

test('migration backfills notes.content from body for existing notes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-'));
  try {
    copyFileSync(join('server', 'migrations', '001_init.sql'), join(dir, '001_init.sql'));
    copyFileSync(join('server', 'migrations', '002_notes.sql'), join(dir, '002_notes.sql'));

    const db = openDb(':memory:');
    migrate(db, dir);
    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      db
        .prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
        .run('Lead', 'l@mail.example', 'Hi', 'sales').lastInsertRowid,
    );
    db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Original note');

    migrate(db);
    const note = db.prepare('SELECT body, content FROM notes WHERE lead_id = ?').get(leadId);
    assert.equal(note.content, 'Original note');
    assert.equal(note.body, 'Original note');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent duplicate submission_id creates one lead and sends one email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Dup User',
    email: 'dup@mail.example',
    message: 'Hello',
    submission_id: 'sub-123',
  };

  const [r1, r2] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
  ]);

  assert.deepEqual([r1.status, r2.status].sort(), [200, 201]);
  assert.equal(r1.body.id, r2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  const e1 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Empty 1', email: 'e1@mail.example', message: 'Hi', submission_id: '' },
  });
  const e2 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Empty 2', email: 'e2@mail.example', message: 'Hi', submission_id: '' },
  });
  assert.equal(e1.status, 201);
  assert.equal(e2.status, 201);
  assert.notEqual(e1.body.id, e2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads WHERE submission_id IS NULL').get().n, 2);

  await t.close();
});

test('migration 005 nulls duplicate submission_ids without deleting rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-'));
  try {
    for (const file of ['001_init.sql', '002_notes.sql', '003_notes_content.sql', '004_notes_content_backfill.sql']) {
      copyFileSync(join('server', 'migrations', file), join(dir, file));
    }

    const db = openDb(':memory:');
    migrate(db, dir);
    const ins = db.prepare('INSERT INTO leads (name, email, message, submission_id) VALUES (?, ?, ?, ?)');
    const first = Number(ins.run('A', 'a@mail.example', 'Hi', 'dup-1').lastInsertRowid);
    const second = Number(ins.run('B', 'b@mail.example', 'Hi', 'dup-1').lastInsertRowid);
    const third = Number(ins.run('C', 'c@mail.example', 'Hi', 'dup-1').lastInsertRowid);

    migrate(db);

    const rows = db.prepare('SELECT id, submission_id FROM leads ORDER BY id').all();
    assert.deepEqual(rows.map((r) => ({ id: r.id, submission_id: r.submission_id })), [
      { id: first, submission_id: 'dup-1' },
      { id: second, submission_id: null },
      { id: third, submission_id: null },
    ]);
    assert.throws(() => ins.run('D', 'd@mail.example', 'Hi', 'dup-1'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
