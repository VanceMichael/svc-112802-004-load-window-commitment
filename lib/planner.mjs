import { slotKey } from './time.mjs';

function round(value, digits = 6) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export const SlotReasons = Object.freeze({
  BACKLOG: {
    code: 'RECOVERY_BACKLOG',
    message: '本馈线有工序未如期恢复，余下窗口须先保其补回电量，暂不承诺新的可移用电',
  },
  BASELINE_UNKNOWN: {
    code: 'BASELINE_UNKNOWN',
    message: '该区间没有获确认的生产基准，无法核定可削减量',
  },
  LIMIT_UNKNOWN: {
    code: 'LIMIT_UNKNOWN',
    message: '该区间没有配置馈线功率上限，不能对外承诺',
  },
  RIGID_OVER_LIMIT: {
    code: 'RIGID_OVER_LIMIT',
    message: '刚性保产用电已超过该区间馈线上限',
  },
  NO_REDUCIBLE_LOAD: {
    code: 'NO_REDUCIBLE_LOAD',
    message: '该区间没有高于刚性保产底线的可移用电',
  },
  NO_DEFERRABLE_JOB: {
    code: 'NO_DEFERRABLE_JOB',
    message: '该区间没有仍在计划内、尚有可移电量的工序',
  },
  SURPLUS_RESERVED: {
    code: 'SURPLUS_RESERVED',
    message: '该区间的可移用电已由先答复的邀约占用，不能重复承诺',
  },
  BUFFER_SHORT: {
    code: 'BUFFER_SHORT',
    message: '相关工序可推迟的电量已不足以覆盖该区间',
  },
  RECOVERY_SHORT: {
    code: 'RECOVERY_SHORT',
    message: '恢复截止前无法补回该削减，或在恢复时无法满足馈线容量',
  },
  PARTIAL: {
    code: 'PARTIAL',
    message: '该区间只能承诺部分削减',
  },
});

function addReason(list, reason) {
  if (!list.some((entry) => entry.code === reason.code)) {
    list.push({ code: reason.code, message: reason.message });
  }
}

/**
 * Schedules deferred energy back into [dispatch end, recovery deadline).
 *
 * Restoration is limited by the feeder cap in each slot, after the load that
 * must already be running there (confirmed baseline, but never below the
 * rigid production floor), and after restoration already promised to other
 * dispatches.  Restoration energy is itself an extra draw, so it can never
 * exceed a job's own mandatory power in a slot.  Jobs may restore at
 * different times; only the total must fit before the deadline.
 */
class RestorationPlanner {
  constructor({ feeder, basis, context, startMs, endMs }) {
    this.feeder = feeder;
    this.basis = basis;
    this.context = context;
    this.hours = feeder.slotMinutes / 60;
    this.step = feeder.slotMinutes * 60_000;
    this.slots = [];
    for (let cursor = startMs; cursor < endMs; cursor += this.step) {
      this.slots.push({
        startMs: cursor,
        endMs: cursor + this.step,
        key: slotKey(cursor, feeder.offsetMinutes),
        scheduled: [],
      });
    }
  }

  capacityFor(job, slot) {
    const limitKw = this.feeder.limitFor(slot.key);
    if (limitKw === undefined) {
      return { kwh: 0, reason: SlotReasons.LIMIT_UNKNOWN };
    }
    // Restoration feasibility is about the feeder cap and the production that
    // must already be running.  The DR baseline belongs to the response
    // interval, not to the recovery window, so it is not used here.
    const rigidKw = this.basis.mandatoryKwAt(this.feeder.id, slot.startMs);
    const reservedKwh = this.context.reservedRestorationKwh(slot.startMs);
    const alreadyKwh = slot.scheduled.reduce((sum, item) => sum + item.kwh, 0);
    const ownKwh = slot.scheduled
      .filter((item) => item.job === job.job)
      .reduce((sum, item) => sum + item.kwh, 0);
    const headroomKwh = Math.max(
      0,
      (limitKw - rigidKw) * this.hours - reservedKwh - alreadyKwh,
    );
    const jobCapKwh = Math.max(0, job.mandatoryKw * this.hours - ownKwh);
    return {
      kwh: Math.min(headroomKwh, jobCapKwh),
      loadKw: rigidKw,
      limitKw,
      assumedFloor: this.feeder.baselineFor(slot.key) === undefined,
    };
  }

  /** Place a job's energy in the earliest feasible restoration slots. */
  schedule(job, wantedKwh) {
    let remaining = wantedKwh;
    const placed = [];
    for (const slot of this.slots) {
      if (remaining <= 1e-9) break;
      const { kwh: capacityKwh } = this.capacityFor(job, slot);
      const take = Math.min(remaining, capacityKwh);
      if (take <= 1e-9) continue;
      slot.scheduled.push({ job: job.job, kwh: take });
      placed.push({ startMs: slot.startMs, endMs: slot.endMs, kwh: take });
      remaining -= take;
    }
    return { scheduledKwh: round(wantedKwh - remaining), placed };
  }

  totalCapacityKwh() {
    return round(
      this.slots.reduce((sum, slot) => {
        const limitKw = this.feeder.limitFor(slot.key);
        if (limitKw === undefined) return sum;
        const rigidKw = this.basis.mandatoryKwAt(this.feeder.id, slot.startMs);
        const reservedKwh = this.context.reservedRestorationKwh(slot.startMs);
        return sum + Math.max(0, (limitKw - rigidKw) * this.hours - reservedKwh);
      }, 0),
    );
  }
}

/**
 * Re-plan the energy an unfinished job owes after it failed to resume.
 *
 * The remaining window is rebuilt from `startMs`; other dispatches' reserved
 * restoration still counts against it, but the failed job's own previous
 * reservations are dropped and replaced by this schedule.  `shortfallKwh > 0`
 * means the feeder can no longer fit the debt before the deadline, and the
 * caller must stop promising new movable load there.
 */
export function scheduleOwedRestoration({
  feeder,
  basis,
  startMs,
  endMs,
  jobs,
  reservedRestorationKwh = () => 0,
}) {
  const planner = new RestorationPlanner({
    feeder,
    basis,
    context: { reservedRestorationKwh },
    startMs,
    endMs,
  });
  let owedKwh = 0;
  const scheduled = [];
  for (const job of jobs) {
    const jobEntry = normalizeJob(
      { job: job.job, mandatoryKw: job.mandatoryKw, fromMs: 0, untilMs: Number.MAX_SAFE_INTEGER },
      job.owedKwh,
    );
    const result = planner.schedule(jobEntry, job.owedKwh);
    owedKwh += job.owedKwh;
    for (const item of result.placed) {
      scheduled.push({ job: job.job, startMs: item.startMs, endMs: item.endMs, kwh: round(item.kwh) });
    }
  }
  const scheduledKwh = round(scheduled.reduce((sum, item) => sum + item.kwh, 0));
  return {
    startMs,
    endMs,
    owedKwh: round(owedKwh),
    scheduledKwh,
    shortfallKwh: round(Math.max(0, owedKwh - scheduledKwh)),
    slots: scheduled,
  };
}


function normalizeJob(workorder, bufferLeftKwh) {
  return {
    job: workorder.job,
    mandatoryKw: workorder.mandatoryKw,
    fromMs: workorder.fromMs,
    untilMs: workorder.untilMs,
    bufferLeftKwh,
    source: workorder.id,
  };
}

/**
 * Produce the answer to one invitation.
 *
 * The context exposes the reserved surplus and restoration capacity of every
 * earlier answered invitation, so two invitations answered one after the
 * other can never both count the same deferrable energy.  When
 * `context.backlog` is set, new commitments on the feeder are refused so the
 * unfinished recovery keeps its window.
 *
 * Each slot either carries committed kWh (with the jobs whose buffer funds
 * it) or concrete reasons it cannot be committed.
 */
export function planAnswer({ feeder, basis, request, context }) {
  const hours = feeder.slotMinutes / 60;
  const step = feeder.slotMinutes * 60_000;
  const requestedPerSlotKwh = request.bidKw * hours;
  const slotCount = Math.round((request.endMs - request.startMs) / step);
  const requestedTotalKwh = round(requestedPerSlotKwh * slotCount);

  const participantNames = new Set();
  for (let cursor = request.startMs; cursor < request.endMs; cursor += step) {
    for (const job of basis.jobsAt(feeder.id, cursor)) {
      participantNames.add(job);
    }
  }
  const jobsByName = new Map();
  for (const workorder of basis.forFeeder(feeder.id)) {
    if (!participantNames.has(workorder.job) || jobsByName.has(workorder.job)) continue;
    jobsByName.set(
      workorder.job,
      normalizeJob(workorder, Math.max(0, context.bufferLeftKwh(workorder.job))),
    );
  }

  const recoveryEndMs = Math.min(
    request.recoveryEndMs,
    request.endMs + feeder.recoveryMinutes * 60_000,
  );
  const restoration = new RestorationPlanner({
    feeder,
    basis,
    context,
    startMs: request.endMs,
    endMs: recoveryEndMs,
  });

  const slots = [];
  let committedTotalKwh = 0;
  const refusedSlots = [];

  for (let cursor = request.startMs; cursor < request.endMs; cursor += step) {
    const key = slotKey(cursor, feeder.offsetMinutes);
    const limitKw = feeder.limitFor(key);
    const baselineKw = feeder.baselineFor(key);
    const rigidKw = basis.mandatoryKwAt(feeder.id, cursor);
    const reservedKwh = context.reservedCommitmentKwh(cursor);
    const reducibleKw = baselineKw === undefined ? 0 : Math.max(0, baselineKw - rigidKw);
    const reducibleKwh = reducibleKw * hours;
    const reasons = [];
    const reductionJobs = [];
    let committedKwh = 0;

    if (context.backlog) {
      addReason(reasons, SlotReasons.BACKLOG);
    } else {
      if (baselineKw === undefined) addReason(reasons, SlotReasons.BASELINE_UNKNOWN);
      if (limitKw === undefined) addReason(reasons, SlotReasons.LIMIT_UNKNOWN);
      if (limitKw !== undefined && rigidKw > limitKw) {
        addReason(reasons, SlotReasons.RIGID_OVER_LIMIT);
      }
      if (baselineKw !== undefined && reducibleKw <= 0) {
        addReason(reasons, SlotReasons.NO_REDUCIBLE_LOAD);
      }
      const hardBlocked =
        baselineKw === undefined ||
        limitKw === undefined ||
        rigidKw > limitKw ||
        reducibleKw <= 0;

      if (!hardBlocked) {
        const availableKwh = Math.max(0, reducibleKwh - reservedKwh);
        if (availableKwh <= 1e-9) {
          addReason(reasons, SlotReasons.SURPLUS_RESERVED);
        } else {
          const activeJobs = basis
            .jobsAt(feeder.id, cursor)
            .map((job) => jobsByName.get(job))
            .filter((job) => job && job.bufferLeftKwh > 1e-9);
          if (activeJobs.length === 0) {
            addReason(reasons, SlotReasons.NO_DEFERRABLE_JOB);
          } else {
            const totalBufferKwh = activeJobs.reduce((sum, job) => sum + job.bufferLeftKwh, 0);
            const wanted = Math.min(requestedPerSlotKwh, availableKwh, totalBufferKwh);
            if (wanted + 1e-9 < requestedPerSlotKwh && totalBufferKwh + 1e-9 < requestedPerSlotKwh) {
              addReason(reasons, SlotReasons.BUFFER_SHORT);
            }
            let remaining = wanted;
            for (const job of activeJobs) {
              if (remaining <= 1e-9) break;
              const desired = Math.min(remaining, job.bufferLeftKwh);
              const { scheduledKwh } = restoration.schedule(job, desired);
              if (scheduledKwh <= 1e-9) continue;
              committedKwh += scheduledKwh;
              remaining -= scheduledKwh;
              job.bufferLeftKwh -= scheduledKwh;
              reductionJobs.push({ job: job.job, kwh: round(scheduledKwh), source: job.source });
            }
            if (committedKwh + 1e-9 < wanted) {
              addReason(reasons, SlotReasons.RECOVERY_SHORT);
            }
            if (committedKwh > 1e-9 && committedKwh + 1e-9 < requestedPerSlotKwh) {
              addReason(reasons, SlotReasons.PARTIAL);
            }
          }
        }
      }
    }

    if (committedKwh <= 1e-9) {
      committedKwh = 0;
      reductionJobs.length = 0;
      refusedSlots.push({ startMs: cursor, endMs: cursor + step, key, reasons });
    } else {
      committedTotalKwh += committedKwh;
    }

    slots.push({
      startMs: cursor,
      endMs: cursor + step,
      key,
      baselineKw: baselineKw ?? null,
      limitKw: limitKw ?? null,
      rigidKw,
      reducibleKwh: round(reducibleKwh),
      reservedKwh: round(reservedKwh),
      requestedKwh: round(requestedPerSlotKwh),
      committedKwh: round(committedKwh),
      committedKw: round(committedKwh / hours),
      jobs: reductionJobs,
      reasons,
    });
  }

  const restorationByJob = new Map();
  for (const slot of restoration.slots) {
    for (const item of slot.scheduled) {
      const entry = restorationByJob.get(item.job) ?? {
        job: item.job,
        kwh: 0,
        bySlot: new Map(),
      };
      entry.kwh += item.kwh;
      entry.bySlot.set(slot.startMs, {
        startMs: slot.startMs,
        endMs: slot.endMs,
        kwh: (entry.bySlot.get(slot.startMs)?.kwh ?? 0) + item.kwh,
      });
      restorationByJob.set(item.job, entry);
    }
  }

  const committedRounded = round(committedTotalKwh);
  return {
    accepted: committedRounded > 0,
    requestedTotalKwh,
    committedTotalKwh: committedRounded,
    shortfallKwh: round(Math.max(0, requestedTotalKwh - committedRounded)),
    declinedBecause:
      committedRounded > 0 ? null : refusedSlots[0]?.reasons[0]?.code ?? 'NO_REDUCIBLE_LOAD',
    slots,
    refusedSlots,
    restoration: {
      startMs: request.endMs,
      deadlineMs: recoveryEndMs,
      deadlineClipped:
        recoveryEndMs < request.recoveryEndMs
          ? {
              requestedMs: request.recoveryEndMs,
              allowedMs: recoveryEndMs,
              message: '邀约要求的恢复截止超过馈线配置的恢复窗口，已按馈线窗口截断',
            }
          : null,
      capacityKwh: restoration.totalCapacityKwh(),
      jobs: [...restorationByJob.values()].map((entry) => ({
        job: entry.job,
        kwh: round(entry.kwh),
        slots: [...entry.bySlot.values()]
          .sort((a, b) => a.startMs - b.startMs)
          .map((slot) => ({ startMs: slot.startMs, endMs: slot.endMs, kwh: round(slot.kwh) })),
      })),
    },
  };
}
