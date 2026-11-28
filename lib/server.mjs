#!/usr/bin/env node
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { loadFixtures } from './fixtures.mjs';

const fixturesDir = fileURLToPath(new URL('../fixtures/', import.meta.url));

function send(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) {
      const error = new Error('请求体过大');
      error.httpStatus = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    const error = new Error('请求体不是合法 JSON');
    error.httpStatus = 400;
    throw error;
  }
}

const routes = [
  { method: 'GET', pattern: /^\/health$/, handler: () => ({ ok: true }) },
  { method: 'POST', pattern: /^\/feeders$/, handler: (svc, body) => svc.configureFeeder(body) },
  {
    method: 'GET',
    pattern: /^\/feeders\/([^/]+)\/plan$/,
    handler: (svc, _body, [id], url) =>
      svc.feederPlan(id, url.searchParams.get('start'), url.searchParams.get('end')),
  },
  {
    method: 'POST',
    pattern: /^\/feeders\/([^/]+)\/settle$/,
    handler: (svc, body, [id]) => svc.settleFeeder(id, body),
  },
  {
    method: 'GET',
    pattern: /^\/feeders\/([^/]+)\/settlement$/,
    handler: (svc, _body, [id]) => svc.settlement(id),
  },
  {
    method: 'GET',
    pattern: /^\/feeders\/([^/]+)\/grid$/,
    handler: (svc, _body, [id]) => svc.gridView(id),
  },
  { method: 'POST', pattern: /^\/workorders$/, handler: (svc, body) => svc.addWorkorder(body) },
  {
    method: 'PUT',
    pattern: /^\/workorders$/,
    handler: (svc, body) => svc.replaceWorkorders(body.workorders ?? []),
  },
  { method: 'GET', pattern: /^\/workorders$/, handler: (svc) => svc.workorders() },
  {
    method: 'POST',
    pattern: /^\/invitations$/,
    handler: (svc, body) => svc.registerInvitation(body),
  },
  {
    method: 'GET',
    pattern: /^\/invitations$/,
    handler: (svc, _body, _params, url) => svc.listDispatches(url.searchParams.get('feeder')),
  },
  {
    method: 'POST',
    pattern: /^\/invitations\/([^/]+)\/answer$/,
    handler: (svc, body, [id]) => svc.answerInvitation(id, body),
  },
  {
    method: 'GET',
    pattern: /^\/invitations\/([^/]+)$/,
    handler: (svc, _body, [id]) => svc.status(id),
  },
  {
    method: 'POST',
    pattern: /^\/invitations\/([^/]+)\/withdrawals$/,
    handler: (svc, body, [id]) => svc.requestWithdrawal({ ...body, dispatchId: id }),
  },
  {
    method: 'POST',
    pattern: /^\/invitations\/([^/]+)\/withdrawals\/([^/]+)\/confirm$/,
    handler: (svc, body, [id, withdrawalId]) =>
      svc.confirmWithdrawal({ ...body, dispatchId: id, withdrawalId }),
  },
  { method: 'POST', pattern: /^\/controls$/, handler: (svc, body) => svc.reportControl(body) },
  { method: 'POST', pattern: /^\/meters$/, handler: (svc, body) => svc.reportMeter(body) },
  {
    method: 'GET',
    pattern: /^\/handover$/,
    handler: (svc, _body, _params, url) => svc.shiftHandover(url.searchParams.get('feeder')),
  },
];

function statusFor(error) {
  if (Number.isInteger(error.httpStatus)) return error.httpStatus;
  if (error.name === 'TimeError' || error.name === 'TypeError') return 400;
  return 500;
}

export function createParkServer({ service } = {}) {
  let active = service ?? null;
  const getService = async () => {
    if (!active) {
      active = await loadFixtures(fixturesDir);
    }
    return active;
  };

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      for (const route of routes) {
        if (route.method !== req.method) continue;
        const match = route.pattern.exec(url.pathname);
        if (!match) continue;
        const body = req.method === 'GET' ? {} : await readBody(req);
        const result = await route.handler(await getService(), body, match.slice(1), url);
        send(res, 200, result);
        return;
      }
      send(res, 404, { error: 'NOT_FOUND', message: '没有此接口：' + url.pathname });
    } catch (error) {
      send(res, statusFor(error), {
        error: error.code ?? 'INTERNAL',
        message: error.message,
        details: error.details ?? {},
      });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3000);
  const server = createParkServer();
  server.listen(port, () => {
    console.log('园区需求响应服务已启动：http://localhost:' + port);
    console.log('示例资料目录：' + fixturesDir);
  });
}
