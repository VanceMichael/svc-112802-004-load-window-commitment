import { Direction } from './meter.mjs';
import { slotKey } from './time.mjs';

function round(value, digits = 6) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/**
 * Allocate verified reductions on one feeder, slot by slot, to overlapping
 * invitations.
 *
 * Priority is the grid's confirmation order; equal timestamps fall back to
 * invitation id order.  Within a slot the verified reduction is capped by:
 *   - baseline - purchase (never negative), and
 *   - the reduction the grid had confirmed for that slot.
 * Export energy is never netted into the reduction; it is returned on its own
 * line.  A slot without a continuous valid purchase reading is left
 * `pendingEvidence` and is not allocated to anyone.
 */
export function settleFeeder({ feeder, dispatches, meter, untilMs }) {
  const slots = new Map();
  for (const dispatch of dispatches) {
    if (!dispatch.slotCommitments?.length) continue;
    for (const slot of dispatch.slotCommitments) {
      if (!slots.has(slot.startMs)) slots.set(slot.startMs, []);
      slots.get(slot.startMs).push({ dispatch, slot });
    }
  }

  const ordered = [...slots.keys()].sort((a, b) => a - b);
  const results = [];
  const perDispatch = new Map();

  for (const startMs of ordered) {
    if (untilMs !== undefined && startMs >= untilMs) continue;
    const key = slotKey(startMs, feeder.offsetMinutes);
    const entries = slots.get(startMs);
    const totals = meter.totals(feeder, startMs);
    const baselineKw = feeder.baselineFor(key);

    const confirmedCommitmentKwh = entries.reduce(
      (sum, entry) => sum + entry.slot.committedKwh,
      0,
    );

    if (!totals.valid || baselineKw === undefined) {
      results.push({
        startMs,
        key,
        status: 'pendingEvidence',
        baselineKw: baselineKw ?? null,
        purchaseKwh: totals.valid ? totals.purchaseKwh : null,
        exportKwh: totals.exportKwh,
        reductionKwh: null,
        allocatedKwh: 0,
        confirmedCommitmentKwh: round(confirmedCommitmentKwh),
        allocations: entries.map((entry) => ({
          dispatchId: entry.dispatch.id,
          committedKwh: round(entry.slot.committedKwh),
          allocatedKwh: 0,
          unverifiedKwh: round(entry.slot.committedKwh),
          status: 'pendingEvidence',
        })),
        issues: [
          ...totals.issues,
          ...(baselineKw === undefined
            ? [{ code: 'BASELINE_MISSING', message: key + ' 没有确认基准' }]
            : []),
        ],
      });
      continue;
    }

    const baselineKwh = baselineKw * (feeder.slotMinutes / 60);
    const measuredReductionKwh = round(Math.max(0, baselineKwh - totals.purchaseKwh));
    const allowedReductionKwh = round(
      Math.min(measuredReductionKwh, Math.max(0, confirmedCommitmentKwh)),
    );

    const orderedEntries = entries.slice().sort((a, b) => {
      const order = compareDispatchPriority(a.dispatch, b.dispatch);
      return order !== 0 ? order : a.dispatch.id.localeCompare(b.dispatch.id);
    });

    let left = allowedReductionKwh;
    const allocations = [];
    for (const entry of orderedEntries) {
      const take = Math.min(entry.slot.committedKwh, Math.max(0, left));
      left -= take;
      allocations.push({
        dispatchId: entry.dispatch.id,
        committedKwh: round(entry.slot.committedKwh),
        allocatedKwh: round(take),
        unverifiedKwh: round(Math.max(0, entry.slot.committedKwh - take)),
        status: take + 1e-9 >= entry.slot.committedKwh ? 'verified' : 'short',
      });
      const record = perDispatch.get(entry.dispatch.id) ?? {
        dispatchId: entry.dispatch.id,
        verifiedKwh: 0,
        shortKwh: 0,
        slots: [],
      };
      record.verifiedKwh += take;
      record.shortKwh += Math.max(0, entry.slot.committedKwh - take);
      record.slots.push({ startMs, key, allocatedKwh: round(take) });
      perDispatch.set(entry.dispatch.id, record);
    }

    results.push({
      startMs,
      key,
      status: 'verified',
      baselineKw,
      baselineKwh: round(baselineKwh),
      purchaseKwh: round(totals.purchaseKwh),
      exportKwh: round(totals.exportKwh),
      measuredReductionKwh,
      reductionKwh: allowedReductionKwh,
      overClaimKwh: round(Math.max(0, measuredReductionKwh - confirmedCommitmentKwh)),
      allocatedKwh: round(allowedReductionKwh - left),
      confirmedCommitmentKwh: round(confirmedCommitmentKwh),
      allocations,
      issues: [],
    });
  }

  return {
    feeder: feeder.id,
    slotMinutes: feeder.slotMinutes,
    slots: results,
    dispatches: [...perDispatch.values()].map((record) => ({
      ...record,
      verifiedKwh: round(record.verifiedKwh),
      shortKwh: round(record.shortKwh),
    })),
  };
}

/**
 * Grid confirmation order: earlier confirmation first, ties by invite id.
 * A dispatch that has a confirmed withdrawal before the slot is still
 * settled for the energy it actually delivered, but the comparison only uses
 * the original answer time, since that is what the grid saw.
 */
export function compareDispatchPriority(a, b) {
  const aOrder = a.gridConfirmedAtMs ?? a.answeredAtMs ?? Number.POSITIVE_INFINITY;
  const bOrder = b.gridConfirmedAtMs ?? b.answeredAtMs ?? Number.POSITIVE_INFINITY;
  return aOrder - bOrder;
}

export { Direction };
