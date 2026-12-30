import { once } from 'node:events';
import { createServer, request } from 'node:http';
import Saga from '../assets/saga.js';

export const host = '127.0.0.1';

async function readJson(stream) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > 8192) throw new Error('JSON が大きすぎます');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function listen(path, handle) {
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== path) {
        res.writeHead(404).end();
        return;
      }
      const input = await readJson(req);
      const result = await handle(input);
      res.writeHead(result.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, host);
  await once(server, 'listening');
  return server;
}

export function post(port, path, input, timeout) {
  return new Promise((resolve, reject) => {
    const req = request({
      host, port, path, method: 'POST', agent: false,
      signal: AbortSignal.timeout(timeout),
      headers: { 'Content-Type': 'application/json' },
    }, async (res) => {
      try {
        if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
        resolve(await readJson(res));
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(JSON.stringify(input));
  });
}

export async function runOrder({ orderId, scenario, ports, timeout = 2000, log = console.log }) {
  const flow = Saga.runSaga();
  let frame = flow.next();
  while (!frame.done) {
    const { operation, to } = frame.value;
    const target = `http://${host}:${ports[to]}/operations`;
    log(`TX orchestrator -> ${to} POST ${target} ${orderId} ${operation}`);
    let reply;
    try {
      reply = await post(ports[to], '/operations', { orderId, scenario, operation }, timeout);
      if (reply?.outcome !== 'accepted' && reply?.outcome !== 'rejected') {
        throw new Error('不正な応答');
      }
      log(`RX orchestrator <- ${to} HTTP 200 ${orderId} ${operation} ${reply.outcome}`);
    } catch (error) {
      const reason = error.code === 'ABORT_ERR' ? `timeout (${timeout}ms)` : (error.code ?? error.message);
      log(`UNKNOWN orchestrator -> ${to} ${orderId} ${operation}: ${reason}`);
      reply = { outcome: 'unknown' };
    }
    frame = flow.next(reply);
    log(`SAGA ${frame.value.text} / 注文: ${Saga.stateLabels[frame.value.state.order]}`);
    frame = flow.next();
  }
  return frame.value;
}
