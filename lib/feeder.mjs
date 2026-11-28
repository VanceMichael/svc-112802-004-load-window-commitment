export const DEFAULT_SLOT_MINUTES = 15;
export const DEFAULT_OFFSET_MINUTES = 480;
export const DEFAULT_RECOVERY_MINUTES = 60;

// Feeder fixtures name the power limit and confirmed baseline by the local
// clock key of a 15-minute slot.  The table repeats on every local day, so
// one entry per slot is enough for a single-day exercise.  A missing entry is
// treated as *unknown*, never as carry-forward: an unknown baseline cannot
// support a reduction claim, and an unknown limit cannot support a
// restoration schedule.
function normalizeKeyedMap(source, fieldName) {
  if (source === undefined || source === null) return new Map();
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError(fieldName + ' 必须是按时刻键索引的对象');
  }
  const result = new Map();
  for (const [key, raw] of Object.entries(source)) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      throw new TypeError(fieldName + ' 中 ' + key + ' 的数值必须是非负有限数');
    }
    if (!/^\d{2}:\d{2}$/.test(key)) {
      throw new TypeError(fieldName + ' 的键必须是本地 HH:MM 时刻：' + key);
    }
    result.set(normalizeKey(key), raw);
  }
  return result;
}

function normalizeKey(key) {
  const [h, m] = key.split(':').map(Number);
  if (h > 23 || m > 59) {
    throw new TypeError('时刻键超出范围：' + key);
  }
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

function assertCommon({ id, slotMinutes, offsetMinutes }) {
  if (typeof id !== 'string' || !id) {
    throw new TypeError('馈线编号不能为空');
  }
  if (!Number.isInteger(slotMinutes) || slotMinutes <= 0 || 60 % slotMinutes !== 0) {
    throw new TypeError('计量周期必须是能整除一小时的整数分钟');
  }
  if (!Number.isInteger(offsetMinutes) || Math.abs(offsetMinutes) > 14 * 60) {
    throw new TypeError('馈线本地偏移必须是整数分钟');
  }
}

/**
 * Immutable view of a feeder's limits and baseline as they stood when an
 * answer was prepared.  A dispatch keeps its snapshot forever, so later
 * operator edits or meter corrections cannot rewrite the production basis
 * that was agreed with the grid.
 */
export class FeederSnapshot {
  constructor({ id, slotMinutes, offsetMinutes, limits, baselineKw, meters, recoveryMinutes }) {
    assertCommon({ id, slotMinutes, offsetMinutes });
    this.id = id;
    this.slotMinutes = slotMinutes;
    this.offsetMinutes = offsetMinutes;
    this.limits = new Map(limits);
    this.baselineKw = new Map(baselineKw);
    this.meters = new Set(meters);
    this.recoveryMinutes = recoveryMinutes;
    Object.freeze(this);
  }

  limitFor(key) {
    return this.limits.get(key);
  }

  baselineFor(key) {
    return this.baselineKw.get(key);
  }

  meterIds() {
    return [...this.meters];
  }

  ownsMeter(meterId) {
    return this.meters.has(meterId);
  }

  /** Frozen form for JSON output. */
  describe() {
    return {
      id: this.id,
      slotMinutes: this.slotMinutes,
      offsetMinutes: this.offsetMinutes,
      recoveryMinutes: this.recoveryMinutes,
      limits: Object.fromEntries(this.limits),
      baselineKw: Object.fromEntries(this.baselineKw),
      meters: [...this.meters],
    };
  }
}

export class FeederConfig {
  constructor({
    id,
    slotMinutes = DEFAULT_SLOT_MINUTES,
    offsetMinutes = DEFAULT_OFFSET_MINUTES,
    limits = {},
    baselineKw = {},
    meters = [],
    recoveryMinutes = DEFAULT_RECOVERY_MINUTES,
  } = {}) {
    assertCommon({ id, slotMinutes, offsetMinutes });
    if (!Number.isInteger(recoveryMinutes) || recoveryMinutes < 0) {
      throw new TypeError('生产恢复窗口必须是整数分钟');
    }
    this.id = id;
    this.slotMinutes = slotMinutes;
    this.offsetMinutes = offsetMinutes;
    this.limits = normalizeKeyedMap(limits, 'limits');
    this.baselineKw = normalizeKeyedMap(baselineKw, 'baselineKw');
    this.meters = new Set(Array.isArray(meters) ? meters : []);
    this.recoveryMinutes = recoveryMinutes;
  }

  /** Configured purchase cap for a local HH:MM slot, or undefined. */
  limitFor(key) {
    return this.limits.get(key);
  }

  /** Confirmed baseline power for a local HH:MM slot, or undefined. */
  baselineFor(key) {
    return this.baselineKw.get(key);
  }

  /** Confirmed meters on this feeder, used when aggregating readings. */
  meterIds() {
    if (this.meters.size > 0) return [...this.meters];
    // Without an explicit meter list the convention is <feeder>-M.
    return [this.id + '-M'];
  }

  ownsMeter(meterId) {
    if (typeof meterId !== 'string' || !meterId) return false;
    if (this.meters.size > 0) return this.meters.has(meterId);
    return meterId.startsWith(this.id + '-');
  }

  snapshot() {
    return new FeederSnapshot({
      id: this.id,
      slotMinutes: this.slotMinutes,
      offsetMinutes: this.offsetMinutes,
      limits: this.limits,
      baselineKw: this.baselineKw,
      meters: this.meterIds(),
      recoveryMinutes: this.recoveryMinutes,
    });
  }

  /**
   * The operator may replace a feeder's limit table (for example when a new
   * outage plan is confirmed).  Replacing limits never touches an existing
   * dispatch's frozen basis; it only changes future offers and restoration
   * feasibility checks for new answers.
   */
  configure({ limits, baselineKw, recoveryMinutes, meters, slotMinutes } = {}) {
    if (limits !== undefined) this.limits = normalizeKeyedMap(limits, 'limits');
    if (baselineKw !== undefined) this.baselineKw = normalizeKeyedMap(baselineKw, 'baselineKw');
    if (recoveryMinutes !== undefined) {
      if (!Number.isInteger(recoveryMinutes) || recoveryMinutes < 0) {
        throw new TypeError('生产恢复窗口必须是整数分钟');
      }
      this.recoveryMinutes = recoveryMinutes;
    }
    if (meters !== undefined) this.meters = new Set(meters);
    if (slotMinutes !== undefined) {
      if (!Number.isInteger(slotMinutes) || slotMinutes <= 0 || 60 % slotMinutes !== 0) {
        throw new TypeError('计量周期必须是能整除一小时的整数分钟');
      }
      this.slotMinutes = slotMinutes;
    }
    return this;
  }

  describe() {
    return {
      ...this.snapshot().describe(),
    };
  }
}
