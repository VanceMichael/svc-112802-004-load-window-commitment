// Time helpers for the park demand-response service.
//
// Instants are kept internally as epoch milliseconds.  The original UTC
// offset of a record is preserved separately; feeder slot keys ("17:00")
// are interpreted in the feeder's configured local offset.

const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

export class TimeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeError';
  }
}

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

export function parseOffset(value) {
  if (value === undefined || value === null) {
    throw new TimeError('缺少时间偏移');
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < -14 * 60 || value > 14 * 60) {
      throw new TimeError('时间偏移分钟数超出范围：' + value);
    }
    return value;
  }
  if (value === 'Z') return 0;
  if (typeof value !== 'string' || !/^[+-]\d{2}:\d{2}$/.test(value)) {
    throw new TimeError('时间偏移格式应为 +08:00 或 Z：' + value);
  }
  const sign = value[0] === '+' ? 1 : -1;
  const hours = Number(value.slice(1, 3));
  const minutes = Number(value.slice(4, 6));
  if (hours > 14 || minutes > 59) {
    throw new TimeError('时间偏移超出范围：' + value);
  }
  return sign * (hours * 60 + minutes);
}

export function formatOffset(offsetMinutes) {
  if (offsetMinutes === 0) return 'Z';
  const sign = offsetMinutes < 0 ? '-' : '+';
  const absolute = Math.abs(offsetMinutes);
  return sign + pad(Math.floor(absolute / 60)) + ':' + pad(absolute % 60);
}

/**
 * Parse an ISO timestamp that includes an explicit offset or Z.
 * Returns { ms, offsetMinutes, text }.
 */
export function parseInstant(value) {
  if (typeof value !== 'string') {
    throw new TimeError('时间必须为含偏移的 ISO 字符串');
  }
  const match = ISO_PATTERN.exec(value);
  if (!match) {
    throw new TimeError('时间必须为含偏移的 ISO 字符串：' + value);
  }
  const [, y, mo, d, h, mi, s = '0', fraction = '', offsetText] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new TimeError('时间字段超出范围：' + value);
  }
  const millisecond = Number(fraction.padEnd(3, '0').slice(0, 3));
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  const probe = new Date(localAsUtc);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute
  ) {
    throw new TimeError('时间字段超出范围：' + value);
  }
  const offsetMinutes = parseOffset(offsetText);
  return { ms: localAsUtc - offsetMinutes * 60_000, offsetMinutes, text: value };
}

export function instant(value) {
  return typeof value === 'number' ? value : parseInstant(value).ms;
}

export function formatInstant(ms, offsetMinutes) {
  if (!Number.isFinite(ms)) {
    throw new TimeError('无法格式化非有限时间');
  }
  const d = new Date(ms + offsetMinutes * 60_000);
  const base =
    pad(d.getUTCFullYear(), 4) +
    '-' +
    pad(d.getUTCMonth() + 1) +
    '-' +
    pad(d.getUTCDate()) +
    'T' +
    pad(d.getUTCHours()) +
    ':' +
    pad(d.getUTCMinutes());
  const seconds = d.getUTCSeconds();
  const millis = d.getUTCMilliseconds();
  const suffix =
    seconds === 0 && millis === 0
      ? ''
      : ':' + pad(seconds) + (millis === 0 ? '' : '.' + pad(millis, 3));
  return base + suffix + formatOffset(offsetMinutes);
}

/** Local wall-clock HH:MM for a feeder. */
export function slotKey(ms, offsetMinutes) {
  const d = new Date(ms + offsetMinutes * 60_000);
  return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
}

/** Local calendar date, e.g. 2026-12-04. */
export function localDate(ms, offsetMinutes) {
  const d = new Date(ms + offsetMinutes * 60_000);
  return pad(d.getUTCFullYear(), 4) + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}

/**
 * Floor an instant to the start of its feeder slot.  Slots are aligned to
 * local midnight, so slot boundaries repeat at the same wall-clock times
 * on every local day.
 */
export function floorSlot(ms, slotMinutes, offsetMinutes) {
  const d = new Date(ms + offsetMinutes * 60_000);
  const minuteOfDay = d.getUTCHours() * 60 + d.getUTCMinutes();
  const floored = minuteOfDay - (minuteOfDay % slotMinutes);
  const localMidnightAsUtc = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
  );
  return localMidnightAsUtc + floored * 60_000 - offsetMinutes * 60_000;
}

export function isSlotAligned(ms, slotMinutes, offsetMinutes) {
  return floorSlot(ms, slotMinutes, offsetMinutes) === ms;
}

/** First slot boundary at or after an instant. */
export function ceilSlot(ms, slotMinutes, offsetMinutes) {
  const floor = floorSlot(ms, slotMinutes, offsetMinutes);
  return floor === ms ? ms : floor + slotMinutes * 60_000;
}

export function addMinutes(ms, minutes) {
  return ms + minutes * 60_000;
}

/** Enumerate slots covering [startMs, endMs); both ends must be aligned. */
export function enumerateSlots(startMs, endMs, slotMinutes, offsetMinutes) {
  if (!isSlotAligned(startMs, slotMinutes, offsetMinutes)) {
    throw new TimeError('区间起点未对齐到 ' + slotMinutes + ' 分钟计量周期');
  }
  if (!isSlotAligned(endMs, slotMinutes, offsetMinutes)) {
    throw new TimeError('区间终点未对齐到 ' + slotMinutes + ' 分钟计量周期');
  }
  if (endMs < startMs) {
    throw new TimeError('区间终点早于起点');
  }
  const step = slotMinutes * 60_000;
  const slots = [];
  for (let cursor = startMs; cursor < endMs; cursor += step) {
    slots.push({ startMs: cursor, endMs: cursor + step });
  }
  return slots;
}

export function overlapMs(aStart, aEnd, bStart, bEnd) {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

export function maxInstant(...values) {
  return Math.max(...values.filter((value) => Number.isFinite(value)));
}

export function minInstant(...values) {
  return Math.min(...values.filter((value) => Number.isFinite(value)));
}

export function compareInstants(a, b) {
  return a - b;
}
