import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import Saga from '../assets/saga.js';
import Infrastructure from '../assets/infrastructure.js';

const { connections, systems, trace } = Infrastructure;
const edges = new Map(connections.map((edge) => [edge.id, edge]));
const scenarios = Object.keys(Saga.scenarios);

test('ブラウザーの classic script と CommonJS で同じ図とトレースを取得できる', () => {
  const browser = createContext();
  for (const file of ['saga.js', 'infrastructure.js']) {
    runInContext(readFileSync(new URL(`../assets/${file}`, import.meta.url), 'utf8'), browser);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(browser.SagaInfrastructure.systems)), systems);
  assert.deepEqual(JSON.parse(JSON.stringify(browser.SagaInfrastructure.connections)), connections);
  assert.deepEqual(JSON.parse(JSON.stringify(browser.SagaInfrastructure.trace('refund-failed', { delayed: true }))),
    trace('refund-failed', { delayed: true }));
});

test('接続は図のノードを参照し、技術とプロトコルを表示できる', () => {
  const ids = new Set(systems.map(({ id }) => id));
  assert.equal(ids.size, systems.length);
  assert.equal(edges.size, connections.length);
  for (const id of ['client', 'orchestrator', 'inventory', 'payment', 'shipping', 'postgres', 'exporter', 'catalog', 'object-store', 'duckdb']) {
    assert.ok(ids.has(id), id);
  }
  for (const { id, label, technology, group, description, details } of systems) {
    assert.ok(label && technology && description && details.length > 0, id);
    assert.ok(['interface', 'transaction', 'analytics'].includes(group), id);
  }
  for (const { id, from, to, label, protocol, group } of connections) {
    assert.ok(ids.has(from) && ids.has(to), id);
    assert.ok(label && protocol, id);
    assert.ok(['transaction', 'export', 'query'].includes(group), id);
  }
});

for (const scenario of scenarios) {
  test(`${scenario} の Saga 指示と応答を使い、業務データと注文の確定を分ける`, () => {
    const steps = trace(scenario);
    const business = steps.filter((step) => edges.get(step.connection).group === 'transaction');
    const flow = Saga.runSaga();
    let frame = flow.next();
    let confirmedOrder = frame.value.state.order;
    let expectedAudit = 'none';
    let index = 0;

    function check(kind, from, to, title) {
      const step = business[index++];
      const edge = edges.get(step.connection);
      const direction = step.reverse ? [edge.to, edge.from] : [edge.from, edge.to];
      assert.deepEqual([step.kind, ...direction, step.order, step.audit],
        [kind, from, to, confirmedOrder, expectedAudit]);
      if (title) assert.equal(step.title, title);
      return step;
    }

    check('request', 'client', 'orchestrator');
    const services = Object.fromEntries(['inventory', 'payment', 'shipping']
      .map((actor) => [actor, Saga.createService(actor)]));
    while (!frame.done) {
      const request = frame.value;
      const sent = check('request', request.from, request.to, request.text);
      assert.ok(sent.detail.includes(request.compensation ? '補償' : '進行'));

      const reply = flow.next(services[request.to]('test-order', scenario, request.operation)).value;
      const accepted = reply.kind === 'accepted';
      if (accepted) check('commit', reply.from, 'postgres');
      check(accepted ? 'response' : 'rejected', reply.from, reply.to, reply.text);

      confirmedOrder = reply.state.order;
      expectedAudit = 'pending';
      const commit = check('commit', 'orchestrator', 'postgres');
      assert.match(commit.detail, /saga_state.*audit_outbox.*同一ローカルトランザクション/);
      frame = flow.next();
    }

    check('response', 'orchestrator', 'client');
    assert.equal(index, business.length);
    assert.equal(confirmedOrder, frame.value.order);
    assert.equal(business.at(-1).order, steps.at(-1).order);
  });

  test(`${scenario} の監査遅延を注文から隔離し、カタログ確定後にだけ分析する`, () => {
    const regular = trace(scenario);
    const delayed = trace(scenario, { delayed: true });
    assert.deepEqual(delayed, trace(scenario, { delayed: true }));

    const response = delayed.findIndex((step) => step.connection === 'client-order' && step.reverse);
    const audit = delayed.slice(response + 1);
    assert.deepEqual(delayed.slice(0, response + 1), regular.slice(0, response + 1));
    assert.ok(audit.every((step) => step.order === regular.at(-1).order && step.order === delayed[response].order));
    assert.ok(regular.every((step) => step.kind !== 'delay' && step.audit !== 'delayed'));
    assert.deepEqual(audit.map(({ connection, reverse, kind, audit }) => [connection, reverse, kind, audit]), [
      ['export-outbox', false, 'delay', 'delayed'],
      ['export-outbox', false, 'export', 'pending'],
      ['export-catalog', false, 'export', 'pending'],
      ['export-storage', false, 'export', 'pending'],
      ['export-catalog', false, 'export', 'pending'],
      ['catalog-storage', false, 'export', 'pending'],
      ['export-catalog', true, 'commit', 'published'],
      ['export-outbox', false, 'export', 'published'],
      ['query-catalog', false, 'query', 'published'],
      ['query-storage', false, 'query', 'queried'],
    ]);
    assert.match(audit[0].detail, /未処理.*outbox/);
    assert.match(audit[1].detail, /同じ event_id/);
    assert.match(audit[7].detail, /コミットの成功を確認してから/);
    assert.match(audit.at(-1).detail, /event_id 単位で重複/);
    assert.deepEqual(audit.slice(2), regular.slice(response + 2));
  });
}
