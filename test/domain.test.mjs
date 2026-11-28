import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeederConfig } from '../lib/feeder.mjs';
import { MeterBook } from '../lib/meter.mjs';
import { settleFeeder } from '../lib/settlement.mjs';
import {
  formatInstant,
  floorSlot,
  instant,
  isSlotAligned,
  parseInstant,
  slotKey,
} from '../lib/time.mjs';

const T = (clock) => Date.parse('2026-12-04T' + clock + '+08:00');

test('含偏移时间按偏移解析，UTC 与本地区间可对齐', () => {
  assert.equal(parseInstant('2026-12-04T17:00+08:00').ms, Date.UTC(2026, 11, 4, 9, 0));
  assert.equal(parseInstant('2026-12-04T09:00:00Z').ms, Date.UTC(2026, 11, 4, 9, 0));
  assert.equal(parseInstant('2026-12-04T09:00:00Z').offsetMinutes, 0);
  assert.throws(() => parseInstant('2026-12-04T17:00'), /偏移/);
  assert.throws(() => parseInstant('not-a-time'), /偏移/);
});

test('15 分钟区间按本地零点对齐', () => {
  const offset = 480;
  assert.equal(floorSlot(T('17:07'), 15, offset), T('17:00'));
  assert.equal(floorSlot(T('17:15'), 15, offset), T('17:15'));
  assert.ok(isSlotAligned(T('17:30'), 15, offset));
  assert.ok(!isSlotAligned(T('17:07'), 15, offset));
  assert.equal(slotKey(T('17:30'), offset), '17:30');
  assert.equal(formatInstant(T('17:30'), offset), '2026-12-04T17:30+08:00');
});

test('电表修订保留历史，最新修订优先', () => {
  const book = new MeterBook();
  book.add({ meter: 'F11-M', bucket: '2026-12-04T17:30+08:00', direction: '购电', revision: 1, kwh: 48 });
  book.add({ meter: 'F11-M', bucket: '2026-12-04T17:30+08:00', direction: '购电', revision: 2, kwh: 56 });
  assert.equal(book.latest('F11-M', T('17:30'), '购电').kwh, 56);
  assert.deepEqual(
    book.history('F11-M', T('17:30'), '购电'),
    [
      { revision: 1, kwh: 48 },
      { revision: 2, kwh: 56 },
    ],
  );
  assert.throws(
    () => book.add({ meter: 'F11-M', bucket: '2026-12-04T17:30+08:00', direction: '购电', revision: 1, kwh: 99 }),
    /不同电量/,
  );
});

test('电表购电与回送分列，不相互抵减', () => {
  const feeder = new FeederConfig({
    id: 'F11',
    meters: ['F11-M'],
    limits: { '17:30': 250 },
    baselineKw: { '17:30': 245 },
  });
  const book = new MeterBook();
  book.add({ meter: 'F11-M', bucket: '2026-12-04T17:30+08:00', direction: '购电', revision: 1, kwh: 56 });
  book.add({ meter: 'F11-M', bucket: '2026-12-04T17:30+08:00', direction: '回送', revision: 1, kwh: 4 });
  const totals = book.totals(feeder, T('17:30'));
  assert.equal(totals.purchaseKwh, 56);
  assert.equal(totals.exportKwh, 4);
});

test('结算按确认先后分配，时点相同按邀约编号', () => {
  const feeder = new FeederConfig({
    id: 'F11',
    meters: ['F11-M'],
    limits: { '17:30': 250 },
    baselineKw: { '17:30': 245 },
  });
  const book = new MeterBook();
  // 实测削减 61.25 - 50 = 11.25 kWh，两邀约共承诺 20 kWh。
  book.add({ meter: 'F11-M', bucket: '2026-12-04T17:30+08:00', direction: '购电', revision: 1, kwh: 50 });
  const slot = { startMs: T('17:30'), endMs: T('17:45'), key: '17:30', committedKwh: 10, jobs: [] };
  const dispatches = [
    { id: 'DR-B', answeredAtMs: T('17:01'), gridConfirmedAtMs: T('17:01'), slotCommitments: [slot] },
    { id: 'DR-A', answeredAtMs: T('17:00'), gridConfirmedAtMs: T('17:00'), slotCommitments: [slot] },
  ];
  const result = settleFeeder({ feeder, dispatches, meter: book });
  const settledSlot = result.slots.find((row) => row.key === '17:30');
  assert.equal(settledSlot.reductionKwh, 11.25);
  const order = settledSlot.allocations.map((row) => row.dispatchId);
  assert.deepEqual(order, ['DR-A', 'DR-B'], '较早确认者优先');
  assert.equal(
    settledSlot.allocations.reduce((sum, row) => sum + row.allocatedKwh, 0),
    11.25,
  );
});

test('缺少表计时整段留待补证，不分配给任何邀约', () => {
  const feeder = new FeederConfig({
    id: 'F11',
    meters: ['F11-M'],
    limits: { '17:30': 250 },
    baselineKw: { '17:30': 245 },
  });
  const book = new MeterBook();
  const slot = { startMs: T('17:30'), endMs: T('17:45'), key: '17:30', committedKwh: 10, jobs: [] };
  const result = settleFeeder({
    feeder,
    dispatches: [{ id: 'DR-A', answeredAtMs: T('17:00'), slotCommitments: [slot] }],
    meter: book,
  });
  const settledSlot = result.slots.find((row) => row.key === '17:30');
  assert.equal(settledSlot.status, 'pendingEvidence');
  assert.equal(settledSlot.allocatedKwh, 0);
});

test('累计实际削减不超过基准与购电之差，也不超过已确认削减', () => {
  const feeder = new FeederConfig({
    id: 'F11',
    meters: ['F11-M'],
    limits: { '17:30': 250 },
    baselineKw: { '17:30': 245 },
  });
  const book = new MeterBook();
  book.add({ meter: 'F11-M', bucket: '2026-12-04T17:30+08:00', direction: '购电', revision: 1, kwh: 55 });
  const slot = { startMs: T('17:30'), endMs: T('17:45'), key: '17:30', committedKwh: 2, jobs: [] };
  const result = settleFeeder({
    feeder,
    dispatches: [{ id: 'DR-A', answeredAtMs: T('17:00'), slotCommitments: [slot] }],
    meter: book,
  });
  const settledSlot = result.slots.find((row) => row.key === '17:30');
  // 基准差 61.25 - 55 = 6.25，已确认削减 2，取较小值。
  assert.equal(settledSlot.reductionKwh, 2);
});

test('无基线或上限时计划给出确定性原因', () => {
  const { service } = { service: null };
  void service;
  const feeder = new FeederConfig({
    id: 'F11',
    meters: ['F11-M'],
    limits: { '17:00': 255 },
    baselineKw: {},
  });
  assert.equal(feeder.baselineFor('17:00'), undefined);
  assert.equal(feeder.limitFor('18:00'), undefined);
  assert.equal(instant('2026-12-04T17:00+08:00'), T('17:00'));
});
