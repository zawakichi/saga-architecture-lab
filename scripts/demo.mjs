import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Saga from '../assets/saga.js';
import { host, post } from './http.mjs';

const [scenario, ...extra] = process.argv.slice(2);
if (!Saga.hasScenario(scenario) || extra.length) {
  console.error(`使い方: node scripts/demo.mjs <${Object.keys(Saga.scenarios).join('|')}>`);
  process.exit(1);
}

const children = [];
const serviceFile = fileURLToPath(new URL('./service.mjs', import.meta.url));

function start(actor, ...args) {
  const child = fork(serviceFile, [actor, ...args], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const exited = new Promise((resolve) => {
    child.once('exit', resolve);
    child.once('error', () => resolve(null));
  });
  children.push({ child, exited });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${actor} の起動を確認できませんでした`)), 5000);
    child.once('message', ({ port }) => {
      clearTimeout(timer);
      resolve(port);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    exited.then((code) => {
      clearTimeout(timer);
      reject(new Error(`${actor} が終了しました (code=${code})`));
    });
  });
}

let stopping;
function stopAll() {
  stopping ??= Promise.all(children.map(async ({ child, exited }) => {
    if (child.connected) child.disconnect();
    const deadline = setTimeout(() => child.kill('SIGKILL'), 1000);
    await exited;
    clearTimeout(deadline);
  }));
  return stopping;
}

let interrupted = false;
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    interrupted = true;
    process.exitCode = code;
    void stopAll();
  });
}

try {
  const services = ['inventory', 'payment', 'shipping'];
  const ports = Object.fromEntries(await Promise.all(services.map(async (actor) => [actor, await start(actor)])));
  if (!interrupted) {
    const port = await start('orchestrator', JSON.stringify(ports));
    if (!interrupted) {
      const orderId = 'order-001';
      console.log(`TX demo -> orchestrator POST http://${host}:${port}/orders ${orderId} ${scenario}`);
      const result = await post(port, '/orders', { orderId, scenario }, 12000);
      console.log(`RX demo <- orchestrator HTTP 200 ${orderId}`);
      console.log('RESULT', JSON.stringify(result));
    }
  }
} catch (error) {
  if (!interrupted) {
    console.error(`デモを実行できませんでした: ${error.message}`);
    process.exitCode = 1;
  }
} finally {
  await stopAll();
}
