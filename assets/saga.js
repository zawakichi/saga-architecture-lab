/* The same classic script runs in file:// pages and as CommonJS in Node.js. */
(function expose(create) {
  if (typeof module === 'object' && module.exports) module.exports = create();
  else globalThis.SagaLab = create();
})(function createSagaLab() {
  'use strict';

  const actors = {
    orchestrator: '注文',
    inventory: '在庫',
    payment: '決済',
    shipping: '発送',
  };

  const scenarios = {
    success: {
      label: '注文成立',
      description: '在庫を確保して課金し、発送まで完了します。',
    },
    'payment-declined': {
      label: '決済拒否',
      description: '課金が拒否されます。注文は、先に確保した在庫を解放して取り消します。',
      reject: ['charge'],
    },
    'shipping-failed': {
      label: '発送失敗',
      description: '発送は確定前に失敗します。注文は、返金してから在庫を解放し、取り消します。',
      reject: ['ship'],
    },
    'refund-failed': {
      label: '返金失敗',
      description: '発送に続いて返金も失敗します。在庫は解放され、残った課金は手動対応が必要です。',
      reject: ['ship', 'refund'],
    },
  };

  const operations = {
    reserve: {
      actor: 'inventory', label: '在庫を確保', before: 'unreserved', after: 'reserved',
      accepted: '在庫を確保しました', rejected: '在庫を確保できませんでした',
    },
    charge: {
      actor: 'payment', label: '課金する', before: 'uncharged', after: 'charged',
      accepted: '課金が成立しました', rejected: '課金が拒否されました',
    },
    ship: {
      actor: 'shipping', label: '発送する', before: 'unshipped', after: 'shipped',
      accepted: '発送が成立しました', rejected: '発送は確定前に失敗しました',
    },
    refund: {
      actor: 'payment', label: '返金する', before: 'charged', after: 'refunded', compensation: true,
      accepted: '返金が成立しました', rejected: '返金が拒否されました。課金が残ります',
    },
    release: {
      actor: 'inventory', label: '在庫を解放', before: 'reserved', after: 'released', compensation: true,
      accepted: '在庫を解放しました', rejected: '在庫を解放できませんでした',
    },
  };

  const stateLabels = {
    ready: '開始前', running: '進行中', compensating: '補償中',
    completed: '注文成立', canceled: '注文取消', manual: '要手動対応', needsReview: '要確認',
    unreserved: '未確保', reserved: '確保済み', released: '解放済み',
    uncharged: '未課金', charged: '課金済み', refunded: '返金済み',
    unshipped: '未発送', shipped: '発送済み',
  };

  const eventLabels = {
    request: '指示', accepted: '成功', rejected: '失敗', unknown: '結果不明',
  };

  function hasScenario(scenario) {
    return Object.hasOwn(scenarios, scenario);
  }

  function initialState() {
    return {
      order: 'ready', inventory: 'unreserved', payment: 'uncharged', shipping: 'unshipped', uncertain: null,
    };
  }

  function createService(actor) {
    const orders = new Map();
    return (orderId, scenario, operation) => {
      const definition = Object.hasOwn(operations, operation) && operations[operation];
      if (!definition || definition.actor !== actor || !hasScenario(scenario)) {
        throw new Error('未対応のシナリオまたは操作');
      }
      const current = orders.get(orderId) ?? initialState()[actor];
      if (current !== definition.before || scenarios[scenario].reject?.includes(operation)) {
        return { outcome: 'rejected' };
      }
      orders.set(orderId, definition.after);
      return { outcome: 'accepted' };
    };
  }

  function* runSaga() {
    const state = { ...initialState(), order: 'running' };
    let operation = 'reserve';
    let refundFailed = false;

    while (operation) {
      const definition = operations[operation];
      const message = {
        operation, compensation: Boolean(definition.compensation),
      };
      const result = yield {
        ...message, kind: 'request', from: 'orchestrator', to: definition.actor,
        text: definition.label, state: { ...state }, terminal: false,
      };
      const outcome = result?.outcome;
      if (outcome !== 'accepted' && outcome !== 'rejected') {
        state.order = 'needsReview';
        state.uncertain = operation;
        yield {
          ...message, kind: 'unknown', from: 'orchestrator', to: definition.actor,
          text: '応答を確認できないため、ここで停止します',
          state: { ...state }, terminal: true,
        };
        return state;
      }

      const accepted = outcome === 'accepted';
      if (accepted) state[definition.actor] = definition.after;

      let next;
      switch (operation) {
        case 'reserve':
          if (accepted) next = 'charge';
          else state.order = 'canceled';
          break;
        case 'charge':
          next = accepted ? 'ship' : 'release';
          break;
        case 'ship':
          if (accepted) state.order = 'completed';
          else next = 'refund';
          break;
        case 'refund':
          refundFailed = !accepted;
          next = 'release';
          break;
        case 'release':
          state.order = accepted && !refundFailed ? 'canceled' : 'manual';
          break;
      }
      if (next && operations[next].compensation) state.order = 'compensating';

      yield {
        ...message, kind: outcome, from: definition.actor, to: 'orchestrator',
        text: definition[outcome], state: { ...state }, terminal: !next,
      };
      operation = next;
    }

    return state;
  }

  return { actors, scenarios, operations, stateLabels, eventLabels, hasScenario, initialState, createService, runSaga };
});
