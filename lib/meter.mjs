import { conflict, validation } from './errors.mjs';
import { floorSlot, instant, slotKey } from './time.mjs';

export const Direction = Object.freeze({
  PURCHASE: '购电',
  EXPORT: '回送',
});

function meterKey(meter, bucketMs, direction) {
  return meter + '|' + bucketMs + '|' + direction;
}

/**
 * Confirmed meter readings, keyed by meter + bucket + direction.
 *
 * Revisions are kept rather than overwritten so a correction after settlement
 * can be audited.  Settlement always reads the highest revision, and a
 * correction can never re-open an already paid bucket: the difference is
 * reported as an adjustment, not as a fresh claim.
 */
export class MeterBook {
  #readings = new Map(); // key -> Map(revision -> { kwh, record })

  add(record) {
    if (!record || typeof record !== 'object') {
      throw validation('电表记录必须是对象');
    }
    const { meter, direction = Direction.PURCHASE } = record;
    if (typeof meter !== 'string' || !meter) {
      throw validation('电表记录缺少电表编号');
    }
    if (direction !== Direction.PURCHASE && direction !== Direction.EXPORT) {
      throw validation('电表方向只能是购电或回送：' + direction);
    }
    const bucketMs = instant(record.bucket);
    const revision = record.revision ?? 1;
    if (!Number.isInteger(revision) || revision <= 0) {
      throw validation('电表修订号必须是正整数');
    }
    const { kwh } = record;
    if (typeof kwh !== 'number' || !Number.isFinite(kwh) || kwh < 0) {
      throw validation('电表电量必须是非负有限数');
    }
    const key = meterKey(meter, bucketMs, direction);
    let revisions = this.#readings.get(key);
    if (!revisions) {
      revisions = new Map();
      this.#readings.set(key, revisions);
    }
    const existing = revisions.get(revision);
    if (existing && existing.kwh !== kwh) {
      throw conflict('同一电表、区间、修订号出现不同电量', {
        meter,
        bucket: record.bucket,
        direction,
        revision,
        previous: existing.kwh,
        received: kwh,
      });
    }
    revisions.set(revision, { kwh, record });
    return { meter, bucketMs, direction, revision, kwh };
  }

  /** Latest confirmed reading for one meter/bucket/direction, or null. */
  latest(meter, bucketMs, direction = Direction.PURCHASE) {
    const revisions = this.#readings.get(meterKey(meter, bucketMs, direction));
    if (!revisions || revisions.size === 0) return null;
    const revision = Math.max(...revisions.keys());
    const { kwh } = revisions.get(revision);
    return { meter, bucketMs, direction, revision, kwh };
  }

  /** All revisions for a meter/bucket/direction, oldest first. */
  history(meter, bucketMs, direction = Direction.PURCHASE) {
    const revisions = this.#readings.get(meterKey(meter, bucketMs, direction));
    if (!revisions) return [];
    return [...revisions.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([revision, { kwh }]) => ({ revision, kwh }));
  }

  /**
   * Meter totals for one feeder slot.
   *
   * Only the feeder's own confirmed meters are read.  A slot counts as having
   * a continuous valid reading only when *every* configured meter reported a
   * purchase figure for it; a partially covered slot is left for evidence
   * rather than estimated.  Purchase and export are aggregated separately:
   * export is never netted against purchase, because a reduction claim is
   * `baseline - purchase`, and returned energy is a distinct fact reported on
   * its own line.
   */
  totals(feeder, bucketMs) {
    const key = slotKey(bucketMs, feeder.offsetMinutes);
    let purchaseKwh = 0;
    let exportKwh = 0;
    let purchaseReadings = 0;
    let exportReadings = 0;
    const meters = [];
    const meterIds = feeder.meterIds();
    for (const meter of meterIds) {
      const purchase = this.latest(meter, bucketMs, Direction.PURCHASE);
      const exported = this.latest(meter, bucketMs, Direction.EXPORT);
      if (purchase) {
        purchaseKwh += purchase.kwh;
        purchaseReadings += 1;
      }
      if (exported) {
        exportKwh += exported.kwh;
        exportReadings += 1;
      }
      meters.push({
        meter,
        purchaseKwh: purchase ? purchase.kwh : null,
        purchaseRevision: purchase ? purchase.revision : null,
        exportKwh: exported ? exported.kwh : null,
        exportRevision: exported ? exported.revision : null,
      });
    }
    const issues = [];
    for (const entry of meters) {
      if (entry.purchaseKwh === null) {
        issues.push({
          code: 'METER_MISSING',
          meter: entry.meter,
          message: key + ' 缺少 ' + entry.meter + ' 的有效购电读数',
        });
      }
    }
    return {
      bucketMs,
      key,
      purchaseKwh,
      exportKwh,
      purchaseReadings,
      exportReadings,
      valid: meterIds.length > 0 && purchaseReadings === meterIds.length,
      meters,
      issues,
    };
  }

  /** Slot-aligned bucket containing an instant. */
  bucketOf(feeder, ms) {
    return floorSlot(ms, feeder.slotMinutes, feeder.offsetMinutes);
  }
}
