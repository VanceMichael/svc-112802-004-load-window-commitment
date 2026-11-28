import { instant, overlapMs, parseInstant } from './time.mjs';

export const WorkorderKind = Object.freeze({
  PRODUCTION: 'production', // 刚性保产
  DEFERRABLE: 'deferrable', // 可推迟
});

// The production basis is snapshotted when the answer to the grid is about to
// be made.  From then on the dispatch evaluates against the snapshot only, so
// a later work order or plan edit cannot rewrite the basis that was agreed.
export class ProductionBasis {
  #workorders;
  #capturedAtMs;

  constructor({ workorders, capturedAtMs }) {
    this.#workorders = Object.freeze(
      workorders.map((workorder) =>
        Object.freeze({
          ...workorder,
          fromMs: instant(workorder.fromAt),
          untilMs: instant(workorder.until),
        }),
      ),
    );
    this.#capturedAtMs = capturedAtMs;
    Object.freeze(this);
  }

  static capture({ workorders, capturedAtMs }) {
    return new ProductionBasis({ workorders, capturedAtMs });
  }

  get workorders() {
    return this.#workorders;
  }

  get capturedAtMs() {
    return this.#capturedAtMs;
  }

  forFeeder(feederId) {
    return this.#workorders.filter((workorder) => workorder.feeder === feederId);
  }

  /** Rigid production floor at an instant: sum of overlapping mandatoryKw. */
  mandatoryKwAt(feederId, ms) {
    return this.forFeeder(feederId)
      .filter((workorder) => workorder.fromMs <= ms && ms < workorder.untilMs)
      .reduce((sum, workorder) => sum + (workorder.mandatoryKw ?? 0), 0);
  }

  /** Jobs that are running at an instant, used for per-job restoration. */
  jobsAt(feederId, ms) {
    return this.forFeeder(feederId)
      .filter((workorder) => workorder.fromMs <= ms && ms < workorder.untilMs)
      .map((workorder) => workorder.job);
  }

  /**
   * Deferrable buffer belonging to jobs active anywhere inside the window.
   * bufferKwh is the energy a job may shift out of its own shift and must
   * later recover.
   */
  bufferForJobs(jobs) {
    const wanted = new Set(jobs);
    return this.#workorders
      .filter((workorder) => wanted.has(workorder.job))
      .reduce((sum, workorder) => sum + (workorder.bufferKwh ?? 0), 0);
  }

  describe() {
    return this.#workorders.map((workorder) => ({
      id: workorder.id,
      job: workorder.job,
      feeder: workorder.feeder,
      kind: workorder.kind,
      mandatoryKw: workorder.mandatoryKw,
      bufferKwh: workorder.bufferKwh,
      from: workorder.fromAt,
      until: workorder.until,
    }));
  }
}

export function normalizeWorkorder(record, { feederIds = null } = {}) {
  if (!record || typeof record.id !== 'string' || !record.id) {
    throw new TypeError('工单缺少编号');
  }
  if (typeof record.job !== 'string' || !record.job) {
    throw new TypeError('工单缺少设备名');
  }
  if (typeof record.feeder !== 'string' || !record.feeder) {
    throw new TypeError('工单缺少馈线编号');
  }
  if (feederIds && !feederIds.has(record.feeder)) {
    throw new TypeError('工单引用了未知馈线：' + record.feeder);
  }
  const mandatoryKw = record.mandatoryKw ?? 0;
  const bufferKwh = record.bufferKwh ?? 0;
  if (!Number.isFinite(mandatoryKw) || mandatoryKw < 0) {
    throw new TypeError('工单 ' + record.id + ' 的刚性保产功率无效');
  }
  if (!Number.isFinite(bufferKwh) || bufferKwh < 0) {
    throw new TypeError('工单 ' + record.id + ' 的可移电量无效');
  }
  const from = parseInstant(record.fromAt);
  const until = parseInstant(record.until);
  if (until.ms <= from.ms) {
    throw new TypeError('工单 ' + record.id + ' 的时间区间无效');
  }
  return {
    id: record.id,
    job: record.job,
    feeder: record.feeder,
    kind: record.kind ?? WorkorderKind.PRODUCTION,
    mandatoryKw,
    bufferKwh,
    fromAt: record.fromAt,
    until: record.until,
  };
}

export function activeAfter(workorder, ms) {
  return instant(workorder.until) > ms;
}

export { overlapMs };
