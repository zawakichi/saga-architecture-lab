import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { listen, runOrder } from '../scripts/http.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../scripts/demo.mjs', import.meta.url));
const scenarios = [
  ['success', ['reserve', 'charge', 'ship'], ['completed', 'reserved', 'charged', 'shipped']],
  ['payment-declined', ['reserve', 'charge', 'release'], ['canceled', 'released', 'uncharged', 'unshipped']],
  ['shipping-failed', ['reserve', 'charge', 'ship', 'refund', 'release'], ['canceled', 'released', 'refunded', 'unshipped']],
  ['refund-failed', ['reserve', 'charge', 'ship', 'refund', 'release'], ['manual', 'released', 'charged', 'unshipped']],
];
const owners = { reserve: 'inventory', charge: 'payment', ship: 'shipping', refund: 'payment', release: 'inventory' };

for (const [scenario, operations, expected] of scenarios) {
  test(`別プロセス HTTP ${scenario}`, async () => {
    const { stdout, stderr } = await exec(process.execPath, [cli, scenario], { timeout: 10000 });
    assert.equal(stderr, '');
    const ready = [...stdout.matchAll(/^READY (\w+) pid=(\d+) http:\/\/127\.0\.0\.1:(\d+)$/gm)];
    assert.deepEqual(new Set(ready.map((entry) => entry[1])), new Set(['orchestrator', 'inventory', 'payment', 'shipping']));
    assert.equal(new Set(ready.map((entry) => entry[2])).size, 4);
    assert.equal(new Set(ready.map((entry) => entry[3])).size, 4);
    const actual = [...stdout.matchAll(/^RX (\w+) <- orchestrator POST \/operations order-001 (\w+)$/gm)];
    assert.deepEqual(actual.map((entry) => entry.slice(1)), operations.map((operation) => [owners[operation], operation]));
    const responses = [...stdout.matchAll(/^RX orchestrator <- (\w+) HTTP 200 order-001 (\w+) (accepted|rejected)$/gm)];
    const failures = {
      success: [], 'payment-declined': ['charge'], 'shipping-failed': ['ship'], 'refund-failed': ['ship', 'refund'],
    }[scenario];
    assert.deepEqual(responses.map((entry) => entry.slice(1)), operations.map((operation) => [
      owners[operation], operation, failures.includes(operation) ? 'rejected' : 'accepted',
    ]));
    const result = JSON.parse(stdout.match(/^RESULT (.+)$/m)[1]);
    assert.equal(result.scenario, scenario);
    const { order, inventory, payment, shipping, uncertain } = result.state;
    assert.deepEqual([order, inventory, payment, shipping, uncertain], [...expected, null]);
  });
}

test('返金の応答がタイムアウトしたら要確認で止まり、在庫解放の指示を送らない', async (t) => {
  const seen = [];
  const log = [];
  const server = await listen('/operations', ({ operation }) => {
    seen.push(operation);
    if (operation === 'refund') return new Promise(() => {});
    const outcome = operation === 'ship' ? 'rejected' : 'accepted';
    return { status: 200, body: { outcome } };
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const port = server.address().port;
  const state = await runOrder({
    orderId: 'test-unknown', scenario: 'shipping-failed',
    ports: { inventory: port, payment: port, shipping: port },
    timeout: 250, log: (line) => log.push(line),
  });

  assert.deepEqual(seen, ['reserve', 'charge', 'ship', 'refund']);
  assert.deepEqual(state, {
    order: 'needsReview', inventory: 'reserved', payment: 'charged', shipping: 'unshipped', uncertain: 'refund',
  });
  assert.ok(log.some((line) => line.includes('UNKNOWN orchestrator -> payment test-unknown refund: timeout (250ms)')));
});
