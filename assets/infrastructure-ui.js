(() => {
  'use strict';

  const saga = globalThis.SagaLab;
  const model = globalThis.SagaInfrastructure;
  const get = (id) => document.getElementById(`infra-${id}`);
  if (!saga || !model) {
    get('error').hidden = false;
    return;
  }

  const auditLabels = {
    none: '未記録', pending: '公開待ち', delayed: 'エクスポート遅延', published: '公開済み', queried: '参照済み',
  };
  const kindLabels = {
    request: '指示', commit: '確定', response: '応答', rejected: '処理失敗', export: '監査転送', delay: '遅延', query: '分析',
  };
  const diagramLabels = {
    client: ['顧客', 'HTTP クライアント'],
    orchestrator: ['注文制御', 'Node.js'],
    inventory: ['在庫サービス', 'Node.js'],
    payment: ['決済サービス', 'Node.js'],
    shipping: ['発送サービス', 'Node.js'],
    postgres: ['サービス別 DB', 'PostgreSQL'],
    exporter: ['監査エクスポーター', 'Python / PyIceberg'],
    catalog: ['Iceberg カタログ', 'Apache Polaris'],
    'object-store': ['監査ストレージ', 'S3 / Apache Iceberg'],
    duckdb: ['監査分析', 'DuckDB CLI'],
  };
  const wireStyles = {
    HTTP: { color: '#87bbff', dash: [] },
    PostgreSQL: { color: '#7edbcc', dash: [2, 3] },
    'Iceberg REST': { color: '#ceb0ff', dash: [7, 3] },
    S3: { color: '#ffc185', dash: [6, 2, 2, 3] },
  };
  const protocolName = (connection) => connection.protocol.split(' / ')[0].replace('S3 API', 'S3');
  const systems = new Map(model.systems.map((system) => [system.id, system]));
  const connections = new Map(model.connections.map((connection) => [connection.id, connection]));
  const nodes = new Map();
  const scenarioSelect = get('scenario');
  const delayCheck = get('delay');
  const playButton = get('play');
  const stepButton = get('step');
  const resetButton = get('reset');
  const viewButton = get('view');
  const orderState = get('order');
  const auditState = get('audit');
  const eventLog = get('log');
  const logScroll = eventLog.parentElement;
  const diagram = get('diagram');
  const plane = get('plane');
  const canvas = get('wires');
  const context = canvas.getContext('2d');
  const packet = get('packet');
  const stacked = matchMedia('(max-width: 900px)');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const stepInterval = 850;
  const packetDuration = 700;
  let trace = [];
  let cursor = 0;
  let timer = null;
  let selected = 'orchestrator';
  let packetStartedAt = null;
  let packetAnimation = null;

  function element(tag, value, className) {
    const item = document.createElement(tag);
    if (value) item.textContent = value;
    if (className) item.className = className;
    return item;
  }

  function addNode(system) {
    const { id, label, technology, group } = system;
    const [name, stack] = diagramLabels[id];
    const node = element('button', '', 'infra-node');
    node.type = 'button';
    node.dataset.system = id;
    node.setAttribute('aria-label', `${label}、${technology}`);
    node.setAttribute('aria-pressed', 'false');
    const icon = element('i');
    icon.setAttribute('aria-hidden', 'true');
    node.append(icon, element('strong', name), element('small', stack));
    if (id === 'postgres') node.append(element('span', '注文 DB + outbox ／ 在庫・決済・発送 DB', 'infra-node-caption'));
    node.addEventListener('click', () => {
      selectSystem(id);
      if (stacked.matches) {
        get('back-to-node').hidden = false;
        get('inspector-title').focus();
      }
    });
    get(group === 'analytics' ? 'audit-nodes' : 'order-nodes').append(node);
    nodes.set(id, node);
  }

  function selectSystem(id) {
    nodes.get(selected).setAttribute('aria-pressed', 'false');
    selected = id;
    nodes.get(id).setAttribute('aria-pressed', 'true');
    const system = systems.get(id);
    const details = element('ul', '', 'infra-system-details');
    for (const detail of system.details) details.append(element('li', detail));

    const links = element('details', '', 'infra-system-links');
    const list = element('ul');
    for (const connection of model.connections) {
      if (connection.from !== id && connection.to !== id) continue;
      const row = element('li');
      row.append(element('strong', `${diagramLabels[connection.from][0]} → ${diagramLabels[connection.to][0]}`));
      row.append(`${connection.protocol} · ${connection.label}`);
      list.append(row);
    }
    const info = get('system-info');
    links.open = info.querySelector('details')?.open ?? false;
    links.append(element('summary', `通信とデータ経路 (${list.childElementCount})`), list);
    info.replaceChildren(
      element('h3', system.label, 'infra-system-name'),
      element('p', system.technology, 'infra-technology'),
      element('p', system.description, 'infra-responsibility'),
      details,
      links,
    );
  }

  function updateControls() {
    const playing = timer !== null;
    get('play-label').textContent = playing ? '停止' : '再生';
    playButton.querySelector('.play-icon').classList.toggle('pausing', playing);
    stepButton.setAttribute('aria-disabled', String(playing || cursor === trace.length));
    get('progress').textContent = `${cursor} / ${trace.length}`;
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    updateControls();
  }

  function updateStatus(order, audit, message) {
    orderState.dataset.state = order;
    orderState.textContent = saga.stateLabels[order];
    auditState.dataset.state = audit;
    auditState.textContent = auditLabels[audit];
    get('announcement').textContent = `${message}。業務状態 ${orderState.textContent}。監査状態 ${auditState.textContent}。`;
  }

  function reset() {
    trace = model.trace(scenarioSelect.value, { delayed: delayCheck.checked });
    cursor = 0;
    stop();
    packetStartedAt = null;
    get('scenario-description').textContent = saga.scenarios[scenarioSelect.value].description;
    get('kind').textContent = '待機中';
    get('kind').dataset.kind = 'idle';
    get('route').textContent = '再生または1ステップで開始';
    get('event-detail').textContent = 'ノードを選ぶと責務と通信を確認できます。';
    updateStatus('ready', 'none', `${saga.scenarios[scenarioSelect.value].label}、待機中`);
    eventLog.replaceChildren();
    get('log-empty').hidden = false;
    logScroll.scrollTop = 0;
    for (const node of nodes.values()) delete node.dataset.route;
    drawDiagram();
  }

  function appendLog(route, frame) {
    const follow = logScroll.scrollHeight - logScroll.scrollTop - logScroll.clientHeight < 14;
    const entry = element('li', '', 'infra-log-row');
    const copy = element('div');
    copy.append(element('strong', frame.title), element('p', route));
    entry.append(element('span', String(cursor).padStart(2, '0'), 'infra-log-number'), copy);
    eventLog.append(entry);
    get('log-empty').hidden = true;
    if (follow) logScroll.scrollTop = logScroll.scrollHeight;
  }

  function advance() {
    if (cursor === trace.length) return;
    const frame = trace[cursor++];
    const connection = connections.get(frame.connection);
    const [from, to] = frame.reverse ? [connection.to, connection.from] : [connection.from, connection.to];
    const route = `${diagramLabels[from][0]} → ${diagramLabels[to][0]} · ${protocolName(connection)}`;
    for (const node of nodes.values()) delete node.dataset.route;
    nodes.get(from).dataset.route = 'from';
    nodes.get(to).dataset.route = 'to';
    get('kind').textContent = kindLabels[frame.kind];
    get('kind').dataset.kind = frame.kind;
    get('route').textContent = route;
    get('event-detail').textContent = `${frame.title}。${frame.detail}`;
    updateStatus(frame.order, frame.audit, `${route}、${frame.title}${cursor === trace.length ? '。再生完了' : ''}`);
    appendLog(route, frame);
    if (cursor === trace.length) stop();
    else updateControls();
    packetStartedAt = performance.now();
    drawDiagram();
  }

  function togglePlay() {
    if (timer !== null) {
      stop();
      packetStartedAt = null;
      hidePacket();
      return;
    }
    if (cursor === trace.length) reset();
    timer = setInterval(advance, stepInterval);
    advance();
  }

  function port(box, side, fraction = 0.5) {
    const horizontal = side === 'left' || side === 'right';
    return horizontal
      ? [box[side], box.top + box.height * fraction]
      : [box.left + box.width * fraction, box[side]];
  }

  // Route each lane through the gutters between the responsive node grids.
  function wirePoints(connection, boxes, compact) {
    const origin = boxes[connection.from];
    const target = boxes[connection.to];
    const above = (start, end, y) => [start, [start[0], y], [end[0], y], end];
    const beside = (start, end, x) => [start, [x, start[1]], [x, end[1]], end];

    switch (connection.id) {
      case 'client-order':
      case 'export-catalog':
        return [port(origin, 'right'), port(target, 'left')];
      case 'order-inventory':
      case 'order-payment':
      case 'order-shipping': {
        const lane = ['inventory', 'payment', 'shipping'].indexOf(connection.to);
        const end = port(target, 'top');
        if (compact) return above(port(origin, 'bottom', 0.25 + lane * 0.25), end, origin.bottom + 8 + lane * 7);
        return above(port(origin, 'top'), end, origin.top - 10 - lane * 9);
      }
      case 'order-db':
        if (compact) return beside(port(origin, 'right'), port(target, 'right'), target.right + 8);
        break;
      case 'export-outbox':
        return beside(port(origin, 'left'), port(target, 'left', 0.64), origin.left - 8);
      case 'export-storage':
        if (compact) return [port(origin, 'bottom', 0.42), port(target, 'top', 0.42)];
        return above(port(origin, 'bottom'), port(target, 'bottom'), origin.bottom + 12);
      case 'catalog-storage':
        if (compact) return above(port(origin, 'bottom', 0.24), port(target, 'top', 0.75), origin.bottom + 15);
        return [port(origin, 'right'), port(target, 'left')];
      case 'query-catalog':
        if (compact) return [port(origin, 'top', 0.64), port(target, 'bottom', 0.64)];
        return above(port(origin, 'top'), port(target, 'top'), origin.top - 14);
      case 'query-storage':
        return [port(origin, 'left'), port(target, 'right')];
    }

    const start = port(origin, 'bottom');
    return [start, [start[0], target.top]];
  }

  function ink(points, style, active) {
    const [start, ...tail] = points;
    const [x, y] = tail.at(-1);
    const [previousX, previousY] = points.at(-2);
    const angle = Math.atan2(y - previousY, x - previousX);
    const length = active ? 9 : 6;
    const width = active ? 4.5 : 3;
    const arrowX = x - Math.cos(angle) * length;
    const arrowY = y - Math.sin(angle) * length;
    const offsetX = Math.sin(angle) * width;
    const offsetY = Math.cos(angle) * width;

    context.beginPath();
    context.moveTo(...start);
    for (const point of tail) context.lineTo(...point);
    if (active) {
      context.setLineDash([]);
      context.lineWidth = 6.5;
      context.strokeStyle = '#d6f5ff40';
      context.stroke();
    }
    context.globalAlpha = active ? 1 : 0.75;
    context.setLineDash(style.dash);
    context.strokeStyle = style.color;
    context.lineWidth = active ? 3.2 : 1.35;
    context.stroke();
    context.beginPath();
    context.moveTo(x, y);
    context.lineTo(arrowX + offsetX, arrowY - offsetY);
    context.lineTo(arrowX - offsetX, arrowY + offsetY);
    context.closePath();
    context.fillStyle = style.color;
    context.fill();
    context.globalAlpha = 1;
  }

  function hidePacket() {
    packetAnimation?.cancel();
    packetAnimation = null;
    packet.hidden = true;
  }

  function showPacket(points, color) {
    if (diagram.dataset.view !== '3d' || reducedMotion.matches || packetStartedAt === null) return;
    const elapsed = performance.now() - packetStartedAt;
    if (elapsed >= packetDuration) return;

    // Weight each segment by its length and turn the marker at the corners.
    const segments = [];
    let distance = 0;
    for (let index = 1; index < points.length; index += 1) {
      const from = points[index - 1];
      const to = points[index];
      const dx = to[0] - from[0];
      const dy = to[1] - from[1];
      const length = Math.hypot(dx, dy);
      if (length === 0) continue;
      segments.push({ from, to, start: distance, end: distance + length, angle: Math.atan2(dy, dx) });
      distance += length;
    }
    if (distance === 0) return;
    const keyframes = segments.flatMap(({ from, to, start, end, angle }) => [
      [from, start], [to, end],
    ].map(([[x, y], position]) => ({
      offset: position / distance,
      transform: `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(${angle}rad)`,
    })));
    packet.style.setProperty('--packet-color', color);
    packet.hidden = false;
    const animation = packet.animate(keyframes, packetDuration);
    packetAnimation = animation;
    animation.currentTime = elapsed;
    animation.onfinish = () => {
      if (packetAnimation === animation) hidePacket();
    };
  }

  function drawDiagram() {
    hidePacket();
    if (!context) return;
    const ratio = window.devicePixelRatio || 1;
    const width = plane.clientWidth;
    const height = plane.clientHeight;
    if (!width || !height) return;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.scale(canvas.width / width, canvas.height / height);
    context.lineJoin = 'round';
    // Buttons and Canvas have the same offset parent, including in 3D.
    const boxes = Object.fromEntries([...nodes].map(([id, node]) => {
      const { offsetLeft: left, offsetTop: top, offsetWidth: width, offsetHeight: height } = node;
      return [id, { left, top, width, height, right: left + width, bottom: top + height }];
    }));
    const compact = boxes.inventory.top !== boxes.orchestrator.top;
    const active = trace[cursor - 1];
    for (const connection of model.connections) {
      if (connection.id === active?.connection) continue;
      ink(wirePoints(connection, boxes, compact), wireStyles[protocolName(connection)], false);
    }
    if (active) {
      const connection = connections.get(active.connection);
      const points = wirePoints(connection, boxes, compact);
      if (active.reverse) points.reverse();
      const style = wireStyles[protocolName(connection)];
      ink(points, style, true);
      showPacket(points, style.color);
    }
  }

  for (const [id, scenario] of Object.entries(saga.scenarios)) scenarioSelect.add(new Option(scenario.label, id));
  for (const system of model.systems) addNode(system);
  selectSystem(selected);
  get('back-to-node').addEventListener('click', () => nodes.get(selected).focus());
  scenarioSelect.addEventListener('change', reset);
  delayCheck.addEventListener('change', reset);
  playButton.addEventListener('click', togglePlay);
  resetButton.addEventListener('click', reset);
  stepButton.addEventListener('click', () => { if (timer === null) advance(); });
  viewButton.addEventListener('click', () => {
    const use3D = diagram.dataset.view === '2d';
    diagram.dataset.view = use3D ? '3d' : '2d';
    viewButton.setAttribute('aria-pressed', String(use3D));
    drawDiagram();
  });
  for (const control of [scenarioSelect, delayCheck, playButton, stepButton, resetButton, viewButton]) control.disabled = false;
  reset();
  new ResizeObserver(drawDiagram).observe(plane);
  window.addEventListener('resize', drawDiagram);
  reducedMotion.addEventListener('change', drawDiagram);
})();
