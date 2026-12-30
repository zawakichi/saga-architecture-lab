# Saga のインフラ構成

インフラ構成画面は、同じ注文シナリオを使って注文処理と監査・分析の経路を追う学習用シミュレーションです。ローカル HTTP 版は Node.js の4プロセスが `127.0.0.1` で実際に通信し、状態をメモリに保持します。以下の PostgreSQL・PyIceberg・Polaris・S3・DuckDB は参照構成です。画面では通信と永続化の順序を再現します。 [インフラ構成画面](https://zawakichi.github.io/saga-architecture-lab/infrastructure.html) · [ローカル HTTP 版の実行手順](../README.md#http-で試す)

## C4 Container 図

四角はアプリケーション、円筒はデータストアです。外枠は注文・監査システムの境界で、PostgreSQL の内枠は4つの論理 DB の共有配置を表します。DuckDB は分析担当者が起動する CLI の組み込みエンジンです。 [C4 公式の Container 図](https://c4model.com/diagrams/container)

```mermaid
flowchart LR
    CUSTOMER([顧客 / HTTP クライアント])
    DUCK["監査分析 CLI<br/>DuckDB / Iceberg 拡張"]
    subgraph SAGA["注文・監査システム"]
        ORDER["注文オーケストレーター<br/>Node.js"]
        INV["在庫サービス<br/>Node.js"]
        PAY["決済サービス<br/>Node.js"]
        SHIP["発送サービス<br/>Node.js"]
        subgraph PG["共有 PostgreSQL クラスター / 配置"]
            ODB[("orders DB<br/>saga_state / audit_outbox")]
            IDB[("inventory DB<br/>reservations")]
            PDB[("payments DB<br/>payments")]
            SDB[("shipping DB<br/>shipments")]
        end
        EXPORT["監査エクスポーター<br/>Python / PyIceberg"]
        CATALOG["カタログ<br/>Apache Polaris / Iceberg REST"]
        STORAGE[("Amazon S3<br/>Iceberg テーブルの Parquet / メタデータ")]
        ORDER -->|HTTP / JSON 在庫確保・解放| INV
        ORDER -->|HTTP / JSON 課金・返金| PAY
        ORDER -->|HTTP / JSON 発送| SHIP
        ORDER -->|SQL 状態と outbox を同時確定| ODB
        INV -->|SQL 確保・解放を確定| IDB
        PAY -->|SQL 課金・返金を確定| PDB
        SHIP -->|SQL 発送を確定| SDB
        EXPORT -->|SQL 未配信取得・配信済み更新| ODB
        EXPORT -->|Iceberg REST テーブル参照・コミット| CATALOG
        EXPORT -->|S3 API Parquet・マニフェスト書込| STORAGE
        CATALOG -->|S3 API テーブルメタデータ書込| STORAGE
    end
    CUSTOMER -->|HTTP / JSON POST /orders| ORDER
    DUCK -->|Iceberg REST 確定スナップショット参照| CATALOG
    DUCK -->|S3 API メタデータ・Parquet 読取| STORAGE
```

| 技術 | 役割 |
| --- | --- |
| Node.js / HTTP・JSON | 注文受付と業務操作。サービスは `POST /operations` の応答で結果を伝える。 |
| PostgreSQL | サービスごとの OLTP。各サービスが自分の DB でローカルコミットする。 |
| Python / PyIceberg | 非同期の監査エクスポーター。outbox を読み、Iceberg テーブルに追記する。 |
| Apache Polaris / Iceberg REST Catalog | テーブルの現在のメタデータ参照を管理し、カタログコミットで更新する。 |
| Amazon S3 / Apache Iceberg / Parquet | S3 がデータとメタデータを保持する。Iceberg はそれらを管理するテーブル形式で、データファイルは Parquet を使う。 |
| DuckDB CLI / Iceberg 拡張 | Polaris と S3 に読み取り権限で接続し、確定した監査履歴を SQL で読む。 |

## 注文と補償の順序

1. 顧客から注文を受けたオーケストレーターは、在庫確保 → 課金 → 発送の順に HTTP で指示します。受け手は操作が成立したときに自分の DB に書き込んでから成功を返します。業務拒否も `HTTP 200` の応答で `rejected` を返し、その操作の業務データは更新しません。
2. オーケストレーターは各応答を受け取ったら、注文 DB の `saga_state` と対応する `audit_outbox` の行を **同一のローカルトランザクション**で確定します。確定後に次の指示へ進み、最後は確定した注文結果を顧客に返します。在庫・決済・発送のコミットはそれぞれ別です。
3. 決済拒否なら在庫を解放して注文を取り消します。発送が確定前に失敗したら返金 → 在庫解放の順で補償します。返金の拒否が明示された場合も在庫を解放し、残った課金を要手動対応にします。結果を確認できない通信障害では「要確認」で停止し、操作 ID でサービス側の確定記録を照合します。 [共有 Saga モデル](../assets/saga.js)

## DB の所有権と境界

| DB | 書き込みを所有するサービス | 主なテーブル・データ |
| --- | --- | --- |
| `orders` | 注文オーケストレーター | `saga_state` の注文・進捗と `audit_outbox` の監査イベント・配信状況 |
| `inventory` | 在庫サービス | `reservations` の確保・解放・操作 ID |
| `payments` | 決済サービス | `payments` の課金・返金・操作 ID |
| `shipping` | 発送サービス | `shipments` の発送・操作 ID |

DB と接続ロールをサービスごとに分け、サービス間の業務操作は HTTP を通します。エクスポーターには `orders` DB の `audit_outbox` の参照と配信状態の更新に必要な権限だけを付与します。1クラスターへの集約で運用対象を減らせる一方、クラスター停止の影響や I/O の競合は4つの DB で共有します。 [PostgreSQL 公式のクラスターと DB](https://www.postgresql.org/docs/current/manage-ag-overview.html)

## 監査の公開と読み取り

1. エクスポーターはコミット済みの outbox を随時取得します。画面では業務結果が返ったあとに監査経路をまとめて表示します。エクスポーターが停止または遅延している間は未配信の行が残り、再開時に再試行します。監査の遅延や分析クエリの失敗は確定した注文結果に影響しません。
2. PyIceberg は S3 に Parquet とマニフェストを書き込み、Polaris にコミットを要求します。Polaris はテーブルメタデータ JSON を保存し、カタログの参照を更新します。**監査が公開されるのはカタログコミットが成立した時点**です。エクスポーターは成功を確認してから outbox を配信済みに更新します。 [PyIceberg 公式の追記 API](https://py.iceberg.apache.org/api/#write-to-a-table) · [Iceberg 仕様](https://iceberg.apache.org/spec/#overview) · [Polaris 公式の S3 カタログ設定](https://polaris.apache.org/releases/1.6.0/getting-started/creating-a-catalog/s3/catalog-aws/)
3. コミット成立から配信済み更新までにプロセスが停止すると、再送で同じイベントが追記される場合があります。少なくとも1回の配信として設計し、outbox 発行時に採番した `event_id` を再送でも使います。DuckDB は Polaris と S3 だけを参照するため、分析クエリの負荷は注文用の PostgreSQL にかかりません。 [DuckDB 公式の Polaris 接続](https://duckdb.org/docs/2.0/core_extensions/iceberg/catalogs#apache-polaris)

Polaris を `audit` として接続した DuckDB で、注文 `order-001` の監査履歴を `event_id` ごとに1件だけ表示する例です。

```sql
SELECT event_id, operation, outcome, order_state, occurred_at
FROM audit.history.order_events
WHERE order_id = 'order-001'
QUALIFY row_number() OVER (PARTITION BY event_id ORDER BY occurred_at) = 1
ORDER BY occurred_at, event_id;
```
