import Saga from '../assets/saga.js';
import { host, listen, runOrder } from './http.mjs';

async function main() {
  const [actor, configuration] = process.argv.slice(2);
  let server;
  if (actor === 'orchestrator') {
    const ports = JSON.parse(configuration);
    let started = false;
    server = await listen('/orders', async (input) => {
      const { orderId, scenario } = input ?? {};
      if (started) return { status: 409, body: {} };
      if (typeof orderId !== 'string' || !Saga.hasScenario(scenario)) return { status: 400, body: {} };
      started = true;
      console.log(`RX orchestrator <- demo POST /orders ${orderId} ${scenario}`);
      const state = await runOrder({ orderId, scenario, ports });
      console.log(`TX orchestrator -> demo HTTP 200 ${orderId} ${state.order}`);
      return { status: 200, body: { orderId, scenario, state } };
    });
  } else {
    const execute = Saga.createService(actor);
    server = await listen('/operations', (input) => {
      const { orderId, scenario, operation } = input ?? {};
      if (typeof orderId !== 'string') return { status: 400, body: {} };
      console.log(`RX ${actor} <- orchestrator POST /operations ${orderId} ${operation}`);
      const result = execute(orderId, scenario, operation);
      console.log(`TX ${actor} -> orchestrator HTTP 200 ${orderId} ${operation} ${result.outcome}`);
      return { status: 200, body: result };
    });
  }
  const { port } = server.address();
  console.log(`READY ${actor} pid=${process.pid} http://${host}:${port}`);
  process.send({ port });
  process.once('disconnect', () => server.close());
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  if (process.connected) process.disconnect();
}
