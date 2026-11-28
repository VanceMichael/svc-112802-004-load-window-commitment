import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir } from 'node:fs/promises';
import { loadFixtures, buildService } from '../lib/fixtures.mjs';
import { readRecords } from '../lib/records.mjs';

const FIXTURES = new URL('../fixtures/', import.meta.url);
const T = (clock) => Date.parse('2026-12-04T' + clock + '+08:00');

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

const WORKORDERS = [
  {
    id: 'P-A',
    job: 'dry-11',
    feeder: 'F11',
    mandatoryKw: 120,
    bufferKwh: 70,
    fromAt: '2026-12-04T17:00+08:00',
    until: '2026-12-04T18:30+08:00',
  },
  {
    id: 'P-B',
    job: 'paint-8',
    feeder: 'F11',
    mandatoryKw: 155,
    bufferKwh: 35,
    fromAt: '2026-12-04T18:00+08:00',
    until: '2026-12-04T19:00+08:00',
  },
];

const REQUESTS = [
  {
    id: 'DR-5',
    feeder: 'F11',
    start: '2026-12-04T17:00+08:00',
    end: '2026-12-04T18:00+08:00',
    bidKw: 69,
    recoveryEnd: '2026-12-04T19:00+08:00',
  },
  {
    id: 'DR-6',
    feeder: 'F11',
    start: '2026-12-04T17:30+08:00',
    end: '2026-12-04T18:30+08:00',
    bidKw: 52,
    recoveryEnd: '2026-12-04T19:00+08:00',
  },
];

function clockAt(start) {
  const clock = { ms: T(start) };
  return { clock, now: () => clock.ms };
}

async function fixtureService(start = '17:00') {
  const { clock, now } = clockAt(start);
  const service = await loadFixtures(FIXTURES, { now });
  return { service, clock };
}

/**
 * Fixture feeder + plan, but with a clean receipt and meter history so a test
 * can control exactly which device reports and readings exist.
 */
async function bareService(start = '17:00', { meter = [] } = {}) {
  const { clock, now } = clockAt(start);
  const service = buildService({
    feeders: [FEEDER],
    workorders: WORKORDERS,
    controls: [],
    meter,
    now,
  });
  for (const request of REQUESTS) {
    await service.registerInvitation(request);
  }
  return { service, clock };
}

test('每类来源记录保留唯一资料编号', async () => {
  const files = await readdir(FIXTURES);
  assert.ok(files.length > 0);
  for (const file of files) {
    const records = await readRecords(file.slice(0, -5));
    assert.ok(records.length > 0, file);
    const ids = records.map(({ id }) => id);
    assert.ok(
      ids.every((id) => typeof id === 'string' && id.length > 0),
      file,
    );
    assert.equal(new Set(ids).size, ids.length, file);
  }
});

test('跨来源资料保留供核对的业务引用', async () => {
  const [left, right] = await Promise.all([readRecords('control'), readRecords('request')]);
  const first = left.find(({ id }) => id === 'ctl-72');
  const second = right.find(({ id }) => id === 'DR-5');
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.dispatch, second.id);
});

test('答复逐区间给出承诺量与不能承诺的具体原因', async () => {
  const { service } = await fixtureService();
  const view = await service.answerInvitation('DR-5');
  assert.equal(view.state, 'accepted');
  assert.ok(view.answer.committedTotalKwh > 0);
  for (const slot of view.answer.slots) {
    if (slot.committedKwh > 0) {
      assert.ok(Number.isFinite(slot.committedKw));
    }
    if (slot.committedKwh < slot.requestedKwh) {
      assert.ok(slot.reasons.length > 0, '未全额承诺的区间必须说明原因');
    }
  }
  const partial = view.answer.slots.find(
    (slot) => slot.committedKwh > 0 && slot.committedKwh < slot.requestedKwh,
  );
  assert.ok(partial, '样本中应存在只能部分承诺的区间');
  assert.ok(partial.reasons.some((reason) => reason.code === 'RECOVERY_SHORT'));

  const second = await service.answerInvitation('DR-6');
  const refused = second.answer.slots.find((slot) => slot.committedKwh === 0);
  assert.ok(refused, 'DR-6 应有无法承诺的区间');
  for (const slot of second.answer.slots.filter((item) => item.committedKwh === 0)) {
    assert.ok(slot.reasons.length > 0, '零承诺区间必须给出具体原因');
  }
});

test('答复前确认的生产计划被冻结，不随后续工单改写', async () => {
  const { service } = await fixtureService();
  const before = await service.answerInvitation('DR-5');
  const frozen = before.answer.basis.map((row) => row.id);
  await service.addWorkorder({
    id: 'P-LATE',
    job: 'dry-11',
    feeder: 'F11',
    mandatoryKw: 40,
    bufferKwh: 20,
    fromAt: '2026-12-04T17:00+08:00',
    until: '2026-12-04T18:00+08:00',
  });
  const after = service.status('DR-5');
  assert.deepEqual(
    after.answer.basis.map((row) => row.id),
    frozen,
    '已答复邀约的基准不应变化',
  );
});

test('刚性保产用电在每个区间都被保护', async () => {
  const { service } = await fixtureService();
  const view = await service.answerInvitation('DR-5');
  for (const slot of view.answer.slots) {
    const feeder = service.feeder('F11');
    const baselineKw = feeder.baselineFor(slot.key);
    if (slot.committedKwh > 0) {
      assert.ok(
        slot.committedKw <= baselineKw - slot.rigidKw + 1e-9,
        '削减不得超过基准减刚性底线',
      );
    }
  }
});

test('重叠邀约不能各自看到同一份富余', async () => {
  const { service } = await fixtureService();
  const first = await service.answerInvitation('DR-5');
  const second = await service.answerInvitation('DR-6');

  const shared = first.answer.slots
    .filter((slot) => slot.committedKwh > 0)
    .map((slot) => slot.startMs);
  assert.ok(shared.length > 0);
  for (const slot of second.answer.slots) {
    if (!shared.includes(slot.startMs)) continue;
    const feeder = service.feeder('F11');
    const baselineKw = feeder.baselineFor(slot.key);
    assert.ok(
      slot.committedKw + first.answer.slots.find((s) => s.startMs === slot.startMs).committedKw <=
        baselineKw - slot.rigidKw + 1e-9,
      '两个邀约在同一区间的承诺之和不得超过可移用电',
    );
  }
});

test('新工单与新邀约同时到达时，后答复者看不到已占用的富余', async () => {
  const { service } = await fixtureService();
  // 同时发起：新增工单注册与 DR-6 答复交错提交。
  const [added, answered] = await Promise.all([
    service.addWorkorder({
      id: 'P-NEW',
      job: 'dry-11',
      feeder: 'F11',
      mandatoryKw: 120,
      bufferKwh: 10,
      fromAt: '2026-12-04T17:00+08:00',
      until: '2026-12-04T18:00+08:00',
    }),
    service.answerInvitation('DR-5'),
  ]);
  assert.equal(added.id, 'P-NEW');
  const second = await service.answerInvitation('DR-6');
  const total = answered.answer.committedTotalKwh + second.answer.committedTotalKwh;
  const feederBuffer = service
    .workorders()
    .filter((workorder) => workorder.feeder === 'F11')
    .reduce((sum, workorder) => sum + workorder.bufferKwh, 0);
  assert.ok(total <= feederBuffer + 1e-9, '总承诺不得超过全部可推迟电量');
});

test('延期工序只有在恢复窗口内能补回且满足容量时才承诺', async () => {
  const { service } = await fixtureService();
  const view = await service.answerInvitation('DR-5');
  const restoreStart = Date.parse('2026-12-04T18:00+08:00');
  const restoreEnd = Date.parse('2026-12-04T19:00+08:00');
  const restored = view.answer.restoration.jobs.flatMap((job) => job.slots);
  for (const slot of restored) {
    assert.ok(slot.startMs >= restoreStart && slot.endMs <= restoreEnd);
  }
  const total = restored.reduce((sum, slot) => sum + slot.kwh, 0);
  assert.ok(Math.abs(total - view.answer.committedTotalKwh) < 1e-6);
});

test('撤回：未发生部分可撤回，电网未确认时旧承诺仍占用富余', async () => {
  const { service, clock } = await bareService('17:00');
  await service.answerInvitation('DR-5');
  clock.ms = T('17:20');
  const withdrawn = await service.requestWithdrawal({
    dispatchId: 'DR-5',
    at: '2026-12-04T17:20+08:00',
    reason: '紧急保产',
    scope: 'all',
  });
  assert.equal(withdrawn.withdrawals[0].grid.status, 'pending');
  assert.ok(withdrawn.externalCommitment.unachievable.length > 0);
  assert.equal(
    withdrawn.externalCommitment.standingKwh,
    withdrawn.answer.committedTotalKwh,
    '电网未确认前，旧承诺仍全部在账',
  );

  await service.registerInvitation({
    id: 'DR-9',
    feeder: 'F11',
    start: '2026-12-04T17:30+08:00',
    end: '2026-12-04T17:45+08:00',
    bidKw: 50,
    recoveryEnd: '2026-12-04T19:00+08:00',
  });
  const next = await service.answerInvitation('DR-9');
  assert.match(
    JSON.stringify(next.answer.slots),
    /SURPLUS_RESERVED|BUFFER_SHORT|NO_DEFERRABLE_JOB|PARTIAL/,
    '未确认的撤回区域不能再许给下一单',
  );

  const confirmed = await service.confirmWithdrawal({
    dispatchId: 'DR-5',
    withdrawalId: withdrawn.withdrawals[0].id,
    acknowledged: true,
    at: '2026-12-04T17:21+08:00',
  });
  assert.ok(confirmed.externalCommitment.standingKwh < withdrawn.answer.committedTotalKwh);
  assert.equal(confirmed.externalCommitment.unachievable.length, 0);
});

test('设备未证实停机前不能对外宣称削减已执行', async () => {
  const { service, clock } = await bareService('17:00');
  await service.answerInvitation('DR-5');
  clock.ms = T('17:10');
  let view = service.status('DR-5');
  assert.equal(view.execution.confirmedStopped, false);
  assert.equal(view.execution.executedKwh, 0);

  await service.reportControl({
    id: 'c-stop',
    target: 'dry-11',
    dispatch: 'DR-5',
    kind: '停机确认',
    acceptedAt: '2026-12-04T17:08+08:00',
  });
  view = service.status('DR-5');
  assert.equal(view.execution.confirmedStopped, true);
  const [interval] = view.execution.intervals;
  assert.equal(interval.startMs, T('17:08'), '只能从回执所示的时刻起算');
});

test('确认晚到只覆盖回执所示的已作用区间', async () => {
  const { service, clock } = await bareService('17:00');
  await service.answerInvitation('DR-5');
  clock.ms = T('17:40');
  await service.reportControl({
    id: 'c-late',
    target: 'dry-11',
    dispatch: 'DR-5',
    kind: '停机确认',
    acceptedAt: '2026-12-04T17:30+08:00',
  });
  const view = service.status('DR-5');
  const [interval] = view.execution.intervals;
  assert.equal(interval.startMs, T('17:30'), '晚到回执不能把起点前移');
  assert.equal(interval.endMs, T('17:40'));
});

test('恢复拒绝后重算欠电量并列出交接', async () => {
  const { service } = await bareService('18:05');
  await service.answerInvitation('DR-5', { at: '2026-12-04T17:00+08:00' });
  await service.reportControl({
    id: 'c-stop2',
    target: 'dry-11',
    dispatch: 'DR-5',
    kind: '停机确认',
    acceptedAt: '2026-12-04T17:05+08:00',
  });
  const result = await service.reportControl({
    id: 'c-reject',
    target: 'dry-11',
    dispatch: 'DR-5',
    kind: '恢复拒绝',
    acceptedAt: '2026-12-04T18:05+08:00',
  });
  assert.ok(result.recovery.items.length > 0, '未如期恢复应产生欠电量');
  const handover = service.shiftHandover('F11');
  const row = handover.find((item) => item.dispatchId === 'DR-5');
  assert.ok(row, '交接应列出下一班要补回的工作');
  assert.ok(row.owedKwh > 0);
  assert.ok(row.restoreBy);
});

test('电表切分不超基准差与已确认削减，回送单列', async () => {
  const { service, clock } = await bareService('19:30');
  await service.answerInvitation('DR-5', { at: '2026-12-04T17:00+08:00' });
  // DR-5 在 17:30 承诺 17.25 kWh；实际表计 245*0.25-56=5.25
  await service.reportMeter({
    meter: 'F11-M',
    feeder: 'F11',
    bucket: '2026-12-04T17:30+08:00',
    direction: '购电',
    revision: 1,
    kwh: 56,
  });
  await service.reportMeter({
    meter: 'F11-M',
    feeder: 'F11',
    bucket: '2026-12-04T17:30+08:00',
    direction: '回送',
    revision: 1,
    kwh: 2,
  });
  clock.ms = T('19:30');
  const settlement = await service.settleFeeder('F11');
  const slot = settlement.slots.find((row) => row.key === '17:30');
  assert.equal(slot.status, 'verified');
  assert.equal(slot.exportKwh, 2);
  assert.ok(slot.reductionKwh <= slot.confirmedCommitmentKwh + 1e-9);
  assert.ok(slot.reductionKwh <= slot.baselineKwh - slot.purchaseKwh + 1e-9);
  assert.equal(slot.measuredReductionKwh, 5.25);
  assert.equal(slot.reductionKwh, 5.25);
});

test('重叠邀约共享响应过程但同一电量不重复领补偿，先确认者优先', async () => {
  const { service, clock } = await bareService('19:30');
  await service.answerInvitation('DR-6', { at: '2026-12-04T17:00+08:00' });
  await service.answerInvitation('DR-5', { at: '2026-12-04T17:01+08:00' });
  await service.reportMeter({
    meter: 'F11-M',
    feeder: 'F11',
    bucket: '2026-12-04T17:30+08:00',
    direction: '购电',
    revision: 1,
    kwh: 56,
  });
  clock.ms = T('19:30');
  const settlement = await service.settleFeeder('F11');
  const slot = settlement.slots.find((row) => row.key === '17:30');
  assert.equal(slot.status, 'verified');
  const allocated = slot.allocations.reduce((sum, row) => sum + row.allocatedKwh, 0);
  assert.ok(allocated <= slot.reductionKwh + 1e-9, '不得重复领补偿');
  // 17:30 区间 DR-6 先确认，DR-5 次之；两者承诺之和超过实测时按顺序分配。
  const dr6 = slot.allocations.find((row) => row.dispatchId === 'DR-6');
  const dr5 = slot.allocations.find((row) => row.dispatchId === 'DR-5');
  assert.ok(dr6 && dr5);
  if (dr5.allocatedKwh > 0) {
    assert.equal(dr6.status, 'verified', '较晚确认的邀约只能在较早者足额后分配');
  }
});

test('没有连续有效电表读数的区间留待补证', async () => {
  const { service, clock } = await fixtureService('19:30');
  await service.answerInvitation('DR-5', { at: '2026-12-04T17:00+08:00' });
  clock.ms = T('19:30');
  const settlement = await service.settleFeeder('F11');
  const missing = settlement.slots.filter((slot) => slot.status === 'pendingEvidence');
  assert.ok(missing.length > 0);
  for (const slot of missing) {
    assert.equal(slot.allocatedKwh, 0);
    assert.ok(slot.issues.length > 0);
  }
});

test('电表订正不改写生产基准，也不让已结算邀约重复领补偿', async () => {
  const { service, clock } = await bareService('19:30');
  const answered = await service.answerInvitation('DR-5', { at: '2026-12-04T17:00+08:00' });
  const basisBefore = answered.answer.basis;

  await service.reportMeter({
    meter: 'F11-M',
    feeder: 'F11',
    bucket: '2026-12-04T17:30+08:00',
    direction: '购电',
    revision: 1,
    kwh: 56,
  });
  clock.ms = T('19:30');
  const first = await service.settleFeeder('F11');
  const firstSlot = first.slots.find((slot) => slot.key === '17:30');
  const paid = firstSlot.allocations[0].allocatedKwh;
  assert.ok(paid > 0);

  await service.reportMeter({
    meter: 'F11-M',
    feeder: 'F11',
    bucket: '2026-12-04T17:30+08:00',
    direction: '购电',
    revision: 2,
    kwh: 20,
  });
  const second = await service.settleFeeder('F11');
  const revisedSlot = second.slots.find((slot) => slot.key === '17:30');
  assert.equal(revisedSlot.frozen, true);
  assert.equal(revisedSlot.allocations[0].allocatedKwh, paid, '已结算补偿不重开');
  assert.ok(revisedSlot.adjustments.length > 0, '订正差额应作为审计信息披露');
  assert.deepEqual(service.status('DR-5').answer.basis, basisBefore, '基准不得被订正改写');
});

test('电网侧能核看承诺、变更、实测与差额归属', async () => {
  const { service, clock } = await bareService('19:30');
  await service.answerInvitation('DR-5', { at: '2026-12-04T17:00+08:00' });
  clock.ms = T('19:30');
  await service.settleFeeder('F11');
  const grid = service.gridView('F11');
  const row = grid.dispatches.find((dispatch) => dispatch.id === 'DR-5');
  assert.ok(row);
  assert.equal(typeof row.committedKwh, 'number');
  assert.ok(Array.isArray(row.changes));
  assert.ok(row.measured);
  assert.ok(['park_shortfall', 'verified', 'not_settled'].includes(row.difference.attribution));
});

test('全部在账区间取得表计证据后邀约进入 settled', async () => {
  const { service, clock } = await bareService('17:00');
  await service.answerInvitation('DR-5', { at: '2026-12-04T17:00+08:00' });
  for (const key of ['17:00', '17:15', '17:30', '17:45']) {
    await service.reportMeter({
      meter: 'F11-M',
      feeder: 'F11',
      bucket: '2026-12-04T' + key + '+08:00',
      direction: '购电',
      revision: 1,
      kwh: 45,
    });
  }
  clock.ms = T('19:30');
  await service.settleFeeder('F11');
  assert.equal(service.status('DR-5').state, 'settled');
});

test('撤回只接受尚未开始且无执行回执的区间', async () => {
  const { service, clock } = await bareService('17:00');
  await service.answerInvitation('DR-5');
  await service.reportControl({
    id: 'c-stop3',
    target: 'dry-11',
    dispatch: 'DR-5',
    kind: '停机确认',
    acceptedAt: '2026-12-04T17:02+08:00',
  });
  clock.ms = T('17:05');
  const view = await service.requestWithdrawal({
    dispatchId: 'DR-5',
    at: '2026-12-04T17:05+08:00',
    scope: 'all',
  });
  const keys = view.withdrawals[0].slots.map((slot) => slot.key);
  assert.ok(!keys.includes('17:00'), '已有执行回执的区间不能撤回');
  assert.ok(keys.includes('17:15'));

  await assert.rejects(
    () =>
      service.requestWithdrawal({
        dispatchId: 'DR-5',
        at: '2026-12-04T17:50+08:00',
        scope: 'next',
      }),
    /没有尚未发生的削减/,
  );
});

test('恢复逾期无法排下时拒绝新的可移用电承诺', async () => {
  const { service } = await bareService('18:05');
  await service.answerInvitation('DR-5', { at: '2026-12-04T17:00+08:00' });
  await service.reportControl({
    id: 'c-stop4',
    target: 'dry-11',
    dispatch: 'DR-5',
    kind: '停机确认',
    acceptedAt: '2026-12-04T17:05+08:00',
  });
  // 到达恢复截止后设备仍未恢复，欠电量在余下窗口无处安排。
  const late = await service.answerInvitation('DR-6', { at: '2026-12-04T19:01+08:00' });
  assert.ok(
    late.answer.slots.some((slot) =>
      slot.reasons.some((reason) => reason.code === 'RECOVERY_BACKLOG'),
    ),
    '逾期未补回时不再承诺新的可移用电',
  );
});

test('撤回被电网拒绝时旧承诺原样继续', async () => {
  const { service, clock } = await bareService('17:00');
  await service.answerInvitation('DR-5');
  const requested = await service.requestWithdrawal({
    dispatchId: 'DR-5',
    at: '2026-12-04T17:05+08:00',
    scope: 'next',
  });
  const rejected = await service.confirmWithdrawal({
    dispatchId: 'DR-5',
    withdrawalId: requested.withdrawals[0].id,
    acknowledged: false,
    at: '2026-12-04T17:06+08:00',
  });
  assert.equal(rejected.state, 'accepted');
  assert.equal(rejected.externalCommitment.standingKwh, 66.5);
  assert.equal(rejected.externalCommitment.unachievable.length, 0);
});

test('撤回申请可按区间精确指定', async () => {
  const { service } = await bareService('17:00');
  await service.answerInvitation('DR-5');
  const view = await service.requestWithdrawal({
    dispatchId: 'DR-5',
    at: '2026-12-04T17:05+08:00',
    scope: 'slots',
    slotStarts: ['2026-12-04T17:30+08:00', '2026-12-04T17:45+08:00'],
  });
  assert.deepEqual(
    view.withdrawals[0].slots.map((slot) => slot.key),
    ['17:30', '17:45'],
  );
  await assert.rejects(
    () =>
      service.requestWithdrawal({
        dispatchId: 'DR-5',
        at: '2026-12-04T17:05+08:00',
        scope: 'slots',
        slotStarts: ['2026-12-04T17:30+08:00', '2026-12-04T16:00+08:00'],
      }),
    /不可撤回/,
  );
});
