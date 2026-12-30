import assert from 'node:assert/strict';
import { test } from 'node:test';
import Saga from '../assets/saga.js';

const cases = {
  success: {
    exchanges: ['reserve:accepted', 'charge:accepted', 'ship:accepted'],
    state: { order: 'completed', inventory: 'reserved', payment: 'charged', shipping: 'shipped', uncertain: null },
  },
  'payment-declined': {
    exchanges: ['reserve:accepted', 'charge:rejected', 'release:accepted'],
    state: { order: 'canceled', inventory: 'released', payment: 'uncharged', shipping: 'unshipped', uncertain: null },
  },
  'shipping-failed': {
    exchanges: ['reserve:accepted', 'charge:accepted', 'ship:rejected', 'refund:accepted', 'release:accepted'],
    state: { order: 'canceled', inventory: 'released', payment: 'refunded', shipping: 'unshipped', uncertain: null },
  },
  'refund-failed': {
    exchanges: ['reserve:accepted', 'charge:accepted', 'ship:rejected', 'refund:rejected', 'release:accepted'],
    state: { order: 'manual', inventory: 'released', payment: 'charged', shipping: 'unshipped', uncertain: null },
  },
};

const owners = { reserve: 'inventory', charge: 'payment', ship: 'shipping', refund: 'payment', release: 'inventory' };

for (const [name, { exchanges, state }] of Object.entries(cases)) {
  test(`共有モデル ${name}`, () => {
    const services = Object.fromEntries(['inventory', 'payment', 'shipping'].map((actor) => [actor, Saga.createService(actor)]));
    const flow = Saga.runSaga();
    let frame = flow.next();
    for (const [index, exchange] of exchanges.entries()) {
      const [operation, outcome] = exchange.split(':');
      const actor = owners[operation];
      const { kind, from, to, compensation } = frame.value;
      assert.deepEqual([frame.value.operation, kind, from, to], [operation, 'request', 'orchestrator', actor]);
      assert.equal(compensation, ['refund', 'release'].includes(operation));

      const reply = flow.next(services[actor]('order-001', name, operation)).value;
      assert.deepEqual([reply.operation, reply.kind, reply.from, reply.to], [operation, outcome, actor, 'orchestrator']);
      assert.equal(reply.compensation, compensation);
      assert.equal(reply.terminal, index === exchanges.length - 1);
      frame = flow.next();
    }
    assert.deepEqual(frame, { done: true, value: state });
  });
}

test('確保と課金が確定したあとも、以前の表示用スナップショットを保持する', () => {
  const flow = Saga.runSaga();
  const reserve = flow.next().value;
  const reserved = flow.next({ outcome: 'accepted' }).value;
  flow.next();
  const charged = flow.next({ outcome: 'accepted' }).value;
  assert.equal(reserve.state.inventory, 'unreserved');
  assert.equal(reserved.state.inventory, 'reserved');
  assert.equal(reserved.state.payment, 'uncharged');
  assert.equal(charged.state.payment, 'charged');
});

test('サービスは別の注文の状態を共有しない', () => {
  const inventory = Saga.createService('inventory');
  assert.equal(inventory('order-one', 'success', 'reserve').outcome, 'accepted');
  assert.equal(inventory('order-two', 'success', 'release').outcome, 'rejected');
});
