(function wireLab() {
  'use strict';

  const Saga = globalThis.SagaLab;
  const byId = (id) => document.getElementById(id);
  const scenario = byId('scenario');
  const stage = byId('stage');
  const packet = byId('packet');
  const eventCard = byId('active-event');
  const eventKind = byId('event-kind');
  const activeRoute = byId('active-route');
  const activeMessage = byId('active-message');
  const log = byId('event-log');
  const logWindow = byId('log-window');
  const emptyLog = byId('empty-log');
  const playButton = byId('play');
  const playLabel = byId('play-label');
  const playIcon = byId('play-icon');
  const stepButton = byId('step');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const eventDuration = 840;

  for (const [id, definition] of Object.entries(Saga.scenarios)) {
    scenario.add(new Option(definition.label, id));
  }

  const layout = {
    orchestrator: { x: 0, y: -132, symbol: '◇' },
    inventory: { x: -206, y: 45, symbol: '≋' },
    payment: { x: 0, y: 138, symbol: '＝' },
    shipping: { x: 206, y: 45, symbol: '↗' },
  };
  const views = [
    { name: '斜め', pitch: 49, yaw: -9 },
    { name: '右斜め', pitch: 55, yaw: 19 },
    { name: '上から', pitch: 16, yaw: 0 },
  ];

  const nodes = {};
  const lanes = {};
  let viewIndex = 0;
  let { pitch, yaw } = views[0];

  for (const [actor, point] of Object.entries(layout)) {
    const node = document.createElement('div');
    node.className = 'node';
    node.dataset.actor = actor;
    node.style.setProperty('--x', `${point.x}px`);
    node.style.setProperty('--y', `${point.y}px`);
    const shadow = document.createElement('div');
    shadow.className = 'node-shadow';
    node.append(shadow);
    for (const side of ['front', 'back', 'left', 'right', 'top']) {
      const face = document.createElement('div');
      face.className = `face ${side}`;
      if (side === 'top') face.textContent = point.symbol;
      node.append(face);
    }
    const label = document.createElement('span');
    label.className = 'node-label';
    label.textContent = Saga.actors[actor];
    if (actor === 'orchestrator') {
      const role = document.createElement('small');
      role.textContent = 'オーケストレーター';
      label.append(role);
    }
    node.append(label);
    byId('nodes').append(node);
    nodes[actor] = node;

    if (actor === 'orchestrator') continue;
    const origin = layout.orchestrator;
    const dx = point.x - origin.x;
    const dy = point.y - origin.y;
    const lane = document.createElement('div');
    lane.className = 'lane';
    lane.style.setProperty('--x', `${origin.x}px`);
    lane.style.setProperty('--y', `${origin.y}px`);
    lane.style.setProperty('--length', `${Math.hypot(dx, dy)}px`);
    lane.style.setProperty('--angle', `${Math.atan2(dy, dx)}rad`);
    byId('lanes').append(lane);
    lanes[actor] = lane;
  }

  function fitScene() {
    const cameraHeight = stage.querySelector('.camera').clientHeight;
    // A flatter view projects more of the floor onto the screen vertically.
    const extraHeight = Math.max(0, 43 - pitch) * 4.2;
    const scale = Math.min(stage.clientWidth / 545, cameraHeight / (299 + extraHeight), 1.4);
    stage.style.setProperty('--scene-scale', scale);
    stage.style.setProperty('--label-scale', Math.max(1, 0.83 / scale));
    stage.style.setProperty('--scene-center', `${Math.min(52, 43 + pitch / 5)}%`);
  }

  function changeView(name) {
    stage.style.setProperty('--pitch', `${pitch}deg`);
    stage.style.setProperty('--yaw', `${yaw}deg`);
    byId('view-name').textContent = name;
    fitScene();
  }

  byId('view').addEventListener('click', () => {
    viewIndex = (viewIndex + 1) % views.length;
    const view = views[viewIndex];
    ({ pitch, yaw } = view);
    changeView(view.name);
  });

  stage.addEventListener('keydown', (event) => {
    if (event.target !== stage) return;
    const changes = { ArrowLeft: [0, -7], ArrowRight: [0, 7], ArrowUp: [-7, 0], ArrowDown: [7, 0] };
    const change = changes[event.key];
    if (!change) return;
    event.preventDefault();
    pitch = Math.max(12, Math.min(65, pitch + change[0]));
    yaw = Math.max(-30, Math.min(30, yaw + change[1]));
    changeView('調整中');
  });

  const resizeObserver = new ResizeObserver(fitScene);
  resizeObserver.observe(stage);

  let flow;
  let services;
  let next;
  let pending;
  let completed;
  let playing;
  let animationId;
  let elapsed;
  let lastFrame;

  function showState(state) {
    for (const field of ['order', 'inventory', 'payment', 'shipping']) {
      const label = byId(`${field}-state`);
      const uncertain = state.uncertain && Saga.operations[state.uncertain].actor === field;
      label.dataset.state = uncertain ? 'unknown' : state[field];
      label.textContent = uncertain
        ? `要確認（直前: ${Saga.stateLabels[state[field]]}）`
        : Saga.stateLabels[state[field]];
    }
  }

  function showControls() {
    playLabel.textContent = playing ? '一時停止' : '再生';
    playIcon.classList.toggle('pausing', playing);
    playButton.setAttribute('aria-disabled', String(completed));
    stepButton.setAttribute('aria-disabled', String(completed));
  }

  function stopPlaying() {
    playing = false;
    cancelAnimationFrame(animationId);
    lastFrame = undefined;
    showControls();
  }

  function route(event) {
    return `${Saga.actors[event.from]} → ${Saga.actors[event.to]}`;
  }

  function kind(event) {
    return `${event.compensation ? '補償・' : ''}${Saga.eventLabels[event.kind]}`;
  }

  function showRoute(event) {
    for (const node of Object.values(nodes)) node.dataset.highlight = 'false';
    for (const lane of Object.values(lanes)) lane.classList.remove('active');

    if (!event) {
      eventCard.dataset.kind = 'idle';
      eventCard.dataset.compensation = 'false';
      eventKind.textContent = '待機中';
      activeRoute.textContent = 'イベントを追う';
      activeMessage.textContent = '再生または1ステップで、注文からの指示が始まります。';
      packet.hidden = true;
      return;
    }

    const target = Saga.operations[event.operation].actor;
    const lane = lanes[target];
    lane.classList.add('active');
    lane.dataset.compensation = String(event.compensation);
    lane.dataset.return = String(event.from !== 'orchestrator');
    nodes[event.from].dataset.highlight = 'true';
    nodes[event.to].dataset.highlight = 'true';
    eventCard.dataset.kind = event.kind;
    eventCard.dataset.compensation = String(event.compensation);
    eventKind.textContent = kind(event);
    activeRoute.textContent = route(event);
    activeMessage.textContent = event.text;

    packet.dataset.compensation = String(event.compensation);
    packet.hidden = event.kind === 'unknown';
  }

  function movePacket(fraction) {
    const from = layout[pending.from];
    const to = layout[pending.to];
    const progress = reducedMotion.matches ? 0.46 : 0.16 + fraction * 0.64;
    const x = from.x + (to.x - from.x) * progress;
    const y = from.y + (to.y - from.y) * progress;
    packet.style.transform = `translate3d(${x}px, ${y}px, 22px)`;
  }

  function writeLog(event) {
    const follow = logWindow.scrollHeight - logWindow.scrollTop - logWindow.clientHeight < 32;
    const item = document.createElement('li');
    item.className = 'log-entry';
    item.dataset.kind = event.kind;
    item.dataset.compensation = String(event.compensation);
    item.dataset.operation = event.operation;
    item.dataset.from = event.from;
    item.dataset.to = event.to;

    const number = document.createElement('span');
    number.className = 'log-number';
    number.textContent = String(log.children.length + 1).padStart(2, '0');
    number.setAttribute('aria-hidden', 'true');
    const copy = document.createElement('div');
    const direction = document.createElement('strong');
    direction.textContent = route(event);
    const category = document.createElement('span');
    category.className = 'event-kind';
    category.textContent = kind(event);
    const description = document.createElement('p');
    description.textContent = event.text;
    if (event.terminal) description.append(`。注文の状態は「${Saga.stateLabels[event.state.order]}」。`);

    copy.append(direction, category, description);
    item.append(number, copy);
    emptyLog.hidden = true;
    log.append(item);
    if (follow) logWindow.scrollTop = logWindow.scrollHeight;
  }

  function prepareEvent() {
    pending = next.value;
    elapsed = 0;
    showRoute(pending);
    movePacket(0);
  }

  function commitEvent() {
    const event = pending;
    movePacket(1);
    writeLog(event);
    showState(event.state);
    if (event.kind === 'request') {
      const result = services[event.to]('order-001', scenario.value, event.operation);
      next = flow.next(result);
    } else {
      next = flow.next();
    }
    completed = next.done;
    pending = undefined;
    if (completed) stopPlaying();
  }

  function tick(now) {
    if (!playing) return;
    if (!pending) prepareEvent();
    elapsed += lastFrame === undefined ? 0 : now - lastFrame;
    lastFrame = now;
    movePacket(Math.min(elapsed / eventDuration, 1));
    if (elapsed >= eventDuration) commitEvent();
    if (playing) animationId = requestAnimationFrame(tick);
  }

  function restart() {
    completed = false;
    stopPlaying();
    flow = Saga.runSaga();
    services = {
      inventory: Saga.createService('inventory'),
      payment: Saga.createService('payment'),
      shipping: Saga.createService('shipping'),
    };
    next = flow.next();
    pending = undefined;
    log.replaceChildren();
    logWindow.scrollTop = 0;
    emptyLog.hidden = false;
    showState(Saga.initialState());
    showRoute();
    byId('scenario-description').textContent = Saga.scenarios[scenario.value].description;
  }

  playButton.addEventListener('click', () => {
    if (completed) return;
    if (playing) {
      stopPlaying();
    } else {
      playing = true;
      showControls();
      animationId = requestAnimationFrame(tick);
    }
  });

  stepButton.addEventListener('click', () => {
    if (completed) return;
    stopPlaying();
    if (!pending) prepareEvent();
    commitEvent();
  });

  byId('reset').addEventListener('click', restart);
  scenario.addEventListener('change', restart);
  reducedMotion.addEventListener('change', () => {
    if (pending) movePacket(Math.min(elapsed / eventDuration, 1));
    else if (reducedMotion.matches) packet.hidden = true;
  });

  restart();
})();
