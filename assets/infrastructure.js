/* Load after saga.js in a classic script, or require this module in Node.js. */
(function expose(create) {
  if (typeof module === 'object' && module.exports) module.exports = create(require('./saga.js'));
  else globalThis.SagaInfrastructure = create(globalThis.SagaLab);
})(function createSagaInfrastructure(Saga) {
  'use strict';

  const systems = [
    {
      id: 'client', label: '顧客', technology: 'アクター／HTTP クライアント', group: 'interface',
      description: '注文を送信し、業務上の結果を受け取ります。',
      details: ['POST /orders に注文 ID とシナリオを送信', '注文結果を HTTP / JSON で受信'],
    },
    {
      id: 'orchestrator', label: '注文オーケストレーター', technology: 'Node.js', group: 'transaction',
      description: '在庫・決済・発送への指示と、確定済み操作の補償を進めます。',
      details: ['orders DB の saga_state と audit_outbox を同一トランザクションで確定', '応答が不明な場合は操作 ID で照合するまで要確認'],
    },
    {
      id: 'inventory', label: '在庫サービス', technology: 'Node.js', group: 'transaction',
      description: '在庫を確保し、補償の指示を受けたら解放します。',
      details: ['POST /operations で reserve と release を受信', 'inventory DB の reservations に確保・解放を保存'],
    },
    {
      id: 'payment', label: '決済サービス', technology: 'Node.js', group: 'transaction',
      description: '課金と返金を扱い、返金に失敗した場合は課金済みの状態が残ります。',
      details: ['POST /operations で charge と refund を受信', 'payments DB の payments に課金・返金を保存'],
    },
    {
      id: 'shipping', label: '発送サービス', technology: 'Node.js', group: 'transaction',
      description: '発送を確定し、確定前の失敗は業務拒否として応答します。',
      details: ['POST /operations で ship を受信', 'shipping DB の shipments に確定した発送を保存'],
    },
    {
      id: 'postgres', label: 'サービス別 DB', technology: 'PostgreSQL', group: 'transaction',
      description: '共有クラスター上で orders・inventory・payments・shipping の DB とロールを分けます。',
      details: ['注文・在庫・決済・発送が各自の DB を所有し、ローカルに確定', '注文 DB の outbox だけをエクスポーターに許可', 'クラスター停止の影響は4つの DB に及ぶ'],
    },
    {
      id: 'exporter', label: '監査エクスポーター', technology: 'Python / PyIceberg', group: 'analytics',
      description: '確定済み outbox を非同期で読み、Iceberg の監査テーブルに追記します。',
      details: ['event_id を維持して再試行', 'カタログコミットの成功を確認してから outbox を配信済みに更新'],
    },
    {
      id: 'catalog', label: 'Iceberg カタログ', technology: 'Apache Polaris / Iceberg REST Catalog', group: 'analytics',
      description: '監査テーブルのメタデータ参照を管理し、カタログコミットで新しいスナップショットを公開します。',
      details: ['エクスポーターにコミット権限、DuckDB に読取権限を付与', 'Iceberg は S3 上の監査テーブルの形式'],
    },
    {
      id: 'object-store', label: 'オブジェクトストレージ', technology: 'Amazon S3 / Apache Parquet', group: 'analytics',
      description: 'Iceberg テーブルが参照する Parquet データとメタデータを保管します。',
      details: ['監査データ、マニフェスト、テーブルメタデータを格納', 'ファイルはカタログの確定済みスナップショットから参照'],
    },
    {
      id: 'duckdb', label: '監査分析 CLI', technology: 'DuckDB CLI / Iceberg 拡張', group: 'analytics',
      description: 'CLI に組み込まれたエンジンで、公開済みの監査履歴を SQL で読み取ります。',
      details: ['Polaris の Iceberg REST Catalog でテーブルとスナップショットを取得', 'S3 から参照先を読み取り、event_id 単位で重複を除外'],
    },
  ];

  const connections = [
    { id: 'client-order', from: 'client', to: 'orchestrator', label: '注文受付・業務結果', protocol: 'HTTP / JSON · POST /orders', group: 'transaction' },
    { id: 'order-inventory', from: 'orchestrator', to: 'inventory', label: '在庫確保・解放', protocol: 'HTTP / JSON · POST /operations', group: 'transaction' },
    { id: 'order-payment', from: 'orchestrator', to: 'payment', label: '課金・返金', protocol: 'HTTP / JSON · POST /operations', group: 'transaction' },
    { id: 'order-shipping', from: 'orchestrator', to: 'shipping', label: '発送確定', protocol: 'HTTP / JSON · POST /operations', group: 'transaction' },
    { id: 'order-db', from: 'orchestrator', to: 'postgres', label: 'orders DB · saga_state と audit_outbox の同時確定', protocol: 'PostgreSQL / SQL', group: 'transaction' },
    { id: 'inventory-db', from: 'inventory', to: 'postgres', label: 'inventory DB · reservations の書込', protocol: 'PostgreSQL / SQL', group: 'transaction' },
    { id: 'payment-db', from: 'payment', to: 'postgres', label: 'payments DB · payments の書込', protocol: 'PostgreSQL / SQL', group: 'transaction' },
    { id: 'shipping-db', from: 'shipping', to: 'postgres', label: 'shipping DB · shipments の書込', protocol: 'PostgreSQL / SQL', group: 'transaction' },
    { id: 'export-outbox', from: 'exporter', to: 'postgres', label: 'orders DB · audit_outbox の取得・配信済み更新', protocol: 'PostgreSQL / SQL', group: 'export' },
    { id: 'export-catalog', from: 'exporter', to: 'catalog', label: '監査テーブル参照・スナップショットのコミット', protocol: 'Iceberg REST / HTTPS', group: 'export' },
    { id: 'export-storage', from: 'exporter', to: 'object-store', label: 'Parquet とマニフェストの書込', protocol: 'S3 API / HTTPS', group: 'export' },
    { id: 'catalog-storage', from: 'catalog', to: 'object-store', label: 'テーブルメタデータ JSON の保存', protocol: 'S3 API / HTTPS', group: 'export' },
    { id: 'query-catalog', from: 'duckdb', to: 'catalog', label: '確定済みスナップショットの参照', protocol: 'Iceberg REST / HTTPS', group: 'query' },
    { id: 'query-storage', from: 'duckdb', to: 'object-store', label: 'メタデータと Parquet の読取', protocol: 'S3 API / HTTPS', group: 'query' },
  ];

  const domains = {
    inventory: { database: 'inventory', table: 'reservations' },
    payment: { database: 'payments', table: 'payments' },
    shipping: { database: 'shipping', table: 'shipments' },
  };

  function trace(scenario, { delayed = false } = {}) {
    if (!Saga.hasScenario(scenario)) throw new RangeError(`未対応のシナリオ: ${scenario}`);

    const events = [];
    const services = Object.fromEntries(Object.keys(domains).map((actor) => [actor, Saga.createService(actor)]));
    const flow = Saga.runSaga();
    let frame = flow.next();
    let order = frame.value.state.order;
    let audit = 'none';

    function add(connection, kind, title, detail, reverse = false) {
      events.push({ connection, reverse, kind, title, detail, order, audit });
    }

    add('client-order', 'request', '注文を受け付ける', `POST /orders · ${Saga.scenarios[scenario].label}`);

    while (!frame.done) {
      const request = frame.value;
      const actor = request.to;
      const connection = `order-${actor}`;
      const purpose = request.compensation ? '補償' : '進行';
      add(connection, 'request', request.text, `${purpose}の指示 · POST /operations · ${request.operation}`);

      const result = services[actor]('order-001', scenario, request.operation);
      const reply = flow.next(result).value;
      const accepted = reply.kind === 'accepted';
      if (accepted) {
        const { database, table } = domains[actor];
        add(`${actor}-db`, 'commit', `${Saga.actors[actor]} DB の書込を確定`,
          `「${request.text}」による更新を ${database} DB の ${table} にローカルトランザクションで確定します。`);
      }

      const responseDetail = accepted
        ? 'HTTP 200 / accepted · サービスの DB 書込が確定しました。'
        : 'HTTP 200 / rejected · この操作によるサービスの業務状態の更新はありません。';
      add(connection, accepted ? 'response' : 'rejected', reply.text, responseDetail, true);

      order = reply.state.order;
      audit = 'pending';
      add('order-db', 'commit', 'Saga 状態と監査 outbox を確定',
        `orders DB の saga_state（${Saga.stateLabels[order]}）と audit_outbox を同一ローカルトランザクションで確定します。`);
      frame = flow.next();
    }

    add('client-order', 'response', '注文の結果を返す', `確定した業務結果 · ${Saga.stateLabels[order]}`, true);

    if (delayed) {
      audit = 'delayed';
      add('export-outbox', 'delay', '監査エクスポートが遅延', '未処理の監査イベントは outbox に残ります。確定した注文状態は維持します。');
      audit = 'pending';
      add('export-outbox', 'export', '監査エクスポートを再試行', '同じ event_id の未処理行を取得し、監査の配信を再開します。');
    } else {
      add('export-outbox', 'export', '未配信の監査イベントを取得', '確定済みの audit_outbox を非同期で読み取ります。');
    }

    add('export-catalog', 'export', '監査テーブルを取得', 'PyIceberg が Polaris の Iceberg REST Catalog からテーブルメタデータを取得します。');
    add('export-storage', 'export', '監査データファイルを書き込む', 'PyIceberg が Parquet とマニフェストを S3 に書き込みます。');
    add('export-catalog', 'export', 'スナップショットのコミットを要求', 'PyIceberg が Iceberg REST Catalog にメタデータ更新を要求します。');
    add('catalog-storage', 'export', '新しいテーブルメタデータを保存', 'Polaris が新しいスナップショットを記述するメタデータ JSON を S3 に保存します。');

    audit = 'published';
    add('export-catalog', 'commit', 'カタログコミット成功・監査を公開', 'Polaris が現在のメタデータ参照を更新し、コミット成功を返します。', true);
    add('export-outbox', 'export', 'outbox を配信済みに更新', 'カタログコミットの成功を確認してから、outbox に配信済みを記録します。');
    add('query-catalog', 'query', '確定済みスナップショットを取得', 'DuckDB CLI の Iceberg 拡張が Polaris から監査テーブルの参照を取得します。');

    audit = 'queried';
    add('query-storage', 'query', '公開済みの監査履歴を読み取る', 'DuckDB が確定済みスナップショットのメタデータと Parquet を S3 から読み、event_id 単位で重複を除きます。');

    return events;
  }

  return { systems, connections, trace };
});
