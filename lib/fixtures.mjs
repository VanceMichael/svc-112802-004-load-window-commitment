import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlEvent } from './control.mjs';
import { FeederConfig } from './feeder.mjs';
import { MeterBook } from './meter.mjs';
import { normalizeWorkorder } from './shift.mjs';
import { ParkService } from './service.mjs';

const KINDS = ['feeder', 'request', 'shift', 'control', 'meter'];

function asDirectory(dir) {
  return dir instanceof URL ? fileURLToPath(dir) : dir;
}

async function readJson(dir, kind) {
  const bytes = await readFile(join(dir, kind + '.json'), 'utf8');
  const records = JSON.parse(bytes);
  if (!Array.isArray(records)) throw new Error('资料文件须为记录数组：' + kind);
  return records;
}

/**
 * Load the synthetic source records into one service.
 *
 * Invitations are registered but not answered: answering is the operator's
 * decision, and it is what snapshots the production basis.
 */
export async function loadFixtures(dir, { now } = {}) {
  const directory = asDirectory(dir);
  const present = new Set(await readdir(directory));
  const data = {};
  for (const kind of KINDS) {
    data[kind] = present.has(kind + '.json') ? await readJson(directory, kind) : [];
  }

  const feeders = data.feeder.map(
    (record) =>
      new FeederConfig({
        id: record.id,
        slotMinutes: record.slotMinutes,
        offsetMinutes: record.offsetMinutes,
        limits: record.limits,
        baselineKw: record.baselineKw,
        meters: record.meters,
      }),
  );
  const feederIds = new Set(feeders.map((feeder) => feeder.id));
  const workorders = data.shift.map((record) => normalizeWorkorder(record, { feederIds }));
  const controls = data.control.map((record) => new ControlEvent(record));
  const meter = new MeterBook();
  for (const record of data.meter) {
    meter.add(record);
  }

  const service = new ParkService({ feeders, workorders, controls, meter, now });
  for (const request of data.request) {
    await service.registerInvitation(request);
  }
  return service;
}

/** Build a service directly from plain records (used by tests and the API). */
export function buildService({ feeders = [], workorders = [], controls = [], meter = [], now } = {}) {
  const feederConfigs = feeders.map(
    (record) =>
      new FeederConfig({
        id: record.id,
        slotMinutes: record.slotMinutes,
        offsetMinutes: record.offsetMinutes,
        limits: record.limits,
        baselineKw: record.baselineKw,
        meters: record.meters,
      }),
  );
  const feederIds = new Set(feederConfigs.map((feeder) => feeder.id));
  const book = new MeterBook();
  for (const record of meter) {
    book.add(record);
  }
  return new ParkService({
    feeders: feederConfigs,
    workorders: workorders.map((record) => normalizeWorkorder(record, { feederIds })),
    controls,
    meter: book,
    now,
  });
}
