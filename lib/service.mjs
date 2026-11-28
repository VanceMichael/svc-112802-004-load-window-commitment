import { ControlEvent, targetIntervals, unionIntervals } from './control.mjs';
import { conflict, invalidState, notFound, validation } from './errors.mjs';
import { FeederConfig } from './feeder.mjs';
import { Direction } from './meter.mjs';
import { planAnswer, scheduleOwedRestoration } from './planner.mjs';
import { ProductionBasis, normalizeWorkorder } from './shift.mjs';
import { compareDispatchPriority, settleFeeder } from './settlement.mjs';
import { DispatchStates } from './states.mjs';
import {
  ceilSlot,
  formatInstant,
  floorSlot,
  instant,
  overlapMs,
  slotKey,
} from './time.mjs';

const HOUR_MS = 3_600_000;
const EPSILON = 1e-6;

function round(value, digits = 6) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

function describeWorkorder(workorder) {
  return {
    id: workorder.id,
    job: workorder.job,
    feeder: workorder.feeder,
    kind: workorder.kind,
    mandatoryKw: workorder.mandatoryKw,
    bufferKwh: workorder.bufferKwh,
    fromAt: workorder.fromAt,
    until: workorder.until,
  };
}

export class ParkService {
  #feeders = new Map();
  #dispatches = new Map();
  #workorders = [];
  #controls = [];
  #meter;
  #now;
  #lock = Promise.resolve();
  #settlements = new Map(); // feederId -> frozen settlement
  #withdrawalSeq = 0;

  constructor({ feeders = [], workorders = [], controls = [], meter, now } = {}) {
    for (const feeder of feeders) {
      if (this.#feeders.has(feeder.id)) {
        throw validation('馈线编号重复：' + feeder.id);
      }
      this.#feeders.set(feeder.id, feeder);
    }
    const feederIds = new Set(this.#feeders.keys());
    for (const record of workorders) {
      this.#workorders.push(normalizeWorkorder(record, { feederIds }));
    }
    for (const record of controls) {
      this.#controls.push(new ControlEvent(record));
    }
    if (!meter) throw validation('缺少电表台账');
    this.#meter = meter;
    this.#now = typeof now === 'function' ? now : () => Date.now();
  }

  get meter() {
    return this.#meter;
  }

  nowMs() {
    return this.#now();
  }

  #withLock(work) {
    const run = this.#lock.then(work, work);
    this.#lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  feeder(id) {
    const feeder = this.#feeders.get(id);
    if (!feeder) throw notFound('没有此馈线：' + id);
    return feeder;
  }

  feeders() {
    return [...this.#feeders.values()];
  }

  /** Operator configures a feeder's cap table and recovery window. */
  configureFeeder(record) {
    return this.#withLock(() => {
      const existing = this.#feeders.get(record.id);
      if (existing) {
        existing.configure({
          limits: record.limits,
          baselineKw: record.baselineKw,
          recoveryMinutes: record.recoveryMinutes,
          meters: record.meters,
          slotMinutes: record.slotMinutes,
        });
        return existing.describe();
      }
      const feeder = new FeederConfig({
        id: record.id,
        slotMinutes: record.slotMinutes,
        offsetMinutes: record.offsetMinutes,
        limits: record.limits,
        baselineKw: record.baselineKw,
        recoveryMinutes: record.recoveryMinutes,
        meters: record.meters,
      });
      this.#feeders.set(feeder.id, feeder);
      return feeder.describe();
    });
  }

  /** Production plan: add a work order, even while an invitation is waiting. */
  addWorkorder(record) {
    return this.#withLock(() => {
      const normalized = normalizeWorkorder(record, {
        feederIds: new Set(this.#feeders.keys()),
      });
      if (this.#workorders.some((workorder) => workorder.id === normalized.id)) {
        throw conflict('工单编号已存在：' + normalized.id);
      }
      this.#workorders.push(normalized);
      return describeWorkorder(normalized);
    });
  }

  /**
   * A production plan revision replaces the *plan* for future answers.  It
   * never rewrites a basis already agreed with the grid.
   */
  replaceWorkorders(records) {
    return this.#withLock(() => {
      const feederIds = new Set(this.#feeders.keys());
      const normalized = records.map((record) => normalizeWorkorder(record, { feederIds }));
      const ids = new Set();
      for (const workorder of normalized) {
        if (ids.has(workorder.id)) throw conflict('工单编号重复：' + workorder.id);
        ids.add(workorder.id);
      }
      this.#workorders = normalized;
      return normalized.map(describeWorkorder);
    });
  }

  workorders() {
    return this.#workorders.map(describeWorkorder);
  }

  /** Register an invitation from the grid without answering it yet. */
  registerInvitation(record) {
    return this.#withLock(() => {
      if (this.#dispatches.has(record.id)) {
        throw conflict('邀约编号已存在：' + record.id);
      }
      const feeder = this.feeder(record.feeder);
      const startMs = instant(record.start);
      const endMs = instant(record.end);
      const recoveryEndMs = instant(record.recoveryEnd);
      const { bidKw } = record;
      if (!(endMs > startMs)) throw validation('邀约区间无效：' + record.id);
      if (!(recoveryEndMs >= endMs)) {
        throw validation('恢复截止必须不早于邀约结束：' + record.id);
      }
      if (!Number.isFinite(bidKw) || bidKw <= 0) {
        throw validation('邀约削减量必须为正：' + record.id);
      }
      const step = feeder.slotMinutes * 60_000;
      if ((endMs - startMs) % step !== 0) {
        throw validation('邀约区间须与馈线计量周期对齐：' + record.id);
      }
      if (floorSlot(startMs, feeder.slotMinutes, feeder.offsetMinutes) !== startMs) {
        throw validation('邀约起点未对齐到馈线计量周期：' + record.id);
      }
      const dispatch = {
        id: record.id,
        feederId: feeder.id,
        request: {
          startMs,
          endMs,
          recoveryEndMs,
          bidKw,
          start: record.start,
          end: record.end,
          recoveryEnd: record.recoveryEnd,
        },
        state: DispatchStates.INVITED,
        answer: null,
        basis: null,
        feederSnapshot: null,
        slotCommitments: [],
        answeredAtMs: null,
        gridConfirmedAtMs: null,
        withdrawals: [],
      };
      this.#dispatches.set(dispatch.id, dispatch);
      return this.#dispatchView(dispatch);
    });
  }

  dispatch(id) {
    const dispatch = this.#dispatches.get(id);
    if (!dispatch) throw notFound('没有此邀约：' + id);
    return dispatch;
  }

  /**
   * Answer an invitation.
   *
   * Everything runs under the shared lock: the production basis and feeder
   * limits are snapshotted immediately before the answer is produced, and all
   * earlier answers' reserved surplus is visible, so two invitations answered
   * back to back cannot both count the same deferrable energy.
   */
  answerInvitation(dispatchId, { at, gridConfirmedAt } = {}) {
    return this.#withLock(() => {
      const dispatch = this.dispatch(dispatchId);
      if (dispatch.state !== DispatchStates.INVITED) {
        throw conflict('邀约已答复，不能重复答复：' + dispatchId);
      }
      const feeder = this.feeder(dispatch.feederId);
      const answeredAtMs = at === undefined ? this.#now() : instant(at);
      const feederSnapshot = feeder.snapshot();
      const basis = ProductionBasis.capture({
        workorders: this.#workorders.filter((workorder) => workorder.feeder === feeder.id),
        capturedAtMs: answeredAtMs,
      });
      const context = this.#planningContext({
        feeder,
        excludeDispatchId: dispatch.id,
        nowMs: answeredAtMs,
      });
      const plan = planAnswer({
        feeder: feederSnapshot,
        basis,
        request: dispatch.request,
        context,
      });

      dispatch.basis = basis;
      dispatch.feederSnapshot = feederSnapshot;
      dispatch.answer = plan;
      dispatch.answeredAtMs = answeredAtMs;
      dispatch.gridConfirmedAtMs =
        gridConfirmedAt === undefined ? answeredAtMs : instant(gridConfirmedAt);
      dispatch.slotCommitments = plan.slots
        .filter((slot) => slot.committedKwh > 0)
        .map((slot) => ({
          startMs: slot.startMs,
          endMs: slot.endMs,
          key: slot.key,
          committedKwh: slot.committedKwh,
          jobs: slot.jobs.map((job) => ({ job: job.job, kwh: job.kwh, source: job.source })),
        }));
      dispatch.state = plan.accepted ? DispatchStates.ACCEPTED : DispatchStates.DECLINED;
      return this.#dispatchView(dispatch);
    });
  }

  /**
   * External commitment still standing, per slot.
   *
   * A withdrawal never frees a slot until the grid confirms it.  While a
   * withdrawal is pending the old commitment is still the external promise
   * and is not re-offered to the next invitation.
   */
  #standingSlots(dispatch) {
    const acknowledged = new Set();
    for (const withdrawal of dispatch.withdrawals) {
      if (withdrawal.grid.status !== 'acknowledged') continue;
      for (const slot of withdrawal.slots) acknowledged.add(slot.startMs);
    }
    return new Map(
      dispatch.slotCommitments
        .filter((slot) => !acknowledged.has(slot.startMs))
        .map((slot) => [slot.startMs, slot]),
    );
  }

  #standingKwh(dispatch) {
    return sum([...this.#standingSlots(dispatch).values()].map((slot) => slot.committedKwh));
  }

  /** Energy per job that the park still owes to restore. */
  #standingByJob(dispatch) {
    const byJob = new Map();
    for (const slot of this.#standingSlots(dispatch).values()) {
      for (const job of slot.jobs) {
        byJob.set(job.job, (byJob.get(job.job) ?? 0) + job.kwh);
      }
    }
    return byJob;
  }

  #isLive(dispatch) {
    return (
      dispatch.answer !== null &&
      dispatch.state !== DispatchStates.DECLINED &&
      dispatch.state !== DispatchStates.WITHDRAWN
    );
  }

  #mandatoryKwFor(dispatch, jobName) {
    const workorder = dispatch.basis?.workorders.find((item) => item.job === jobName);
    if (workorder) return workorder.mandatoryKw;
    const current = this.#workorders.find(
      (item) => item.job === jobName && item.feeder === dispatch.feederId,
    );
    return current?.mandatoryKw ?? 0;
  }

  /**
   * Split a time range into the part a device was receipt-confirmed stopped
   * and the part it was not.  Absence of a stop receipt means the device was
   * running: the duty system reports stops, so silence is normal production.
   */
  #stoppedAndRunning(jobName, startMs, endMs, atMs) {
    const { intervals } = targetIntervals(this.#controls, jobName, { nowMs: atMs });
    const stopped = unionIntervals(
      intervals.map((interval) => ({ ...interval, endMs: interval.endMs ?? atMs })),
    );
    let stoppedMs = 0;
    for (const interval of stopped) {
      stoppedMs += overlapMs(interval.startMs, interval.endMs, startMs, endMs);
    }
    const totalMs = Math.max(0, endMs - startMs);
    return {
      stoppedMs: Math.min(stoppedMs, totalMs),
      runningMs: Math.max(0, totalMs - Math.min(stoppedMs, totalMs)),
    };
  }

  /**
   * Energy a job actually deferred, and what it has put back already.
   *
   * - Owed = the part of each promised slot the device was proven stopped for.
   *   A promise the receipts never show as executed creates no debt.
   * - Restored = the part of each *planned make-up* slot the device was
   *   running for.  Energy restored before the debt existed is not counted.
   * - Remaining is what the rest of the recovery window must still fit.
   */
  #jobState(dispatch, jobName, atMs) {
    let owedKwh = 0;
    for (const slot of dispatch.slotCommitments) {
      const slotKwh = sum(
        slot.jobs.filter((job) => job.job === jobName).map((job) => job.kwh),
      );
      if (slotKwh <= 0) continue;
      const { stoppedMs } = this.#stoppedAndRunning(
        jobName,
        slot.startMs,
        slot.endMs,
        atMs,
      );
      owedKwh += slotKwh * (stoppedMs / (slot.endMs - slot.startMs));
    }
    const planned = dispatch.answer.restoration.jobs.find((job) => job.job === jobName);
    let restoredKwh = 0;
    if (planned) {
      for (const slot of planned.slots) {
        const end = Math.min(slot.endMs, atMs);
        if (end <= slot.startMs) continue;
        const { runningMs } = this.#stoppedAndRunning(
          jobName,
          slot.startMs,
          end,
          atMs,
        );
        restoredKwh += slot.kwh * (runningMs / (slot.endMs - slot.startMs));
      }
    }
    const cappedRestored = Math.min(restoredKwh, owedKwh);
    return {
      job: jobName,
      owedTotalKwh: round(owedKwh),
      restoredKwh: round(cappedRestored),
      remainingKwh: round(Math.max(0, owedKwh - cappedRestored)),
    };
  }

  /**
   * Reservations made by every earlier answered dispatch: committed surplus
   * per slot, buffer energy per job, restoration per slot.
   *
   * Each dispatch's restoration is recomputed from what it still owes after
   * withdrawals and after energy already put back by receipts, then placed
   * with a shared planner in grid-confirmation order.  A job that is still
   * stopped past its planned resume keeps its full debt and may no longer fit
   * into the remaining window; that marks the feeder backlogged.
   */
  #restorationReservations({ feeder, nowMs, excludeDispatchId = null }) {
    const commitment = new Map();
    const bufferUsed = new Map();
    const restoration = new Map();
    const debts = [];
    let backlog = false;

    const ordered = [...this.#dispatches.values()]
      .filter(
        (dispatch) =>
          dispatch.feederId === feeder.id &&
          dispatch.id !== excludeDispatchId &&
          dispatch.answer &&
          dispatch.state !== DispatchStates.DECLINED,
      )
      .sort((a, b) => {
        const order = compareDispatchPriority(a, b);
        return order !== 0 ? order : a.id.localeCompare(b.id);
      });

    for (const dispatch of ordered) {
      const standing = this.#standingSlots(dispatch);
      for (const [startMs, slot] of standing) {
        commitment.set(startMs, (commitment.get(startMs) ?? 0) + slot.committedKwh);
        for (const job of slot.jobs) {
          bufferUsed.set(job.job, (bufferUsed.get(job.job) ?? 0) + job.kwh);
        }
      }
      const jobs = [];
      for (const jobName of this.#plannedTargets(dispatch)) {
        const state = this.#jobState(dispatch, jobName, nowMs);
        if (state.remainingKwh <= EPSILON) continue;
        jobs.push({
          job: jobName,
          mandatoryKw: this.#mandatoryKwFor(dispatch, jobName),
          owedKwh: state.remainingKwh,
          owedTotalKwh: state.owedTotalKwh,
          restoredKwh: state.restoredKwh,
        });
      }
      if (!jobs.length) continue;
      const startMs =
        ceilSlot(
          Math.max(dispatch.answer.restoration.startMs, nowMs),
          feeder.slotMinutes,
          feeder.offsetMinutes,
        ) ?? nowMs;
      const deadlineMs = dispatch.answer.restoration.deadlineMs;
      if (startMs >= deadlineMs) {
        backlog = true;
        debts.push({ dispatch, jobs, startMs, deadlineMs, schedule: null, missed: true });
        continue;
      }
      const schedule = scheduleOwedRestoration({
        feeder,
        basis: dispatch.basis,
        startMs,
        endMs: deadlineMs,
        jobs,
        reservedRestorationKwh: (slotStartMs) => restoration.get(slotStartMs) ?? 0,
      });
      for (const item of schedule.slots) {
        restoration.set(item.startMs, (restoration.get(item.startMs) ?? 0) + item.kwh);
      }
      if (schedule.shortfallKwh > EPSILON) backlog = true;
      debts.push({ dispatch, jobs, startMs, deadlineMs, schedule, missed: false });
    }

    const bufferTotals = new Map();
    for (const workorder of this.#workorders) {
      if (workorder.feeder !== feeder.id) continue;
      bufferTotals.set(
        workorder.job,
        (bufferTotals.get(workorder.job) ?? 0) + workorder.bufferKwh,
      );
    }

    return {
      backlog,
      debts,
      commitment,
      restoration,
      reservedCommitmentKwh: (slotStartMs) => commitment.get(slotStartMs) ?? 0,
      reservedRestorationKwh: (slotStartMs) => restoration.get(slotStartMs) ?? 0,
      bufferLeftKwh: (job) =>
        Math.max(0, (bufferTotals.get(job) ?? 0) - (bufferUsed.get(job) ?? 0)),
    };
  }

  #planningContext({ feeder, excludeDispatchId, nowMs }) {
    const state = this.#restorationReservations({ feeder, nowMs, excludeDispatchId });
    return {
      backlog: state.backlog,
      reservedCommitmentKwh: state.reservedCommitmentKwh,
      reservedRestorationKwh: state.reservedRestorationKwh,
      bufferLeftKwh: state.bufferLeftKwh,
    };
  }

  /**
   * Ask the grid to retract reduction that has not happened yet.
   *
   * The request names exactly which intervals and how much, and stays
   * `pending` until the grid answers.  While pending it remains the external
   * commitment: shown as `unachievable`, but its capacity is not handed to
   * the next invitation.
   *
   * `scope`:
   *   - `all`  — every standing interval that has not started and has no
   *              receipt-proven stop (default);
   *   - `next` — the earliest such interval only;
   *   - `slots`— exactly the intervals listed in `slotStarts`.
   */
  requestWithdrawal({
    dispatchId,
    at,
    reason,
    scope = 'all',
    slotStarts = null,
  } = {}) {
    return this.#withLock(() => {
      const dispatch = this.dispatch(dispatchId);
      if (
        dispatch.state !== DispatchStates.ACCEPTED &&
        dispatch.state !== DispatchStates.PARTIALLY_WITHDRAWN
      ) {
        throw conflict('只有已答复且未撤完的邀约可以撤回：' + dispatchId);
      }
      const atMs = at === undefined ? this.#now() : instant(at);
      const executed = this.#executedWindows(dispatch);
      const candidates = [...this.#standingSlots(dispatch).values()]
        .filter((slot) => {
          if (slot.startMs < atMs) return false;
          const overlap = executed.reduce(
            (total, window) =>
              total +
              overlapMs(window.startMs, window.endMs ?? atMs, slot.startMs, slot.endMs),
            0,
          );
          return overlap <= 0;
        })
        .sort((a, b) => a.startMs - b.startMs);
      if (!candidates.length) {
        throw invalidState('没有尚未发生的削减可撤回：' + dispatchId);
      }
      let chosen;
      if (scope === 'slots') {
        if (!Array.isArray(slotStarts) || slotStarts.length === 0) {
          throw validation('scope=slots 时必须提供 slotStarts');
        }
        const wanted = new Set(slotStarts.map((value) => instant(value)));
        chosen = candidates.filter((slot) => wanted.has(slot.startMs));
        if (chosen.length !== wanted.size) {
          throw validation('有区间不可撤回（已开始、已有执行回执或不在承诺内）', {
            requested: [...wanted],
            withdrawable: candidates.map((slot) => slot.startMs),
          });
        }
      } else if (scope === 'next') {
        chosen = candidates.slice(0, 1);
      } else if (scope === 'all') {
        chosen = candidates;
      } else {
        throw validation('撤回范围只能是 all、next 或 slots：' + scope);
      }
      this.#withdrawalSeq += 1;
      const withdrawal = {
        id: 'W-' + dispatch.id + '-' + this.#withdrawalSeq,
        scope,
        requestedAtMs: atMs,
        reason: reason ?? '紧急保产要求',
        kwh: round(sum(chosen.map((slot) => slot.committedKwh))),
        slots: chosen.map((slot) => ({
          startMs: slot.startMs,
          endMs: slot.endMs,
          key: slot.key,
          kwh: slot.committedKwh,
        })),
        grid: { status: 'pending', respondedAtMs: null, note: null },
      };
      dispatch.withdrawals.push(withdrawal);
      dispatch.state = this.#recomputeState(dispatch);
      return this.#dispatchView(dispatch);
    });
  }

  /** Record the grid's answer to a withdrawal request. */
  confirmWithdrawal({ dispatchId, withdrawalId, acknowledged, at, note } = {}) {
    return this.#withLock(() => {
      const dispatch = this.dispatch(dispatchId);
      const withdrawal = dispatch.withdrawals.find((item) => item.id === withdrawalId);
      if (!withdrawal) throw notFound('没有此撤回申请：' + withdrawalId);
      if (withdrawal.grid.status !== 'pending') {
        throw conflict('该撤回已由电网答复：' + withdrawalId);
      }
      withdrawal.grid = {
        status: acknowledged === false ? 'rejected' : 'acknowledged',
        respondedAtMs: at === undefined ? this.#now() : instant(at),
        note: note ?? null,
      };
      dispatch.state = this.#recomputeState(dispatch);
      return this.#dispatchView(dispatch);
    });
  }

  #recomputeState(dispatch) {
    if (dispatch.slotCommitments.length === 0) return DispatchStates.DECLINED;
    if (this.#standingSlots(dispatch).size === 0) return DispatchStates.WITHDRAWN;
    // A rejected withdrawal changes nothing: the old commitment stands and
    // the dispatch is simply accepted again.
    const acknowledged = dispatch.withdrawals.some(
      (withdrawal) => withdrawal.grid.status === 'acknowledged',
    );
    const pending = dispatch.withdrawals.some(
      (withdrawal) => withdrawal.grid.status === 'pending',
    );
    if (acknowledged || pending) return DispatchStates.PARTIALLY_WITHDRAWN;
    return DispatchStates.ACCEPTED;
  }

  /** Duty system reports a device stop, resume or rejected resume. */
  reportControl(record) {
    return this.#withLock(() => {
      const event = new ControlEvent(record);
      if (this.#controls.some((existing) => existing.id === event.id)) {
        throw conflict('回执编号已存在：' + event.id);
      }
      const dispatch = this.dispatch(event.dispatch);
      if (!this.#knownTarget(dispatch, event.target)) {
        throw validation('回执设备不在该邀约的计划内：' + event.target);
      }
      // A report may predate the answer (the device physically stopped early).
      // That is allowed: the executed interval is still clipped to the
      // receipt's own acceptance time and to the dispatch window, so it can
      // never inflate what the park claims to the grid.
      this.#controls.push(event);
      return {
        event: event.toJSON(),
        execution: this.#executionView(dispatch),
        recovery: this.#recoveryView(dispatch),
        withdrawalCandidates: this.#withdrawalCandidates(dispatch),
      };
    });
  }

  #knownTarget(dispatch, target) {
    if (!dispatch.answer) return false;
    return this.#plannedTargets(dispatch).has(target);
  }

  /** Every device target that appears in this dispatch's plan. */
  #plannedTargets(dispatch) {
    const targets = new Set();
    for (const slot of dispatch.slotCommitments) {
      for (const job of slot.jobs) targets.add(job.job);
    }
    for (const job of dispatch.answer?.restoration.jobs ?? []) targets.add(job.job);
    return targets;
  }

  #executedWindows(dispatch) {
    const windows = [];
    for (const target of this.#plannedTargets(dispatch)) {
      const { intervals } = targetIntervals(this.#controls, target, { nowMs: this.#now() });
      windows.push(...intervals.map((interval) => ({ ...interval, target })));
    }
    return windows;
  }

  /**
   * Executed reduction as proven by device receipts.
   *
   * Before a stop receipt nothing is counted, however much the plan promised.
   * A late receipt can only cover the interval it shows — it can never move
   * the executed start earlier than its own `acceptedAt`.
   */
  #executionView(dispatch) {
    const merged = [];
    for (const target of this.#plannedTargets(dispatch)) {
      const { intervals } = targetIntervals(this.#controls, target, { nowMs: this.#now() });
      const clipped = [];
      for (const interval of intervals) {
        const startMs = Math.max(interval.startMs, dispatch.request.startMs);
        const endMs = Math.min(interval.endMs ?? this.#now(), dispatch.request.endMs);
        if (endMs > startMs) clipped.push({ ...interval, startMs, endMs, target });
      }
      // Merge only evidence for the same device: two devices off at the same
      // time are two independent reductions.
      merged.push(...unionIntervals(clipped).map((interval) => ({ ...interval, target })));
    }
    // Receipts prove a device was off.  They only prove reduction to the
    // extent the slot plan had assigned that job energy there.  Merge per
    // device only: two different devices running at once are two reductions,
    // not one.
    const executedKwh = round(
      sum(
        merged.map((interval) => {
          let kwh = 0;
          for (const slot of dispatch.slotCommitments) {
            const overlap = overlapMs(interval.startMs, interval.endMs, slot.startMs, slot.endMs);
            if (overlap <= 0) continue;
            const slotKwh = sum(
              slot.jobs
                .filter((job) => job.job === interval.target)
                .map((job) => job.kwh),
            );
            kwh += slotKwh * (overlap / (slot.endMs - slot.startMs));
          }
          return kwh;
        }),
      ),
    );
    const confirmed = merged.length > 0;
    return {
      confirmedStopped: confirmed,
      source: confirmed ? 'device_receipt' : 'none',
      executedKwh,
      intervals: merged.map((interval) => ({
        target: interval.target,
        startMs: interval.startMs,
        endMs: interval.endMs,
        startReportId: interval.evidence[0]?.startReportId ?? null,
        endReportId: interval.evidence.at(-1)?.endReportId ?? null,
      })),
      note: confirmed
        ? '仅统计回执所示的已作用区间'
        : '设备尚未证实停机，不能对外称削减已执行',
    };
  }

  #withdrawalCandidates(dispatch) {
    const atMs = this.#now();
    const executed = this.#executedWindows(dispatch);
    return [...this.#standingSlots(dispatch).values()]
      .filter((slot) => {
        if (slot.startMs < atMs) return false;
        return !executed.some(
          (window) =>
            overlapMs(window.startMs, window.endMs ?? atMs, slot.startMs, slot.endMs) > 0,
        );
      })
      .map((slot) => ({
        startMs: slot.startMs,
        endMs: slot.endMs,
        key: slot.key,
        kwh: slot.committedKwh,
      }));
  }

  /**
   * What the next shift must still restore, and by when.
   *
   * The remaining debt is replanned against the shared feeder capacity, in
   * confirmation order, so the slots shown reflect what actually still fits —
   * not the original plan, which may already be partly used by a later
   * dispatch or blocked by a job that failed to resume.
   */
  #recoveryView(dispatch) {
    if (!dispatch.answer || dispatch.state === DispatchStates.DECLINED) return null;
    const atMs = this.#now();
    const feeder = this.feeder(dispatch.feederId);
    const reservation = this.#restorationReservations({ feeder, nowMs: atMs });
    const debt = reservation.debts.find((entry) => entry.dispatch.id === dispatch.id);
    const deadlineMs = dispatch.answer.restoration.deadlineMs;
    const items = [];
    if (debt) {
      for (const job of debt.jobs) {
        const slots =
          debt.schedule?.slots
            .filter((slot) => slot.job === job.job)
            .map((slot) => ({ startMs: slot.startMs, endMs: slot.endMs, kwh: slot.kwh })) ?? [];
        items.push({
          job: job.job,
          owedKwh: round(job.owedKwh),
          restoredKwh: round(job.restoredKwh),
          owedTotalKwh: round(job.owedTotalKwh),
          restoreByMs: deadlineMs,
          slots,
          scheduledKwh: round(sum(slots.map((slot) => slot.kwh))),
          unfits: debt.missed || debt.schedule?.shortfallKwh > EPSILON,
        });
      }
    }
    return {
      deadlineMs,
      overdue: atMs > deadlineMs && items.length > 0,
      backlog: reservation.backlog,
      items,
    };
  }

  /**
   * Settle one feeder against its confirmed meter.
   *
   * The first settlement of a slot is frozen: a later meter revision changes
   * the reported figure but cannot re-open the paid allocation, and it never
   * touches the production basis captured at answer time.
   */
  settleFeeder(feederId, { at } = {}) {
    return this.#withLock(() => {
      const feeder = this.feeder(feederId);
      const dispatches = [...this.#dispatches.values()]
        .filter((dispatch) => dispatch.feederId === feeder.id && this.#isLive(dispatch))
        .sort((a, b) => {
          const order = compareDispatchPriority(a, b);
          return order !== 0 ? order : a.id.localeCompare(b.id);
        })
        .map((dispatch) => ({
          ...dispatch,
          slotCommitments: [...this.#standingSlots(dispatch).values()],
        }));
      const previous = this.#settlements.get(feeder.id);
      const fresh = settleFeeder({
        feeder,
        dispatches,
        meter: this.#meter,
        untilMs: at === undefined ? undefined : instant(at),
      });
      const settledAtMs = at === undefined ? this.#now() : instant(at);
      const result = this.#mergeSettlement(previous, fresh, feeder, settledAtMs);
      this.#settlements.set(feeder.id, result);
      // A dispatch whose every standing slot now has verified meter evidence
      // is settled.  Settlement freezes the paid allocation; the dispatch may
      // still be audited, but it can no longer change its promise.
      const verifiedSlots = new Set(
        result.slots.filter((slot) => slot.status === 'verified').map((slot) => slot.startMs),
      );
      for (const dispatch of this.#dispatches.values()) {
        if (dispatch.feederId !== feeder.id) continue;
        if (!this.#isLive(dispatch)) continue;
        const standing = [...this.#standingSlots(dispatch).keys()];
        if (standing.length > 0 && standing.every((startMs) => verifiedSlots.has(startMs))) {
          dispatch.state = DispatchStates.SETTLED;
        }
      }
      return result;
    });
  }

  settlement(feederId) {
    const settlement = this.#settlements.get(feederId);
    if (!settlement) throw notFound('该馈线尚未结算：' + feederId);
    return settlement;
  }

  #mergeSettlement(previous, fresh, feeder, settledAtMs) {
    const previousSlots = new Map((previous?.slots ?? []).map((slot) => [slot.startMs, slot]));
    const slots = fresh.slots.map((slot) => {
      const frozen = previousSlots.get(slot.startMs);
      if (!frozen || frozen.status !== 'verified') {
        return { ...slot, settledAtMs, frozen: false };
      }
      // Already paid: keep the paid allocation, disclose revision deltas for
      // audit only.  Corrections never re-pay a settled invitation.
      const paidByDispatch = new Map(
        frozen.allocations.map((allocation) => [allocation.dispatchId, allocation.allocatedKwh]),
      );
      const revisedByDispatch = new Map(
        slot.allocations.map((allocation) => [allocation.dispatchId, allocation.allocatedKwh]),
      );
      const adjustments = [];
      for (const dispatchId of new Set([...paidByDispatch.keys(), ...revisedByDispatch.keys()])) {
        const paid = paidByDispatch.get(dispatchId) ?? 0;
        const revised = revisedByDispatch.get(dispatchId) ?? 0;
        if (Math.abs(paid - revised) > EPSILON) {
          adjustments.push({
            dispatchId,
            paidKwh: round(paid),
            revisedKwh: round(revised),
            deltaKwh: round(revised - paid),
            note: '电表订正只作差额披露，不重开已结算的补偿',
          });
        }
      }
      return {
        ...slot,
        allocations: frozen.allocations,
        paidKwh: frozen.allocatedKwh,
        paidAllocations: frozen.allocations,
        adjustments,
        reductionKwh: frozen.reductionKwh,
        settledAtMs: frozen.settledAtMs,
        frozen: true,
      };
    });
    return {
      feeder: feeder.id,
      slotMinutes: feeder.slotMinutes,
      settledAtMs,
      revision: (previous?.revision ?? 0) + 1,
      slots,
      // Per-dispatch totals are rebuilt from the merged slots so a frozen
      // (already paid) allocation can never be replaced by a fresh, larger
      // one in the summary.
      dispatches: summarizeSettledDispatches(slots),
    };
  }

  /**
   * Operator/grid-facing dispatch view: commitment, changes, execution and
   * (when settled) measured result.
   */
  #dispatchView(dispatch) {
    const answered = dispatch.answer;
    const standing = answered ? this.#standingSlots(dispatch) : new Map();
    const pendingWithdrawals = dispatch.withdrawals.filter(
      (withdrawal) => withdrawal.grid.status === 'pending',
    );
    const ledger = answered
      ? dispatch.slotCommitments.map((slot) => ({
          startMs: slot.startMs,
          endMs: slot.endMs,
          key: slot.key,
          committedKwh: slot.committedKwh,
          status: standing.has(slot.startMs) ? 'standing' : 'withdrawn_confirmed',
        }))
      : [];
    return {
      id: dispatch.id,
      feeder: dispatch.feederId,
      state: dispatch.state,
      request: {
        start: dispatch.request.start,
        end: dispatch.request.end,
        bidKw: dispatch.request.bidKw,
        recoveryEnd: dispatch.request.recoveryEnd,
      },
      answer: answered
        ? {
            answeredAtMs: dispatch.answeredAtMs,
            gridConfirmedAtMs: dispatch.gridConfirmedAtMs,
            accepted: answered.accepted,
            requestedTotalKwh: answered.requestedTotalKwh,
            committedTotalKwh: answered.committedTotalKwh,
            shortfallKwh: answered.shortfallKwh,
            declinedBecause: answered.declinedBecause,
            slots: answered.slots.map((slot) => ({
              startMs: slot.startMs,
              endMs: slot.endMs,
              key: slot.key,
              baselineKw: slot.baselineKw,
              limitKw: slot.limitKw,
              rigidKw: slot.rigidKw,
              requestedKwh: slot.requestedKwh,
              reducibleKwh: slot.reducibleKwh,
              reservedKwh: slot.reservedKwh,
              committedKwh: slot.committedKwh,
              committedKw: slot.committedKw,
              reasons: slot.reasons,
            })),
            restoration: answered.restoration,
            basis: dispatch.basis.describe(),
            feederLimits: dispatch.feederSnapshot.describe(),
          }
        : null,
      externalCommitment: {
        totalKwh: answered ? answered.committedTotalKwh : 0,
        standingKwh: round(this.#standingKwh(dispatch)),
        slots: ledger,
        pendingWithdrawals: pendingWithdrawals.map((withdrawal) => ({
          id: withdrawal.id,
          reason: withdrawal.reason,
          kwh: withdrawal.kwh,
          slots: withdrawal.slots,
          gridStatus: withdrawal.grid.status,
        })),
        // 旧对外承诺中已经无法做到、但电网尚未确认撤回的部分
        unachievable: pendingWithdrawals.flatMap((withdrawal) =>
          withdrawal.slots.map((slot) => ({
            withdrawalId: withdrawal.id,
            startMs: slot.startMs,
            endMs: slot.endMs,
            key: slot.key,
            kwh: slot.kwh,
          })),
        ),
      },
      withdrawals: dispatch.withdrawals.map((withdrawal) => ({
        id: withdrawal.id,
        reason: withdrawal.reason,
        kwh: withdrawal.kwh,
        slots: withdrawal.slots,
        requestedAtMs: withdrawal.requestedAtMs,
        grid: withdrawal.grid,
      })),
      execution: answered ? this.#executionView(dispatch) : null,
      recovery:
        answered && dispatch.state !== DispatchStates.DECLINED
          ? this.#recoveryView(dispatch)
          : null,
    };
  }

  status(dispatchId) {
    return this.#dispatchView(this.dispatch(dispatchId));
  }

  listDispatches(feederId = null) {
    return [...this.#dispatches.values()]
      .filter((dispatch) => feederId === null || dispatch.feederId === feederId)
      .map((dispatch) => this.#dispatchView(dispatch));
  }

  /**
   * Grid-side audit of one feeder: original commitments, changes with the
   * grid's answer, measured figures and where each difference belongs.
   */
  gridView(feederId) {
    const feeder = this.feeder(feederId);
    const dispatches = [...this.#dispatches.values()].filter(
      (dispatch) => dispatch.feederId === feeder.id,
    );
    const settlement = this.#settlements.get(feeder.id) ?? null;
    const settlementByDispatch = new Map(
      (settlement?.dispatches ?? []).map((record) => [record.dispatchId, record]),
    );
    return {
      feeder: feeder.id,
      slotMinutes: feeder.slotMinutes,
      dispatches: dispatches.map((dispatch) => {
        const settled = settlementByDispatch.get(dispatch.id) ?? null;
        const committedKwh = dispatch.answer?.committedTotalKwh ?? 0;
        // A dispatch has a measured figure once at least one of its slots has
        // meter evidence; slots still awaiting evidence are counted as
        // pending, not as a shortfall.
        const measuredSlots = (settlement?.slots ?? []).filter((slot) =>
          slot.allocations.some((allocation) => allocation.dispatchId === dispatch.id),
        );
        const hasEvidence = measuredSlots.some((slot) => slot.status === 'verified');
        const verifiedKwh = hasEvidence ? (settled?.verifiedKwh ?? 0) : null;
        const pendingKwh = settled?.pendingKwh ?? 0;
        return {
          id: dispatch.id,
          state: dispatch.state,
          confirmedAtMs: dispatch.gridConfirmedAtMs,
          committedKwh,
          standingKwh: round(this.#standingKwh(dispatch)),
          declinedBecause: dispatch.answer?.declinedBecause ?? null,
          changes: dispatch.withdrawals.map((withdrawal) => ({
            id: withdrawal.id,
            reason: withdrawal.reason,
            kwh: withdrawal.kwh,
            slots: withdrawal.slots,
            requestedAtMs: withdrawal.requestedAtMs,
            gridStatus: withdrawal.grid.status,
            gridRespondedAtMs: withdrawal.grid.respondedAtMs,
          })),
          measured: settled
            ? {
                verifiedKwh: settled.verifiedKwh,
                shortKwh: settled.shortKwh,
                pendingKwh: settled.pendingKwh,
                slots: settled.slots,
              }
            : null,
          difference: {
            attribution:
              verifiedKwh === null
                ? 'not_settled'
                : committedKwh - verifiedKwh - pendingKwh > EPSILON
                  ? 'park_shortfall'
                  : 'verified',
            committedKwh,
            verifiedKwh,
            pendingKwh: round(pendingKwh),
            gapKwh:
              verifiedKwh === null
                ? null
                : round(Math.max(0, committedKwh - verifiedKwh - pendingKwh)),
          },
        };
      }),
      settlement,
    };
  }

  /** Tasks the next shift must restore, grouped by job and deadline. */
  shiftHandover(feederId = null) {
    const rows = [];
    for (const dispatch of this.#dispatches.values()) {
      if (feederId !== null && dispatch.feederId !== feederId) continue;
      if (!dispatch.answer || dispatch.state === DispatchStates.DECLINED) continue;
      const recovery = this.#recoveryView(dispatch);
      if (!recovery) continue;
      for (const item of recovery.items) {
        const feeder = this.feeder(dispatch.feederId);
        rows.push({
          dispatchId: dispatch.id,
          feeder: dispatch.feederId,
          job: item.job,
          owedKwh: item.owedKwh,
          restoredKwh: item.restoredKwh,
          restoreByMs: item.restoreByMs,
          restoreBy: formatInstant(item.restoreByMs, feeder.offsetMinutes),
          overdue: recovery.overdue,
          slots: item.slots.map((slot) => ({
            startMs: slot.startMs,
            endMs: slot.endMs,
            kwh: slot.kwh,
            label: formatSlot(slot, feeder.offsetMinutes),
          })),
        });
      }
    }
    rows.sort((a, b) => a.restoreByMs - b.restoreByMs || a.dispatchId.localeCompare(b.dispatchId));
    return rows;
  }

  /** Slot-level plan view used by the operator before answering. */
  feederPlan(feederId, start, end) {
    const feeder = this.feeder(feederId);
    const startMs = instant(start);
    const endMs = instant(end);
    const nowMs = this.#now();
    const basis = ProductionBasis.capture({
      workorders: this.#workorders.filter((workorder) => workorder.feeder === feeder.id),
      capturedAtMs: nowMs,
    });
    const context = this.#restorationReservations({ feeder, nowMs });
    const slots = [];
    const step = feeder.slotMinutes * 60_000;
    for (let cursor = startMs; cursor < endMs; cursor += step) {
      const key = slotKey(cursor, feeder.offsetMinutes);
      const baselineKw = feeder.baselineFor(key);
      const limitKw = feeder.limitFor(key);
      const rigidKw = basis.mandatoryKwAt(feeder.id, cursor);
      slots.push({
        startMs: cursor,
        endMs: cursor + step,
        key,
        baselineKw: baselineKw ?? null,
        limitKw: limitKw ?? null,
        rigidKw,
        reducibleKwh: round(
          Math.max(0, (baselineKw ?? 0) - rigidKw) * (feeder.slotMinutes / 60),
        ),
        reservedCommitmentKwh: round(context.reservedCommitmentKwh(cursor)),
        reservedRestorationKwh: round(context.reservedRestorationKwh(cursor)),
      });
    }
    return { feeder: feeder.id, backlog: context.backlog, slots };
  }

  // Meter ingestion is part of the service's public surface; the ledger
  // itself lives in meter.mjs.
  reportMeter(record) {
    return this.#withLock(() => {
      const feeder = this.feeder(record.feeder ?? this.#feederForMeter(record.meter));
      if (!feeder.ownsMeter(record.meter)) {
        throw validation('该电表不属于馈线 ' + feeder.id + '：' + record.meter);
      }
      const bucketMs = instant(record.bucket);
      if (floorSlot(bucketMs, feeder.slotMinutes, feeder.offsetMinutes) !== bucketMs) {
        throw validation('电表区间须对齐到馈线 ' + feeder.slotMinutes + ' 分钟计量周期');
      }
      const stored = this.#meter.add({
        ...record,
        bucket: bucketMs,
        direction: record.direction ?? Direction.PURCHASE,
      });
      return {
        ...stored,
        bucket: formatInstant(stored.bucketMs, feeder.offsetMinutes),
        history: this.#meter.history(stored.meter, stored.bucketMs, stored.direction),
      };
    });
  }

  #feederForMeter(meterId) {
    const feeder = [...this.#feeders.values()].find((item) => item.ownsMeter(meterId));
    if (!feeder) throw notFound('没有此电表对应的馈线：' + meterId);
    return feeder.id;
  }
}

function formatSlot(slot, offsetMinutes) {
  return (
    formatInstant(slot.startMs, offsetMinutes) +
    '–' +
    formatInstant(slot.endMs, offsetMinutes).slice(11)
  );
}

/**
 * Per-dispatch settlement totals derived strictly from the merged slots.
 *
 * Verified slots contribute paid kWh; slots still waiting for meter evidence
 * are tracked separately as `pendingKwh`, never as a shortfall.  This keeps a
 * frozen slot paying exactly what it already paid.
 */
function summarizeSettledDispatches(slots) {
  const byDispatch = new Map();
  const ensure = (dispatchId) => {
    const record = byDispatch.get(dispatchId) ?? {
      dispatchId,
      verifiedKwh: 0,
      shortKwh: 0,
      pendingKwh: 0,
      slots: [],
    };
    byDispatch.set(dispatchId, record);
    return record;
  };
  for (const slot of slots) {
    if (slot.status === 'pendingEvidence') {
      for (const allocation of slot.allocations) {
        const record = ensure(allocation.dispatchId);
        record.pendingKwh += allocation.committedKwh;
        record.slots.push({
          startMs: slot.startMs,
          key: slot.key,
          status: 'pendingEvidence',
          committedKwh: allocation.committedKwh,
          allocatedKwh: 0,
        });
      }
      continue;
    }
    if (slot.status !== 'verified') continue;
    for (const allocation of slot.allocations) {
      const record = ensure(allocation.dispatchId);
      record.verifiedKwh += allocation.allocatedKwh;
      record.shortKwh += allocation.unverifiedKwh ?? 0;
      record.slots.push({
        startMs: slot.startMs,
        key: slot.key,
        status: 'verified',
        allocatedKwh: allocation.allocatedKwh,
      });
    }
  }
  return [...byDispatch.values()].map((record) => ({
    ...record,
    verifiedKwh: round(record.verifiedKwh),
    shortKwh: round(record.shortKwh),
    pendingKwh: round(record.pendingKwh),
  }));
}
