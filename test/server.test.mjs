import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createParkServer } from '../lib/server.mjs';
import { buildService } from '../lib/fixtures.mjs';

const FEEDER = {
  id: 'F11',
  slotMinutes: 15,
  meters: ['F11-M'],
  limits: {
    '17:00': 255,
    '17:15': 255,
    '17:30': 250,
    '17:45': 250,
    '18:00': 288,
    '18:15': 288,
    '18:30': 315,
    '18:45': 275,
  },
  baselineKw: {
    '17:00': 244,
    '17:15': 245,
    '17:30': 245,
    '17:45': 240,
    '18:00': 238,
    '18:15': 238,
  },
};

let server;
let base;
const clock = { ms: Date.parse('2026-12-04T17:00:00+08:00') };

before(async () => {
  const service = buildService({ feeders: [FEEDER], now: () => clock.ms });
  server = createParkServer({ service });
  await new Promise((resolve) => server.listen(0, resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(() => server.close());

async function call(path, method = 'GET', body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('HTTP：配置、工单、邀约、答复与状态全链路', async () => {
  assert.equal((await call('/health')).body.ok, true);
  assert.equal((await call('/feeders', 'POST', FEEDER)).status, 200);
  assert.equal(
    (
      await call('/workorders', 'POST', {
        id: 'P-A',
        job: 'dry-11',
        feeder: 'F11',
        mandatoryKw: 120,
        bufferKwh: 70,
        fromAt: '2026-12-04T17:00+08:00',
        until: '2026-12-04T18:30+08:00',
      })
    ).status,
    200,
  );
  const invitation = {
    id: 'DR-5',
    feeder: 'F11',
    start: '2026-12-04T17:00+08:00',
    end: '2026-12-04T18:00+08:00',
    bidKw: 69,
    recoveryEnd: '2026-12-04T19:00+08:00',
  };
  assert.equal((await call('/invitations', 'POST', invitation)).status, 200);

  const answered = await call('/invitations/DR-5/answer', 'POST', {});
  assert.equal(answered.status, 200);
  assert.equal(answered.body.state, 'accepted');
  assert.ok(answered.body.answer.committedTotalKwh > 0);

  const fetched = await call('/invitations/DR-5');
  assert.equal(fetched.body.state, 'accepted');
  assert.ok(fetched.body.externalCommitment.slots.length > 0);
});

test('HTTP：非法邀约与缺失资源返回 400/404', async () => {
  const misaligned = await call('/invitations', 'POST', {
    id: 'DR-X',
    feeder: 'F11',
    start: '2026-12-04T17:07+08:00',
    end: '2026-12-04T18:00+08:00',
    bidKw: 10,
    recoveryEnd: '2026-12-04T19:00+08:00',
  });
  assert.equal(misaligned.status, 400);
  assert.equal(misaligned.body.error, 'VALIDATION');

  const missing = await call('/invitations/NOPE');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, 'NOT_FOUND');
});

test('HTTP：重复答复返回 409', async () => {
  const again = await call('/invitations/DR-5/answer', 'POST', {});
  assert.equal(again.status, 409);
});

test('HTTP：交接与网格视图可读', async () => {
  const handover = await call('/handover?feeder=F11');
  assert.equal(handover.status, 200);
  assert.ok(Array.isArray(handover.body));
  const grid = await call('/feeders/F11/grid');
  assert.equal(grid.status, 200);
  assert.equal(grid.body.feeder, 'F11');
  assert.ok(Array.isArray(grid.body.dispatches));
});
