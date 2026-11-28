import { formatInstant, parseInstant } from './time.mjs';
import { validation } from './errors.mjs';

export const ControlKind = Object.freeze({
  STOP_CONFIRMED: '停机确认',
  RESUME_CONFIRMED: '解除确认',
  RESUME_REJECTED: '恢复拒绝',
});

/**
 * A report from the shift duty system.
 *
 * A report is evidence about a physical device, never a claim that a
 * dispatched reduction was delivered.  The only trustworthy timestamp is
 * `acceptedAt` — the moment the duty system accepted the report.  A report
 * that arrives late therefore cannot back-date an executed interval.
 */
export class ControlEvent {
  constructor(record) {
    if (!record || typeof record.id !== 'string' || !record.id) {
      throw validation('设备回执缺少编号');
    }
    if (typeof record.target !== 'string' || !record.target) {
      throw validation('设备回执缺少受控设备');
    }
    if (typeof record.dispatch !== 'string' || !record.dispatch) {
      throw validation('设备回执缺少邀约编号');
    }
    const kind = record.kind;
    if (!Object.values(ControlKind).includes(kind)) {
      throw validation('设备回执类型无效：' + kind);
    }
    const accepted = parseInstant(record.acceptedAt);
    this.id = record.id;
    this.target = record.target;
    this.dispatch = record.dispatch;
    this.kind = kind;
    this.acceptedAtMs = accepted.ms;
    this.acceptedAt = record.acceptedAt;
    Object.freeze(this);
  }

  toJSON() {
    return {
      id: this.id,
      target: this.target,
      dispatch: this.dispatch,
      kind: this.kind,
      acceptedAt: this.acceptedAt,
    };
  }
}

/**
 * Device stop intervals for one target, built only from reports.
 *
 * Rules:
 *  - An interval starts at the first `停机确认` acceptance time.  Nothing
 *    before that receipt can be counted as an executed reduction.
 *  - A `解除确认` closes the currently open interval at its acceptance time.
 *  - A `恢复拒绝` does *not* close the interval: the device did not come
 *    back.  It is reported separately so the planner can reserve the
 *    remaining recovery window for the energy the job still owes.
 *  - Reports are sorted by acceptance time (ties by report id), so a late
 *    report can never move an interval earlier than the receipt shows.
 */
export function targetIntervals(events, target, { nowMs } = {}) {
  const relevant = events
    .filter((event) => event.target === target)
    .sort((a, b) => a.acceptedAtMs - b.acceptedAtMs || a.id.localeCompare(b.id));
  const intervals = [];
  const rejections = [];
  const anomalies = [];
  let open = null;
  for (const event of relevant) {
    if (event.kind === ControlKind.STOP_CONFIRMED) {
      if (open) {
        anomalies.push({
          code: 'STOP_WHILE_STOPPED',
          reportId: event.id,
          atMs: event.acceptedAtMs,
          message: '设备仍处于停机状态时再次收到停机确认',
        });
      } else {
        open = event;
      }
      continue;
    }
    if (event.kind === ControlKind.RESUME_CONFIRMED) {
      if (!open) {
        anomalies.push({
          code: 'RESUME_WHILE_RUNNING',
          reportId: event.id,
          atMs: event.acceptedAtMs,
          message: '设备未在停机状态下收到解除确认',
        });
        continue;
      }
      intervals.push({
        target,
        startMs: open.acceptedAtMs,
        endMs: event.acceptedAtMs,
        startReportId: open.id,
        endReportId: event.id,
        resumeRejected: false,
      });
      open = null;
      continue;
    }
    // RESUME_REJECTED
    rejections.push({
      target,
      atMs: event.acceptedAtMs,
      reportId: event.id,
      intervalStartMs: open?.acceptedAtMs ?? null,
      message: '设备未按计划恢复，停机状态继续',
    });
  }
  if (open) {
    intervals.push({
      target,
      startMs: open.acceptedAtMs,
      endMs: nowMs ?? null,
      startReportId: open.id,
      endReportId: null,
      resumeRejected: false,
      ongoing: true,
    });
  }
  return { intervals, rejections, anomalies };
}

/** Union of intervals, used to avoid counting overlapping evidence twice. */
export function unionIntervals(intervals) {
  const sorted = intervals
    .filter((interval) => interval.endMs !== null && interval.endMs > interval.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  const merged = [];
  for (const interval of sorted) {
    const last = merged.at(-1);
    if (last && interval.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, interval.endMs);
      last.evidence.push(interval);
    } else {
      merged.push({ ...interval, evidence: [interval] });
    }
  }
  return merged;
}

export function formatControlTime(event, offsetMinutes) {
  return formatInstant(event.acceptedAtMs, offsetMinutes);
}
