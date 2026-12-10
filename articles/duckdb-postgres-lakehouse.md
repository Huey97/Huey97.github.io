# DuckDB 接入 PostgreSQL 与湖仓的几种方式

全文围绕三件事：要解决什么、为什么这样设计、代价落在哪里。关键事实尽量挂官方文档、规范或论文，文末按领域列出这些一手材料。

核对日期为 2026 年 12 月 10 日。本地 RDS 源码以 `RDS_16_STABLE` 的 `07358c25a21` 为基准。开源项目的历史以发布记录、论文和对应版本源码为准。云端功能按产品文档标明版本和发布阶段。架构选择的解释注明来自厂商设计说明或由所披露机制推导。文中的 SQL 用于说明接入方式，性能数字沿用各来源给出的测试条件。

这些产品面对同一个冲突。在线事务需要快速处理少量行和稳定的尾延迟，分析需要长时间使用大量 CPU、内存和 I/O。方案的分歧在于**交易和分析共享到哪一层，以及谁负责把已经提交的数据交给分析端**。共享到计算层，接入方便但容易争用资源。共享到存储层，可以拆开计算，却要协调视图和版本。通过 CDC 建立独立数据目标，隔离和下游自由度更高，代价是复制和延迟。[DuckDB 分析引擎](https://duckdb.org/why_duckdb) · [Lakebase 存储架构](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview)

## 零、速览：作用、背景与设计原因

| 组件 | 主要作用 | 背景 | 为什么这样设计 / 取舍 |
| --- | --- | --- | --- |
| DuckDB | 进程内列式分析引擎，直接对文件、Arrow 和外部数据执行向量化 SQL | 笔记本与应用内分析需要 SQL，但不想再维护一套分析服务 | 把存储、执行与扩展放进宿主进程，查询不经网络和进程边界；代价是并发写入和超大规模受限，面向 OLAP |
| `pg_duckdb` | 让 PostgreSQL 会话把分析查询交给 DuckDB，同一条 SQL 联结 PG 表与外部文件 | 业务数据在 PG，报表与文件联查却要另一套引擎 | 复用 PG 协议、事务快照与权限，避免预建副本；代价是查询时从 PG 读行并转换 |
| `pg_mooncake` | 把持续写入的 PG 行存表维护成 Iceberg 列存镜像 | 业务表持续更新，又需要开放表格式供多引擎分析 | Moonlink 消费逻辑复制并发布 Iceberg 快照，换来确定性可见性与格式自由度；代价是复制延迟与运行限制 |
| `rds_duckdb` | 在 RDS PostgreSQL 实例内维护本地 DuckDB 列存副本，并由规划器转发查询 | 报表扫描占用主库资源，应用又希望保留原表名和 SQL | WAL 增量维护列存、异步同步与回退；适合反复扫描同一批业务表，代价是异步新鲜度与共享算力 |
| Databricks Lakebase / LTAP | 托管 PostgreSQL 事务库，配合独立分析计算读取一致快照 | Agent 与在线应用需要低延迟事务，同时要基于最新业务数据做分析 | 事务由 PG 负责，分析侧读取存储层物化的列式表示并按查询快照合并近期变更；代价是 Beta 的功能范围，权限要同时在 Unity Catalog、Lakebase 连接身份和 PG 三处对齐 |
| Aurora PostgreSQL | 计算与共享存储分离的托管 PG，支持多读节点与湖表直查 | 云上日志与页面传输成为高吞吐事务瓶颈 | redo 下沉存储层、共享集群卷快速扩读；湖表直查把大扫描留在执行节点，代价是可见性延迟与存储耦合 |
| Apache Kafka | 可重放的分区日志，解耦生产者与多个消费者 | 高吞吐事件需要被多个下游独立消费、回填 | 以分区顺序和消费位点换取重放与解耦；代价是运维与端到端一致性设计 |
| Apache Flink | 事件时间流计算，带状态、检查点与 Exactly-once 语义 | 乱序事件、持续窗口和实时入湖无法用批任务表达 | 状态与输入位点一起做检查点，恢复时重放；代价是状态规模、反压与运维 |
| Apache Spark | 分布式批处理与微批流处理 | 超出单机的历史回填、复杂 ETL 与数据科学 | 以弹性数据集和血缘重算降低落盘；代价是调度与 shuffle 成本 |
| Iceberg / Delta / DuckLake | 开放湖表格式，提供快照、清单、提交与删除语义 | 对象存储上的文件湖缺少事务与多引擎一致视图 | 把提交与文件解耦，Catalog 发布当前快照；代价是元数据服务、压实与保留策略 |
| Catalog（REST / SQL） | 表名解析、权限与快照提交的权威入口 | 存算分离后，多引擎需要同一张表的权威版本 | 统一发现与提交，便于下发凭据与治理；代价是服务可用性与兼容性 |
| Trino / ClickHouse / Doris | 分布式或实时列式查询，服务 BI 与高并发分析 | 单机扫描容量与延迟不满足报表与实时看板 | MPP 并行扫描或 MergeTree 类实时存储；代价是数据交换、维护与存储放大 |
| Ray / Ray Data | 分布式 Python 任务、Actor 与异构批推理 | 文档、视频、模型的 CPU/GPU 流水线资源需求不一致 | 任务与 Actor 分离资源，对象存储传递依赖；代价是 shuffle、对象溢写与恢复语义 |
| ADBC | 基于 Arrow 的数据库访问接口 | JDBC/ODBC 在分析场景产生行列转换与拷贝 | 直接传列式批次，减少类型映射；代价是生态覆盖与驱动成熟度 |
| Quack | DuckDB 的远程访问协议（HTTP + 原生序列化） | 嵌入式 DuckDB 默认单进程写入，难以被多客户端共享 | 由一个服务端持有数据库文件，客户端远程访问；代价是单写者与部署运维 |
| DuckDB Scales（MPP） | 跨节点分布式执行 DuckDB SQL | 单机的扫描时间或容量达到上限 | 协调器拆分计划、worker 分阶段执行并通过对象存储交换；代价是中间数据与调度成本 |

## 一、三个 PostgreSQL 扩展解决什么问题

DuckDB 于 2018 年由荷兰 CWI 的 Mark Raasveldt 与 Hannes Mühleisen 开始开发，2019 年在 SIGMOD 公开 `0.1`，2024 年发布 `1.0`。它最初解决笔记本、分析脚本和应用内需要直接执行 SQL，却必须额外准备分析数据库服务的问题。把存储、向量化执行和扩展封装在宿主进程内，使 Python、R 和数据库服务都能把计算放在数据附近。对 PostgreSQL 集成而言，下一步还需要决定从哪里读取数据、怎样维持一致性，以及多个会话共享什么。[DuckDB 历史](https://duckdb.org/history/) · [嵌入式分析论文](https://duckdb.org/library/duckdb-sigmod-demo/) · [DuckDB 1.0](https://duckdb.org/2024/06/03/announcing-duckdb-100)

| 扩展 | 要解决的问题 | 查询时读什么 | 应用写到哪里 |
| --- | --- | --- | --- |
| `pg_duckdb` | 从 PostgreSQL 使用 DuckDB 执行复杂分析，连接本库数据、文件和可选的 MotherDuck | 按查询读取 PG 表、文件或 DuckDB 表，PG 表走当前事务快照 | PG 表由 PG 写入。DuckDB 表由 DuckDB 写入，按部署存于会话内存或 MotherDuck。[上游文档](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/README.md) |
| `pg_mooncake` v0.3 | 把持续写入的 PG 行存表变成可分析的 Iceberg 列存镜像 | DuckDB 通过 Mooncake 扫描镜像的 Parquet 和删除信息 | 源 PG 表负责事务写入，Moonlink 消费逻辑复制并维护镜像。[v0.3 架构](https://github.com/Mooncake-Labs/pg_mooncake/blob/v0.3/docs/ARCHITECTURE.md) |
| `rds_duckdb` | 用原有表名和查询接口加速 RDS PostgreSQL 上的报表与大范围扫描 | DuckDB 读取 RDS 实例本地的 DuckDB 列存副本 | 源 PG 表负责事务写入，后台进程解码 WAL 并应用到副本。[本仓同步实现](external/rds_duckdb/src/replication.cpp) · [RDS 产品文档](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/duckdb-analytics-acceleration/) |

DuckDB 的向量化执行以数据批次为单位。它可以读自己管理的列存文件，也可以依靠扩展扫描外部数据。三种方案底下是同一个向量化引擎，差别只在扫描什么、谁写入、多久能读到。Mooncake v0.3 还依赖自己的 `pg_duckdb` 分支路由查询。各集成绑定的 DuckDB 和扩展版本不同，比较功能时应对应具体宿主和发行标签。[DuckDB 架构简介](https://duckdb.org/why_duckdb) · [Mooncake v0.3 依赖与架构](https://github.com/Mooncake-Labs/pg_mooncake/blob/v0.3/docs/ARCHITECTURE.md)

## 二、rds_duckdb 的查询和同步

`rds_duckdb` 位于 AliPG 内核树的 `external/rds_duckdb`。扩展默认版本为 `1.5.1.3`，DuckDB 子模块固定在基于 `v1.5.1` 的 `475488528f6`。插件通过 `shared_preload_libraries` 启动，依赖 AliPG 的复制槽、后台进程和反解析等内核接口。[扩展版本](external/rds_duckdb/src/rds_duckdb.control) · [构建及链接](external/rds_duckdb/src/Makefile) · [初始化](external/rds_duckdb/src/rds_duckdb.cpp) · [内核钩子](src/include/replication/polar_failover_slot.h)

阿里云发布记录在 **2024 年 9 月**把 `rds_duckdb` 列为白名单 AP 加速引擎，目标是在延续应用原有 SQL 的前提下引入列存和向量化执行。**2025 年 9 月**增加专用 DuckDB 分析只读实例，解决主实例跑长报表时的资源争用。**2026 年 9 月**的内核小版本又加入从慢 SQL 收集物理表并批量建立列存的能力，以及更多可用唯一键的增量同步条件。这几次变化把问题依次推进到分析执行、负载隔离和副本接入成本。[RDS PostgreSQL 发布记录](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/rds-pg) · [AliPG 内核版本记录](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/release-notes-for-alipg)

```mermaid
---
config:
  theme: base
  look: classic
  themeVariables:
    fontFamily: '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", Arial, sans-serif'
    primaryColor: '#F8FAFC'
    primaryTextColor: '#0F172A'
    primaryBorderColor: '#CBD5E1'
    lineColor: '#64748B'
    clusterBkg: '#F8FAFC'
    clusterBorder: '#CBD5E1'
    edgeLabelBackground: '#FFFFFF'
  flowchart:
    curve: linear
    nodeSpacing: 32
    rankSpacing: 46
---
flowchart LR
    Client["应用"]
    subgraph Instance["RDS PostgreSQL 实例"]
        Backend["PG 后端<br/>规划钩子"]
        Heap[("PG 行存")]
        Sync["逻辑解码 worker"]
        Engine["连接 worker<br/>DuckDB 执行"]
        Replica[("DuckDB 列存")]
    end

    Client -->|SQL| Backend
    Backend -->|执行或回退| Heap
    Backend -->|SELECT 转发| Engine
    Heap -->|初次 COPY| Engine
    Heap -.->|WAL| Sync
    Sync -.->|写入增量| Engine
    Engine -->|读写文件| Replica

    classDef entry fill:#F8FAFC,stroke:#CBD5E1,color:#334155
    classDef core fill:#EFF6FF,stroke:#93C5FD,color:#1E3A8A
    classDef data fill:#F0FDFA,stroke:#99F6E4,color:#134E4A
    class Client,Sync entry
    class Backend,Engine core
    class Heap,Replica data
```

实线表示 SQL 调用或数据访问，虚线表示异步增量同步。分析结果由连接 worker 发回 PG 后端，再通过 PostgreSQL 协议返回应用。在专用分析实例上，图中的行存由主实例通过物理复制提供，列存转换和分析计算在专用节点运行。[连接 worker](external/rds_duckdb/src/connection_management.cpp) · [分析实例](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/add-a-duckdb-read-only-instance)

### 多个 PostgreSQL 进程怎样共用 DuckDB

**每个预加载扩展的 PostgreSQL 实例注册一个连接 worker，数据库实例按 PG 数据库 OID 在这个 worker 内复用。** 例如两个客户端连到同一个 PG 数据库，分别触发分析查询。它们各自的 PG 后端通过 Unix socket 发请求。连接 worker 为每条已接受的 socket 启动服务线程，由线程持有各自的 `duckdb::Connection`。首次访问某个数据库时，`get_duckdb_database()` 创建 `duckdb::DuckDB` 并放入 `DuckDBDatabaseHash`。第二条连接取回同一个对象，可以并发查询同一份列存数据。另一个 PG 数据库的请求会按它的 OID 打开另一个 DuckDB 对象，两者仍在同一个连接 worker 进程。[worker 注册](external/rds_duckdb/src/rds_duckdb.cpp) · [socket、线程与数据库对象](external/rds_duckdb/src/connection_management.cpp)

预加载还注册复制 launcher，在满足逻辑 WAL 条件时注册 slot worker。Launcher 找到未被消费的 `rds_duckdb` 复制槽后，按数据库及可选分区动态启动同步 worker。设置逻辑 WAL 的写节点上，slot worker 默认每 2 秒记录一份运行中事务快照，加快物理备库取得建逻辑槽所需的一致点。这些进程负责复制与初始化，查询由连接 worker 统一执行。分开后，开启更多分析会话不会按会话增加逻辑复制消费者。[注册入口](external/rds_duckdb/src/rds_duckdb.cpp#L54) · [复制 launcher](external/rds_duckdb/src/replication.cpp#L417) · [slot worker](external/rds_duckdb/src/slot_worker.cpp#L37) · [默认参数](external/rds_duckdb/src/guc.cpp#L466)

- **连接与引擎分开计数。** PG 后端首次转发时建立内部连接。`rds_duckdb.connection_mode` 默认 `session`，连接可跨事务复用，后端退出时清理。`transaction` 模式在事务结束时清理连接。关闭一个会话的连接时，已经缓存的数据库对象仍可为其他会话服务。`worker_threads` 用于设置 DuckDB 自身的执行线程，socket 服务线程有独立的生命周期。[连接参数](external/rds_duckdb/src/guc.cpp) · [连接清理和线程配置](external/rds_duckdb/src/connection_management.cpp)
- **查询和同步共用列存。** 逻辑同步 worker 解码 PG WAL，再把 SQL 或批量写入请求交给连接 worker。主库文件按 `$PGDATA/duckdb/<数据库 OID>/<数据库 OID>` 定位，启用的插件分区文件按需 `ATTACH` 到对应 DuckDB 实例。会话数增加时，读写争用发生在共享的数据与计算资源上。独立分析 RO 则在该节点维护自己的列存文件。[同步调用](external/rds_duckdb/src/replication.cpp) · [数据库路径及 ATTACH](external/rds_duckdb/src/connection_management.cpp)

源码注释明确解释了静态 worker 的选择。计划钩子或函数随时可能提出请求，静态注册避免在这些调用点反复安排动态后台进程。按 OID 复用可写的 DuckDB 对象，则让同步写入与多个读会话在同一个引擎内协调文件和执行资源。由实现可推导的代价是多了 socket 和结果编解码，worker 及其 CPU、内存成为该 PG 节点上转发查询和增量应用的共同依赖。[worker 选择及 socket 通信](external/rds_duckdb/src/connection_management.cpp) · [同步请求](external/rds_duckdb/src/replication.cpp)

本地配置给每个 DuckDB 对象默认设定 `worker_threads=4` 和 `memory_limit=1024MB`，并打开 `scheduler_process_partial`，使执行线程池可推进多个会话的任务，减少长查询长期占用线程的情况。服务线程、引擎并行线程和配置的内存上限要分别观察。多个数据库分别打开引擎时，单个对象的内存配置不能直接当作整个连接 worker 的内存预算。[参数默认值](external/rds_duckdb/src/guc.cpp#L119) · [创建及配置 DuckDB 对象](external/rds_duckdb/src/connection_management.cpp#L1233)

### 列存副本如何建立和更新

1. `create_duckdb_table(regclass)` 为现有行存表建立映射。全量导入时，支持增量同步的表可用逻辑子槽导出快照，将初始数据和后续 WAL 接起来。当前实现由连接 worker 用 libpq 执行 `COPY … TO STDOUT (FORMAT binary)`，内置解析器解码 PostgreSQL 类型，再用 DuckDB Appender 批量写入。提交 `6ee290c456e` 将初始导入从 `postgres_scanner` 替换为此路径。[表创建和导入](external/rds_duckdb/src/interface.cpp) · [二进制解析器](external/rds_duckdb/src/pg_binary_copy.hpp)
2. 同步 worker 从逻辑复制槽消费已提交的变化，将增删改和受支持的 DDL 应用到列存。批量路径先在 DuckDB 侧积累变更，再合并到目标表。增量同步依赖 `wal_level = logical`、可用复制槽及可用键，通常是主键或副本标识索引。对 `REPLICA IDENTITY FULL`，本分支可从有效、可用、立即检查唯一性的索引提取键，要求普通非空键列并排除部分索引和表达式索引。缺少同步条件时，支持的表仍可建立列存并发出告警，元数据标记同步错误，后续可使用手动刷新。[同步及 DDL 重放](external/rds_duckdb/src/replication.cpp) · [索引条件](external/rds_duckdb/src/misc.cpp#L1721) · [表创建接口](external/rds_duckdb/src/interface.cpp#L165)
3. 连接 worker 以数据库 OID 管理 DuckDB 实例，在 PG 数据目录下的 `duckdb/` 保存持久文件。元数据关联源关系、列存位置和同步状态。当前分支支持分区表同步、按条件自动建镜像、全量刷新和槽失效恢复。产品文档以布尔参数 `rds_duckdb.auto_create_duckdb_table` 举例，本地分支使用 `rds_duckdb.auto_create_duckdb_table_mode` 的 `none / record / all`。[文件布局](external/rds_duckdb/src/connection_management.cpp) · [元数据](external/rds_duckdb/src/metadata_management.cpp) · [本地参数](external/rds_duckdb/src/guc.cpp) · [产品参数](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/use-the-rds-duckdb-extension/)

本仓构建配置显式列出 `json`、`icu`、`tpch` 和 `tpcds`。连接 worker 打开数据库时加载 `icu`，供已支持的排序规则使用。PG 用户的日常入口是镜像管理函数和分析查询转发。[DuckDB 构建配置](external/rds_duckdb/Makefile) · [扩展加载](external/rds_duckdb/src/connection_management.cpp)

### 一条查询怎样进入 DuckDB

开启 `rds_duckdb.execution` 或使用语句 Hint 后，PG 先解析和改写 SQL，规划钩子检查普通 `SELECT` 引用表的列存映射和同步状态，并比较原生计划的估算成本与 `plan_cost_threshold`。符合条件时，扩展把原始 SQL 或按需反解析的 SQL 交给连接 worker，由 DuckDB 重新规划整条查询。PG 计划显示 `Custom Scan (DuckDBScan)`，保留原查询的权限检查，执行时把 DuckDB 数据块转换成 PG 元组。对于支持的分区查询，PG 的分区裁剪结果可用于生成 DuckDB 扫描 SQL。[规划钩子](external/rds_duckdb/src/hook.cpp) · [SQL 改写与计划](external/rds_duckdb/src/duckdb_planner.cpp) · [结果转换](external/rds_duckdb/src/duckdb_node.cpp)

成本阈值缺省为 `0`，符合其他条件的语句可以尝试转发。设为正值时，比较的是 PG 原生计划的 `total_cost`，用来筛掉开销较小、直接由 PG 执行更合适的查询。[阈值比较](external/rds_duckdb/src/hook.cpp#L229) · [阈值默认值](external/rds_duckdb/src/guc.cpp#L333)

副本是异步维护的。`wait_sync_timeout` 默认 `-1`，跳过位点检查。`0` 立即比较，正数允许按毫秒等待相关槽的 LSN。缺少合格副本、准备计划失败或等待超时时，可按配置回退行存。已进入 `DuckDBScan` 的运行时异常，在本地代码中清理扫描状态后向上传递。RLS 的查询改写、视图、分区、类型和 Collation 均有各自的支持条件。[同步位点检查](external/rds_duckdb/src/misc.cpp) · [参数默认值](external/rds_duckdb/src/guc.cpp) · [规划回退](external/rds_duckdb/src/hook.cpp) · [执行异常处理](external/rds_duckdb/src/duckdb_node.cpp)

在已预加载并启用扩展的 RDS PostgreSQL 主实例上，假设 `public.orders` 有主键 `id` 和分析列 `customer_id`、`amount`，可用以下语句创建镜像并查看计划。大表初始同步期间仍可能选用 PG 计划。[主实例启用](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/enable-ap-acceleration-for-the-master-instance) · [执行确认](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/use-the-rds-duckdb-extension/)

```sql
CREATE EXTENSION IF NOT EXISTS rds_duckdb;
SELECT rds_duckdb.create_duckdb_table('public.orders');
SELECT sync_table, sync_status_description
FROM rds_duckdb.duckdb_sync_stat;

/*+ set(rds_duckdb.execution on) */
EXPLAIN SELECT customer_id, sum(amount)
FROM public.orders
GROUP BY customer_id;
```

本地 `1.5.1.3` 新增 `create_duckdb_tables_from_sql(sql, workers_limit)`。它解析 `SELECT`、收集引用且缺少副本的关系，再批量建镜像。现有 `refresh_duckdb_table`、`refresh_all_duckdb_tables` 和 `refresh_status` 提供刷新与观测入口。主实例部署共用计算资源，专用分析只读实例提供独立计算节点。产品支持范围取决于 RDS 的大版本、小版本和实例类型。[1.5.1.3 升级脚本](external/rds_duckdb/src/rds_duckdb--1.5.1.2--1.5.1.3.sql) · [SQL 回归覆盖](external/rds_duckdb/sql/create_from_sql.sql) · [RDS 部署模式](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/duckdb-analytics-acceleration/)

## 三、pg_duckdb 把 DuckDB 执行能力接入 PostgreSQL

`pg_duckdb` 由 MotherDuck、Hydra 和 DuckDB Labs 于 2024 年公开合作，2025 年发布 `v1.0.0`。截至核对日，GitHub 最新正式发布为 2026 年 11 月 23 日的 `v1.2.2`，内嵌 DuckDB `v2.0.1`。它以 PostgreSQL 作为连接和 SQL 入口，使分析查询可在同一条语句中访问 PG 表与外部文件，也可以显式调用 DuckDB SQL。[项目起源](https://motherduck.com/blog/pg_duckdb-postgresql-extension-for-duckdb-motherduck/) · [v1.0.0 发布](https://github.com/duckdb/pg_duckdb/releases/tag/v1.0.0) · [v1.2.2 发布](https://github.com/duckdb/pg_duckdb/releases/tag/v1.2.2)

最初要解决的是应用数据已经在 PostgreSQL 中，而报表与外部文件联查又依赖另一套分析引擎。2024 年 10 月的 Beta 已展示使用 DuckDB 扫描当前 PG 数据及对象存储。把 DuckDB 放进 PostgreSQL 后端后，客户端可以保留 PG 协议，扫描本库 PG 表时可沿用当前事务快照，也能选用 MotherDuck 处理已放到云端的数据。这个选择省去为本库数据预建镜像的步骤，查询时需要承担从 PG 读取和转换行数据的开销。[MotherDuck 项目介绍](https://motherduck.com/blog/pg_duckdb-postgresql-extension-for-duckdb-motherduck/) · [Beta 公告](https://motherduck.com/blog/pgduckdb-beta-release-duckdb-postgres/) · [PG 表读取实现](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/scan/postgres_table_reader.cpp)

- **路由与执行。** PG 执行语法分析、语义解析和规则改写。规划钩子识别 DuckDB 表和 DuckDB 专用函数，在满足条件时从 PG 查询树生成 DuckDB SQL 并包装为 Custom Scan。仅引用普通 PG 表的查询默认由 PG 处理，可用 `duckdb.force_execution = true` 尝试 DuckDB。结果从 DuckDB 的数据块转回 PG 元组。[规划钩子](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/pgduckdb_hooks.cpp) · [计划包装](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/pgduckdb_planner.cpp)
- **扫描 PG 表。** DuckDB 通过进程内适配器解析当前库的 PG 关系，读取当前 PostgreSQL 快照。可翻译的过滤与列投影交给内部 PG 扫描，扫描结果转换为 DuckDB 向量。查询开销包含 PG 读取和转换。它与 RDS 的主要差异是数据在查询时读取，RDS 路径在查询前已维护分析副本。[扫描实现](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/scan/postgres_scan.cpp) · [PG 快照与读取](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/scan/postgres_table_reader.cpp)
- **DuckDB 表和文件。** `CREATE TEMP TABLE … USING duckdb` 可建会话级 DuckDB 内存表。此版本的持久 `USING duckdb` 表需要 MotherDuck 配置。`read_parquet`、`read_csv`、`read_json` 读文件，动态列用 `r['列名']`。`duckdb.query()` 可接收 `PIVOT` 等 DuckDB 特有语句。`httpfs`、`json` 随扩展提供，Iceberg、Delta、Azure 等按版本安装和授权。[建表实现](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/pgduckdb_ddl.cpp#L1362-L1452) · [查询语法](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/docs/gotchas_and_syntax.md) · [DuckDB 扩展支持](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/docs/extensions.md)
- **写入与权限。** 默认以不同事务分别写 PG 表和 DuckDB 表。部分 `INSERT INTO PG表 SELECT …` 可使用 DuckDB 供数，PG 的 `ModifyTable` 负责写入。需要核对实际角色、文件访问权限、类型转换及 SQL 兼容性。部署使用预加载和 `CREATE EXTENSION pg_duckdb`，项目提供容器和按 PG 主版本构建的软件包。[混合执行计划](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/pgduckdb_planner.cpp#L623-L655) · [事务行为](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/docs/transactions.md) · [部署与配置](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/README.md)

例如，已启用扩展和本地文件读取权限的 PostgreSQL 会话可直接把客户表与 Parquet 联查。[上游联查示例](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/docs/gotchas_and_syntax.md#hybrid-queries-joining-postgresql-and-external-data)

```sql
SELECT c.id, sum(o['amount'])
FROM public.customers AS c
JOIN read_parquet('/data/orders.parquet') AS o ON c.id = o['customer_id']
GROUP BY c.id;
```

## 四、pg_mooncake 把 PostgreSQL 数据同步成 Iceberg 镜像

Mooncake Labs 上游 `v0.3` 于 2026 年 11 月 29 日发布，扩展版本为 `0.3.0`。这是首次正式发布基于 Moonlink 的架构。应用写 PostgreSQL 原表，`CALL mooncake.create_table('orders_iceberg', 'orders')` 注册另一个关系作为镜像。Moonlink worker 使用初次全量复制和 PG 逻辑复制持续维护镜像，确认到复制槽的 LSN 对应已经在 Iceberg 持久化的进度。[发布与迁移说明](https://github.com/Mooncake-Labs/pg_mooncake/pull/207) · [v0.3 发布](https://github.com/Mooncake-Labs/pg_mooncake/releases/tag/v0.3) · [配置和 SQL](https://github.com/Mooncake-Labs/pg_mooncake/blob/v0.3/README.md)

读镜像名时，PostgreSQL 的 Mooncake table AM 提供关系入口，依赖的 `pg_duckdb` 分支负责路由 PostgreSQL SQL，DuckDB 侧的 `mooncake` 扫描扩展通过本地 RPC 获取扫描清单，读取 Parquet 和删除信息。上游该版本固定 Mooncake Labs 的 `pg_duckdb v1.0.0-mooncake.1` 和 DuckDB `v1.4.1`，默认把镜像放在 `$PGDATA/pg_mooncake/`，文件系统版 Iceberg 是该发行版的持久化路径。读取会等待同一会话的上一次提交被应用，其他会话受复制延迟影响。[v0.3 架构](https://github.com/Mooncake-Labs/pg_mooncake/blob/v0.3/docs/ARCHITECTURE.md) · [DuckDB 扫描扩展](https://duckdb.org/community_extensions/extensions/mooncake)

与 RDS 副本相比，Mooncake 以独立镜像名和 Iceberg/Parquet 表达列存目标，RDS 则以源表名查询 DuckDB 原生副本。Mooncake v0.3 对源表结构变化、主备、类型和镜像读取权限有较严格的限制，镜像访问依赖受信角色，镜像自身的 `GRANT SELECT` 不能充当行或表级隔离。镜像与复制槽状态可用 `mooncake.list_tables()` 和 `pg_replication_slots` 观察。[v0.3 运行限制](https://github.com/Mooncake-Labs/pg_mooncake/blob/v0.3/README.md#security) · [变更记录](https://github.com/Mooncake-Labs/pg_mooncake/blob/v0.3/CHANGELOG.md)

历史上的 `0.1.x` 用 `CREATE TABLE … USING columnstore` 创建可直接写入的列存主数据表，持久化采用 Parquet 和 Delta Lake。`0.3` 改为以原生 PG 表为主数据并同步到 Iceberg，迁移需要先导出旧表数据。Pigsty 的 PGSTY 分支有独立的发布和依赖矩阵。2025 年 10 月 1 日 Databricks 公布收购 Mooncake Labs。2026 年 12 月 1 日 Neon 宣布其托管环境对 `pg_mooncake` 和 `pg_duckdb` 停止新安装，存量安装可继续使用，GitHub 项目继续接受社区贡献。[历史版本](https://github.com/Mooncake-Labs/pg_mooncake/releases/tag/v0.1.2) · [Pigsty 分支](https://github.com/pgsty/pg_mooncake/releases) · [Databricks 收购公告](https://www.databricks.com/blog/mooncake-labs-joins-databricks-accelerate-vision-lakebase) · [Neon 托管变更](https://neon.com/blog/pg-mooncake-is-gone-long-live-mooncake)

## 五、GitHub 上的 DuckDB 插件生态

PostgreSQL 扩展通过 `CREATE EXTENSION` 提供 PG 函数、外表或存储接口。DuckDB 扩展通过 `INSTALL`、`LOAD` 或自动加载进入 DuckDB。DuckDB Core 仓分发官方维护和部分第三方维护的扩展，Community 仓分发第三方项目。官方目录还列出专业领域扩展及其版本、平台信息，社区仓库保留旧版扩展的构建清单。[Core 目录](https://duckdb.org/docs/extensions/official_extensions) · [Community 目录](https://duckdb.org/community_extensions/list_of_extensions) · [社区构建清单](https://github.com/duckdb/community-extensions)

DuckDB 在 2024 年 7 月推出 Community Extensions 集中分发，让作者提交构建清单，由社区仓库按支持的平台构建、签名并分发。核心可以保持较少依赖，第三方连接器和领域算法可独立发布。签名验证的是构建来源。选用时以具体 DuckDB 版本、宿主提供的扩展白名单以及所需读写能力为准。例如独立 DuckDB 可以安装的连接器，能否在 `pg_duckdb` 或云服务里加载，要查各自的内嵌版本和支持清单。[社区扩展发布背景](https://duckdb.org/2024/07/05/community-extensions) · [扩展分发机制](https://duckdb.org/docs/current/extensions/overview) · [pg_duckdb 扩展范围](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/docs/extensions.md)

### 数据库与服务连接

| 项目 | 原理和入口 | 解决的问题及区别 |
| --- | --- | --- |
| `postgres`，别名 `postgres_scanner` | DuckDB 以 `ATTACH … (TYPE postgres)` 和 libpq 挂载运行中的 PG。可通过二进制 COPY 读取，并支持指定只读 | DuckDB 联查 PG、文件及其他数据源，也可按权限写回。DuckDB 发起连接，方向与 `pg_duckdb` 相反。读取按查询发起，CDC 需要另一个组件。[GitHub](https://github.com/duckdb/duckdb-postgres) · [接口](https://duckdb.org/docs/current/core_extensions/postgres/overview) |
| `sqlite`，别名 `sqlite_scanner` | DuckDB 直接打开 SQLite 文件，适配动态类型，提供读写 | 用向量化 SQL 分析或转换 SQLite 数据，入口是文件。[GitHub](https://github.com/duckdb/duckdb-sqlite) |
| `odbc` / `adbc_scanner` | 分别用 ODBC 驱动或 Arrow ADBC 驱动访问外部数据库，接收其查询结果 | 适合已有驱动但缺少专用连接扩展的源。ODBC 依赖驱动与 DSN，ADBC 侧重 Arrow 列式传输。[ODBC](https://github.com/duckdb/odbc-scanner) · [ADBC](https://duckdb.org/community_extensions/extensions/adbc_scanner) |
| `airport` | DuckDB 客户端通过 Arrow Flight 接收远端列式数据，读写能力取决于服务端 | 连接 Arrow Flight 数据服务。`duckflight` 提供互补的服务端入口。[Airport](https://duckdb.org/community_extensions/extensions/airport) |
| `quack` / `duckflight` | Quack 为 DuckDB 之间提供 HTTP 上的远程协议和原生序列化。duckflight 使 DuckDB 提供 PostgreSQL wire 与 Arrow Flight SQL 监听 | Quack 面向 DuckDB 客户端共享服务端实例。duckflight 面向 psql、BI 或 Flight SQL 客户端，SQL 仍由 DuckDB 执行。[Quack 协议](https://duckdb.org/docs/2.0/quack/overview) · [duckflight GitHub](https://github.com/sidequery/duckflight-extension) |
| `pgvfs` | 用 PostgreSQL 保存虚拟文件的内容，通过 `pgvfs://` 暴露文件接口，也可用 `pgdb://` 存整个 DuckDB 文件 | 需要借用 PG 做持久化时提供存储层接入。PG 业务表联查由 `postgres` 连接器处理。[pgvfs](https://duckdb.org/community_extensions/extensions/pgvfs) |
| `motherduck`，别名 `md` | DuckDB Core 分发的第三方连接扩展，连接 MotherDuck 托管分析服务。PG 端可经 `pg_duckdb` 配置云库并映射对象 | 团队共享云端数据与计算。云表的读写取决于 token。PG 表入云可显式 CTAS，后台对象映射用于同步元数据。[Core 目录](https://duckdb.org/docs/extensions/official_extensions) · [PG 配置](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/docs/motherduck.md) |

### 文件、对象存储与开放湖表

**文件格式**规定文件如何编码。**表格式**还维护快照、文件清单和行变更语义。**Catalog**提供命名、发现、权限或表提交接口。同一张湖表可以组合使用对象存储 I/O、Parquet 解码和表格式扩展。

| 项目 | 原理 | 解决的问题及区别 |
| --- | --- | --- |
| `httpfs` / `azure` | 暴露底层文件读写。普通 HTTP(S) 支持读取，S3 兼容接口支持读写与 glob，Azure 扩展连接 Azure Blob | 让文件扫描访问对象存储。远程路径、认证和上传是这一层的职责。[httpfs](https://duckdb.org/docs/stable/core_extensions/httpfs/overview) · [Azure](https://duckdb.org/docs/stable/core_extensions/azure) |
| `parquet` / `json` / `avro` / `excel` | 各自提供对应文件的解析或转换。`read_parquet` 可跳过无关列和行组，`COPY TO` 可写 Parquet | 直接查询和交换数据文件。Parquet 针对列式扫描，JSON 面向半结构化文本，Avro 与 Excel 分别接流式交换文件和表格来源。[Parquet](https://duckdb.org/docs/stable/data/parquet/overview) · [Core 格式扩展](https://duckdb.org/docs/extensions/official_extensions) |
| `iceberg` | 解析 Iceberg 元数据、manifest、数据和删除文件。路径 `iceberg_scan` 用于读取，通过支持的 REST Catalog 提交变更 | 面向采用 Iceberg 的多引擎湖表。DuckDB 2.0 的 REST 路径可做行级增删改及 `MERGE`，部分 DDL 与特殊表特性有约束。[Iceberg 读法](https://duckdb.org/docs/2.0/core_extensions/iceberg/overview) · [Iceberg 写法](https://duckdb.org/docs/2.0/core_extensions/iceberg/writing_to_iceberg) |
| `delta` | Delta Kernel 按日志和快照找到 Parquet 数据文件 | 连接 Delta 表和时间版本。DuckDB 2.0 支持读取，写入范围为建表与追加。[Delta 2.0](https://duckdb.org/docs/2.0/core_extensions/delta) |
| `ducklake` | DuckLake 把表目录和快照存到 SQL 数据库，主要数据存 Parquet。PG 可作为目录库，小变更也可内联到目录 | 以数据库事务管理湖表、支持行级变更和时间旅行。与 Iceberg 的 manifest 或 Delta 的日志目录相比，元数据模型是关系表。[DuckLake 架构](https://ducklake.select/docs/stable/duckdb/introduction) · [目录内联](https://ducklake.select/docs/stable/duckdb/advanced_features/data_inlining) |
| `lance` / `vortex` | Lance 提供 Lance 表的读写集成，面向向量与多模态。Vortex 提供自身列式文件和压缩编码的读写 | 扩展 DuckDB 能读写的分析数据。二者由不同团队维护，属于文件或表存储能力。[Lance](https://duckdb.org/docs/current/core_extensions/lance) · [Vortex](https://duckdb.org/docs/current/core_extensions/vortex) |
| `paimon` | 社区扩展用 paimon-cpp 解析 Paimon 快照、进行投影和谓词下推，可挂入文件系统或 REST Catalog | 查询 Flink/Spark 等生成的流批湖表。当前扩展的远程对象存储目录为只读，本地目录支持创建追加型表和插入。[Paimon 扩展](https://duckdb.org/community_extensions/extensions/paimon) |
| `unity_catalog` | 将 Unity Catalog 暴露为 DuckDB 可访问的目录，结合 Delta 等表格式找到数据 | 为独立 DuckDB 客户端提供目录连接。Databricks 托管服务中的 Lakebase 和 Lakehouse//RT 有另外的执行和存储路径。[Unity Catalog 扩展](https://duckdb.org/docs/2.0/core_extensions/unity_catalog) |

### PostgreSQL 中的外表、湖表与 CDC

| GitHub 项目 | 原理 | 解决的问题及区别 |
| --- | --- | --- |
| `alitrack/duckdb_fdw` | 通过 DuckDB C API 将 DuckDB 表或视图映射为 PG 外表，支持过滤和 LIMIT 等下推 | 给 PG 应用访问独立 DuckDB 数据的外表接口。可写外表支持 `INSERT`，两个引擎各自管理事务。[仓库](https://github.com/alitrack/duckdb_fdw) |
| Supabase Wrappers DuckDB FDW | 将 DuckDB、MotherDuck 或配置的湖数据包装为 PG 外表 | 以 Supabase 的外表接口做联查。当前实现提供只读访问，能力和 alitrack 项目各自演进。[源码](https://github.com/supabase/wrappers) · [DuckDB FDW 文档](https://supabase.com/docs/guides/database/extensions/wrappers/duckdb) |
| ParadeDB `pg_analytics`，原 `pg_lakehouse` | FDW 声明外部文件或开放表，执行钩子把分析推给嵌入的 DuckDB | 给 PG 增加对象存储 Parquet、Delta 和 Iceberg 的查询。仓库于 2025 年 3 月 19 日归档，适合作为历史实现参考。[仓库](https://github.com/paradedb/pg_analytics) |
| Snowflake Labs `pg_lake`，源于 Crunchy Data | PG 管理托管 Iceberg 表、DDL 和事务，Unix socket 上独立 `pgduck_server` 运行 DuckDB，数据及 Iceberg 元数据存对象存储 | 从 PG 直接创建和读写湖表，也支持文件外表和 COPY。托管表支持 `INSERT/UPDATE/DELETE`，`MERGE` 受当前 PG 集成限制。它适合直接管理湖表，Mooncake 的入口侧重镜像已有 PG 表。[GitHub](https://github.com/Snowflake-Labs/pg_lake) · [架构](https://snowflake-labs.github.io/pg_lake/concepts.html) · [DML](https://snowflake-labs.github.io/pg_lake/iceberg-modifying.html) |
| Relyt `pg_ducklake` | 通过自包含的 `libpgduckdb` 与 `USING ducklake` 接入 DuckLake，PG 保存目录，主要数据落 Parquet | PG SQL 可直接创建和读写 DuckLake 表，并使用版本快照。v1.0 将执行依赖做成自包含，表格式与 `pg_lake` 的 Iceberg 路径不同。[GitHub](https://github.com/relytcloud/pg_ducklake) · [v1.0 架构](https://pgducklake.select/blog/releasing-v1/) |
| Relyt `pg_duckpipe` | 读取 PG 逻辑变更并增量应用到 DuckLake 表 | 给 `pg_ducklake` 补上行存到湖表的持续同步。与 Moonlink 的主要区别是目标表格式和消费链路。[GitHub](https://github.com/relytcloud/pg_duckpipe) |
| Crunchy Data `pg_parquet` | 在 PG `COPY` 中加入 Parquet 编解码和对象存储访问 | 解决 PG 与 Parquet 的批量交换，SQL 仍按 PostgreSQL 的执行路径运行。[GitHub](https://github.com/CrunchyData/pg_parquet) |

DuckDB 社区另有 `ducklake_cdc`，从 DuckLake 发布 DML 和 DDL 变化并记录消费进度，方向与把 PG WAL 写入 DuckLake 的 `pg_duckpipe` 相反。`tributary` 让 DuckDB 与 Kafka 交互，解决消息流的读取和交付。功能型扩展中，`spatial` 增加空间类型与地理函数，`vss` 提供基于 HNSW 的近似向量搜索，`fts` 增加全文索引，`icu` 支撑排序规则和时间类型语义。它们扩展 DuckDB 的算子或数据入口，部署和二进制兼容性随 DuckDB 与宿主版本变化。[ducklake_cdc](https://duckdb.org/community_extensions/extensions/ducklake_cdc) · [tributary](https://duckdb.org/community_extensions/extensions/tributary) · [Core 目录](https://duckdb.org/docs/extensions/official_extensions)

## 六、Lakebase 的来源、架构和各厂商做法

**先有湖仓，再有面向应用的 Lakebase。** Databricks 等作者在 CIDR 2021 的 Lakehouse 论文中解释了两层架构的成本。企业通常在对象存储留原始数据，又在数仓维护用于分析的一份副本，两端要持续同步，机器学习还可能需要再读回文件。Lakehouse 借助开放数据文件、事务元数据和查询引擎，让分析和机器学习共享可治理的数据。2025 年公开的 Databricks Lakebase 把这个思路延伸到在线应用，让短事务、主键访问和在线写回有 PostgreSQL 入口，后续 LTAP 再将事务存储和独立分析计算接在一起。[Lakehouse 论文](https://people.eecs.berkeley.edu/~matei/papers/2021/cidr_lakehouse.pdf) · [Lakebase 预览](https://www.databricks.com/blog/announcing-lakebase-public-preview) · [LTAP 设计](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview)

### Databricks Lakebase 与 Neon

Databricks 将 Lakebase 定位为与湖仓集成的 **托管 PostgreSQL 事务数据库**。应用和 Agent 可用低延迟 SQL 保存订单、会话、工作流和配置，也可在线读取已加工的湖仓数据。核心问题是如何在事务端提供快速建库、弹性和隔离环境，同时让经常变化的业务数据可用于分析。[Lakebase 发布说明](https://www.databricks.com/blog/announcing-lakebase-public-preview)

| 时间 | 事件 |
| --- | --- |
| 2025 年 5 月 | Databricks 公布收购 Neon 的计划，Neon 官方记录其于同月加入 Databricks。Neon 的存算分离和写时复制分支构成 Lakebase 的技术基础。[收购公告](https://www.databricks.com/company/newsroom/press-releases/databricks-agrees-acquire-neon-help-developers-deliver-ai-systems) · [Neon 历史](https://neon.com/about-us) |
| 2025 年 6 月 11 日 | Lakebase Public Preview，公开展示 Serverless Postgres、分支与湖仓集成。[预览公告](https://www.databricks.com/blog/announcing-lakebase-public-preview) |
| 2025 年 10 月 1 日 | Databricks 宣布 Mooncake Labs 加入，推进 PostgreSQL 业务数据与湖仓分析的整合。[收购说明](https://www.databricks.com/blog/mooncake-labs-joins-databricks-accelerate-vision-lakebase) |
| 2026 年 1 月 22 日及后续 | AWS 发行说明记录 1 月 22 日 GA，官方博客于 2 月 3 日对外宣布。Azure 和 Google Cloud 随后分别发布 GA 公告。[AWS 发行说明](https://docs.databricks.com/aws/en/release-notes/lakebase) · [GA 公告](https://www.databricks.com/blog/databricks-lakebase-generally-available) · [Azure](https://www.databricks.com/blog/azure-databricks-lakebase-generally-available) · [Google Cloud](https://www.databricks.com/blog/lakebase-postgres-now-generally-available-google-cloud) |
| 2026 年 6 月 16 日 | 公布 LTAP（Lake Transactional/Analytical Processing），以统一的存储层连接 PostgreSQL 事务与独立分析引擎。各子能力分阶段发布。[LTAP 公告](https://www.databricks.com/company/newsroom/press-releases/databricks-launches-ltap-first-lake-transactionalanalytical) · [能力状态](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) |
| 2026 年 8 月 11 日 | Electric 加入 Databricks。其 PGlite 把 PostgreSQL 放进 Agent 沙箱，Electric 的同步组件连接本地上下文与中央 Lakebase。[Electric 公告](https://www.databricks.com/blog/electric-joins-databricks-bring-wasm-postgres-ai-agent-sandboxes) |

**事务存储。** PostgreSQL 计算节点处理 SQL 和事务，把 WAL 发给跨可用区的 Safekeeper，以多数派持久化提交。Pageserver 消费 WAL、物化页面，并按所需 LSN 提供页面。持久数据落对象存储，计算节点可独立扩缩或在闲置时缩到零。分支从当前或历史位置派生，最初共享父分支数据，修改按写时复制独立保存，适合并行测试和 Agent 隔离环境。[Lakebase 架构](https://docs.databricks.com/aws/en/oltp/projects/architecture) · [存储职责](https://docs.databricks.com/aws/en/oltp/projects/storage-architecture)

**LTAP 的分析读取。** 按 Databricks 的架构和查询文档，存储层将行数据转码为 Parquet，PG 页面和索引继续服务点查。Unity Catalog 解析表名并校验权限，Lakehouse//RT 向 Lakebase 主计算请求事务一致快照的元数据，包含标记读取位置的 LSN。独立分析引擎扫描已物化的列存，从 Pageserver 合入尚未物化的近期变更，按 PG MVCC 规则判断行可见性。每条 RT 查询对其引用的 Lakebase 表使用一个 Read Committed 快照。这个分工将大扫描移出 PG 计算节点，保留 PG 页面、列式文件和缓存等按需物理表示。[LTAP 数据路径](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) · [RT 快照与权限](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt)

| 路径 | 如何取数 | 解决的问题与边界 |
| --- | --- | --- |
| Lakehouse → Lakebase Synced Tables | Lakeflow 将 Unity Catalog 源表发布为 Lakebase 的托管副本，按快照、触发或持续方式刷新。创建时可启用 LTAP Direct Writes，让初次装载和快照模式的全量刷新直接写入后台存储，减轻在线计算端的批写负载 | 给应用提供 PG 上的低延迟在线查询，比如推荐特征。持续模式的文档最短配置间隔为 15 秒，实际新鲜度由管道进度决定。Databricks 建议应用按只读数据使用。[Synced Tables、Direct Writes 与同步模式](https://docs.databricks.com/aws/en/oltp/projects/sync-tables) |
| Lakebase → Lakehouse//RT | 独立分析计算直接读 Lakebase 存储及查询快照 | 分析查询可看到查询开始前已提交的 PG 数据。当前为 Beta、只读，受支持的 PG 版本、对象、权限和类型有范围，SQL 使用 Databricks 语义。[RT 使用和限制](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| Lakebase → Delta 变更流 | Change Data Feed 把 PG 行级变更发布为受管理的 Delta 历史表 | 供审计、流式消费和下游处理。当前为 Public Preview，与 RT 读取表当前状态的语义不同。[Lakebase CDF](https://docs.databricks.com/aws/en/oltp/projects/lakebase-cdf) |
| Lakehouse → Lakebase 联邦查询 | 普通 SQL warehouse 可通过注册目录把读取交给 Lakebase 计算 | 以湖仓 SQL 联查为入口，查询负载会使用 PG 算力。RT 路径适合需要独立分析计算的情况。[查询路径对比](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |

RT 的统一治理有具体适用范围。当前文档支持 PG 16、17、18 上符合条件的常规表、单个分区及已填充的物化视图。含 `jsonb`、数组或 `vector` 等未支持类型的表，以及启用 PG 行级安全或列级授权的表，RT 查询会报错。按目录配置的 Unity Catalog ABAC 策略有其独立生效路径。Synced Tables 作为 PG 侧的外表，若要在湖仓上分析，直接读取其 Unity Catalog 源表。[RT 权限、类型和对象限制](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt)

Mooncake 的外置 CDC 镜像走的是同步路线，可用作对照。Mooncake 团队加入 Databricks 后的复盘将早期问题归结为两项约束。托管 PG 往往限制自行安装扩展，交易应用希望延续 PG 原生事务和约束。用 Moonlink 做外置 CDC 能保留交易入口，但在反复改写少量热行的测试里，团队观察到摄取、索引查找和压实的工作被放大。团队在复盘中把这个经历列为转向 LTAP 存储层转码的设计背景。[Mooncake 团队复盘](https://neon.com/blog/pg-mooncake-is-gone-long-live-mooncake)

### 为什么 Lakebase 常搭配 Serverless PostgreSQL

Databricks 要补的是**湖仓旁的在线事务层**。例如 Agent 在执行过程中高频写入状态、权限和队列，在线服务按主键读取结果，后台还要把新数据和历史湖表一起分析。选择 PostgreSQL 能复用 SQL、事务语义、驱动、ORM 和扩展。选择 Neon 的存算分离，则让持久数据独立于运行查询的计算节点，为在线库按需启动、分支和恢复提供基础。[Lakebase 首发](https://www.databricks.com/blog/announcing-lakebase-public-preview) · [Lakebase 存算架构](https://docs.databricks.com/aws/en/oltp/projects/architecture)

| 能力 | 为什么需要 | 依赖与成本 |
| --- | --- | --- |
| 运行中自动扩缩容 | 让一个活跃库的 CPU、内存跟上业务或 Agent 并发的波峰，负载回落时降低计算费用 | 按设定范围改变计算规格。数据库写入仍受主写节点、事务冲突和存储吞吐约束。[Autoscaling](https://docs.databricks.com/aws/en/oltp/projects/autoscaling) |
| 闲置缩到零 | 测试环境、短期 Agent 任务和预览分支可能很多，同时活跃的仅占一部分 | 合格的计算可按空闲时间暂停，持久数据继续保留。AWS 文档给出的空闲触发范围为 60 秒至 7 天，默认 24 小时，这是暂停计时。下一次连接触发唤醒，冷启动和缓存回温另行影响首批请求。[Scale to zero](https://docs.databricks.com/aws/en/oltp/projects/scale-to-zero) |
| 可写分支与按时间恢复 | 测试迁移、回放故障或让多个 Agent 并行改数据时，需要接近真实的数据和隔离的写入环境 | 版本化存储允许从同一历史点创建写时复制分支，只有新变化占用增量空间。每个分支有自己的计算、权限和生命周期，历史保留也有成本。[Core concepts](https://docs.databricks.com/aws/en/oltp/projects/core-concepts) |
| 独立分析计算 | 业务请求追求短而稳定的延迟，长时间扫描会消耗 CPU、内存和 I/O | LTAP 通过独立的分析计算读事务存储的分析表示和一致快照。它还需要列式布局、可见性和授权机制，得益于存储层集成。[LTAP 架构](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) |


所以自动扩容只回答「活跃时给多少算力」。Lakebase 还要回答「从哪里启动」「闲置时保留什么」和「其他引擎怎样读」。Databricks 早期提供手工调规格的 Lakebase Provisioned，2026 年 7 月完成迁移到新平台。现平台仍可选固定规格，也可关闭缩到零，适合需要持续在线的计算。Lakebase 这个名字在几家指向不同：Databricks 指 PG 事务库，火山 AIDAP 指分析表同步，腾讯 Nexa 指多类型数据统一服务。[Provisioned 迁移](https://docs.databricks.com/aws/en/oltp/instances) · [计算配置](https://docs.databricks.com/aws/en/oltp/projects/manage-computes) · [腾讯 Nexa](https://cloud.tencent.com/document/product/1845/139495)

### LTAP、HTAP 和相近概念

**OLTP** 处理交易、约束和短事务，**OLAP** 处理扫描、聚合和分析查询。`HTAP` 描述一套系统同时服务这两类负载的目标。`LTAP` 是 Databricks 2026 年用于其湖上事务与分析架构的名称，具体机制是从同一个逻辑数据集取得事务一致的分析视图。比较方案时，可以问三件事。业务写入由哪一侧提交，查询读取同一存储、派生副本还是远端服务，查询可见性由哪个快照或同步位点决定。[Databricks LTAP](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview)

| 概念 | 解决的问题与常见实现 | 查询所见的数据 |
| --- | --- | --- |
| HTAP | 同时支撑事务写入和分析。常见做法是行存加派生列存，适合在业务库语义内加速分析 | 往往读取列存的已应用位点。可以按产品配置等待同步，或者回退到行存。 |
| Lakehouse，湖仓一体 | 在对象存储和开放文件的基础上，增加事务表格式、目录与治理，供批处理、流处理及多个计算引擎访问 | 读湖表已经提交的快照。业务数据库的写入何时可见，取决于数据如何进入该表。[Lakehouse](https://docs.databricks.com/aws/en/lakehouse/) · [Iceberg 快照](https://iceberg.apache.org/docs/latest/reliability/) |
| LTAP | Lakebase 用 PostgreSQL 服务事务，Lakehouse//RT 以独立算力读同一逻辑数据的列式表示，合入近期未物化变更 | 在当前 Beta 路径中，按 PG 提供的快照和 MVCC 判断可见性。它可以和单独的变更订阅、反向同步共存。[LTAP 架构](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) · [实时查询](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| CDC 与 Zero-ETL | CDC 捕获增删改。Zero-ETL 是用户由平台托管数据集成的用法。例如 Aurora → Redshift，平台负责初始装载与继续复制 | 读目标服务已应用的副本。同步延迟、DDL 范围和补数仍取决于集成方案。[Aurora Zero-ETL](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/zero-etl.html) |
| 反向 ETL | 把湖仓产出的特征、名单或指标物化到在线服务，用于低延迟点查 | 目标里的同步表按刷新策略更新。例如 Unity Catalog → Lakebase Synced Tables。[Synced Tables](https://docs.databricks.com/aws/en/oltp/projects/sync-tables) |
| 联邦查询和数据共享 | 联邦查询以外表或 connector 查询数据所在系统。数据共享通过权限或共享协议给消费者开放已发布数据集 | 联邦常开销在远端计算和网络，数据共享以已授权的发布版本为准。跨源可见性取决于各源快照与执行路径。[联邦查询](https://docs.databricks.com/aws/en/query-federation/database-federation) · [Delta Sharing](https://delta.io/sharing/) |

### 字节跳动与火山引擎

**火山引擎 AIDAP Lakebase** 是 AI 原生数据库管理平台上的一个引擎，官方文档标为邀测。写请求在 PostgreSQL 的业务库提交。用户通过 Catalog 选择源表生成有独立名称的分析表，系统把它存入数据湖，之后持续把业务表变更同步过去。Catalog 按 Workspace、分支、数据库、数据湖和表组织这些资产。用户可关闭同步并选择保留或清理分析表。这条路径将分析表及同步运维交给平台，也让两端的数据可见性经过同步环节。Databricks 的 RT 则由查询端读取事务存储的当前快照。[产品总览](https://docs.volcengine.com/docs/aidap/what-is-the-ai-native-database-platform?lang=zh) · [目录与数据湖概念](https://docs.volcengine.com/docs/aidap/Common_concepts?lang=en) · [生成分析表](https://docs.volcengine.com/docs/aidap/lakebase-generating-analysis-table?lang=zh) · [同步管理](https://docs.volcengine.com/docs/aidap/lakebase-disabling-the-analytical-table-synchronization-link?lang=zh)

火山公告把这条产品路径定位于 Agent 应用、SaaS 自带报表和入湖分析。控制台还提供 **Volume** 文件入口，可基于上传文件创建分析视图，或把文件导入业务表后再生成同步分析表。文件分析、事务表写入和业务表持续同步分别对应这三个操作。2026 年 10 月的发布记录为上海地区的 Lakebase Workspace 增加启停、计算空闲挂起和关闭分析表同步，分别管理计算资源与副本生命周期。[Lakebase 邀测公告](https://docs.volcengine.com/docs/aidap/ai-native-baas-platform-supabase-supports-lakebase-engine?lang=zh) · [Volume 建表或视图](https://docs.volcengine.com/docs/aidap/lakebase-creating-a-table-from-a-file-in-a-volume?lang=zh) · [AIDAP 发布记录](https://docs.volcengine.com/docs/aidap/new-feature-release-notes?lang=zh)

在公开的使用规则里，源表需要主键且字段类型要在支持范围内，每个分支最多有 10 张分析表。官方将分析表更新的时延描述为随变更量变化、可达 60 秒，Workspace 当前提供一个系统创建的默认分支。由此能确认的实现是以源业务表为权威、以分析表同步进度决定可见性。上述文档的披露粒度是源表、分析表、目录及同步配置，内部的变更提取协议和提交算法仍待产品披露。[主键、类型和时延](https://docs.volcengine.com/docs/aidap/lakebase-generating-analysis-table?lang=zh) · [分支文档](https://docs.volcengine.com/docs/aidap/lakebase-creating-a-branch?lang=zh)

并列的 **AIDAP PostgreSQL 引擎** 提供存算分离、弹性和 Data as Git。该引擎的扩展清单列出 `pg_duckdb` 与 `pg_mooncake` 的托管版本。DuckDB 分析可走主算力 AP 或专用 DuckDB 只读算力，并可读 TOS 上的 Parquet、CSV。这个接口说明了火山引擎怎样直接使用 DuckDB。AIDAP Lakebase 内部的分析表同步引擎，以该产品自身披露的接口为准。[PG 扩展清单](https://docs.volcengine.com/docs/aidap/postgresql-list-of-supported-extensions?lang=zh) · [DuckDB 使用说明](https://docs.volcengine.com/docs/aidap/postgresql-pg-duckdb?lang=zh) · [算力配置](https://docs.volcengine.com/docs/aidap/CreateCompute?lang=zh)

### 腾讯云

**TDSQL Nexa Lakebase** 的官方产品名为 TDSQL Nexa，2026 年 8 月发布，9 月开启邀测。它把 ACID 宽表、分布式分析、文档和向量搜索、非结构化 AI 计算组合成多引擎系统。底层 NTS 负责跨引擎索引同步、实时入湖和外部数据纳管，湖底座采用 COS 与 Lance、Iceberg，GooseFS / CFS 提供数据加速。统一接口提供 SQL、HTTP、MCP，宽表与分析端均提供 PostgreSQL 协议接入。Nexa Knowledge 整理业务语义，Catalog 管理元数据、血缘和权限。它解决企业 Agent 和智能驾驶等场景中，交易、文档、视频、向量和业务上下文分散的问题。[发布稿](https://developer.cloud.tencent.com/news/4475385) · [产品动态](https://cloud.tencent.com/document/product/1845/139493) · [官方架构](https://cloud.tencent.com/document/product/1845/139495) · [联邦访问和入湖](https://cloud.tencent.com/document/product/1845/139502)


**Nexa 的数据路径。** 新写入可由宽表引擎处理事务，NTS 在不同引擎之间构建与同步异构索引，并将数据沉淀到 COS 上的开放表。查询由上层核心引擎组合相应的执行能力，例如让搜索引擎做向量召回、分析引擎做聚合。对于已经存在的 PostgreSQL 等数据源，ShortCut 提供原地联邦访问，通道服务可把数据同步到 Nexa。两个入口分别把成本放在查询时访问外部源，或持续摄取、维护索引与存储。产品公开资料给出了各引擎的职责和数据流，跨引擎事务的提交与可见性应按具体访问路径理解。[NTS 和核心引擎](https://cloud.tencent.com/document/product/1845/139495) · [数据接入](https://cloud.tencent.com/document/product/1845/139502)

Nexa 官方在 AI 计算引擎的接口兼容表中列出 Ray，面向文档拆分、视频拆条和转码等非结构化处理。为什么需要这类调度，以及它和 NTS、湖表及 SQL 分析的分工，见第十二节。[Nexa 架构与接口](https://cloud.tencent.com/document/product/1845/139495)

腾讯云的 **CloudBase for Supabase** 提供 PostgreSQL 17、PostgREST、身份认证与对象存储，接近 Neon 的应用后端场景。环境分支在官方近期说明中处于 Private Alpha，可隔离表结构、数据、RLS 配置和函数。[CloudBase 发布](https://cloud.tencent.com/product/events/detail/7213) · [CloudBase 分支状态](https://cloudbase.cloud.tencent.com/blog/2026/11/10/agent-default-cloud-backend)


## 七、Flink 等大数据产品解决什么问题

一条分析链路可以有不同的输入和输出。以订单为例，PostgreSQL 负责下单事务，CDC 提取变更，Flink 可持续加工并写出湖表，Trino 或 DuckDB 对已发布的数据执行查询。如果任务只是加速当前业务库中的报表，`rds_duckdb` 可以在数据库侧完成这部分工作。需要跨库汇总、处理乱序事件、实时产出指标，或让多个下游独立消费时，才会用到对应的采集、流计算和存储组件。

### 数据采集、流计算与批处理

这条工具链源于不同的约束。Hadoop 于 2006 年从 Nutch 分出，用分布式存储和批作业处理超出单机容量的数据。Hive 给 Hadoop 上的文件增加表和 SQL 入口。Spark 从 2009 年伯克利 AMPLab 的项目发展而来，用可复用并可按血缘重算的数据集减少反复读取和落盘，后来扩到 SQL 和微批。Flink 从 Stratosphere 演进，2014 年的 0.6 版已说明流水线式运行时，后续的状态、事件时间和检查点使持续计算成为主要用途。[Hadoop 早期记录](https://svn.apache.org/repos/asf/hadoop/common/tags/release-0.2.0/site/index.html) · [Hive](https://hive.apache.org/docs/latest/introduction-to-apache-hive/) · [Spark 历史](https://spark.apache.org/history.html) · [RDD 论文](https://www.usenix.org/conference/nsdi12/technical-sessions/presentation/zaharia) · [Flink 0.6](https://flink.apache.org/news/2014/08/26/release-0.6.html)

LinkedIn 于 2011 年公开 Kafka，把用户行为、日志等高吞吐事件保存在可重放的分区日志。Yahoo 发起的 Pulsar 将 broker 与日志存储拆开，便于分别管理流量、租户与存储。Airflow 则于 2014 年在 Airbnb 起步，用于表达跨系统的批任务依赖和重跑。其间的分工可以落实到故障恢复。消息系统提供重放位置，流引擎恢复算子状态，编排器跟踪作业和产物，三者持久化的是不同信息。[Kafka 起源](https://www.linkedin.com/blog/member/archive/open-source-linkedin-kafka) · [Pulsar 项目回顾](https://pulsar.apache.org/blog/2021/06/12/Apache-Pulsar-2-8-0/) · [Airflow 历史](https://airflow.apache.org/docs/apache-airflow/1.10.14/project.html)

| 产品或项目 | 工作原理 | 优势和适用场景 |
| --- | --- | --- |
| Apache Kafka | 按 topic 和 partition 保存持久化日志，消费者各自维护 offset | 给生产端和多个下游解耦。下游可独立追赶、重放或回填，顺序以分区为单位。[Kafka](https://kafka.apache.org/intro/) |
| Apache Pulsar | Broker 处理消息发布订阅，BookKeeper 持久化日志，订阅各自维护消费位置 | 服务和存储可独立扩展，适合需要多租户、不同订阅语义或跨地域复制的系统。[Pulsar](https://pulsar.apache.org/docs/4.0.x/concepts-architecture-overview/) |
| Debezium / Flink CDC | 对 PostgreSQL 拍初始快照，再从复制槽读取逻辑 WAL。Debezium 常经 Kafka Connect 输出事件，Flink CDC 可直接作为 Flink 的数据源 | 获取增删改变更而无需轮询业务表。采集程序需跟上 WAL 生成速率，槽落后会延长 WAL 保留。[Debezium PostgreSQL](https://debezium.io/documentation/reference/stable/connectors/postgresql.html) · [Flink CDC PostgreSQL](https://nightlies.apache.org/flink/flink-cdc-docs-stable/docs/connectors/flink-sources/postgres-cdc/) |
| Apache Flink | 分布式运行有界或无界流作业。按 key 保存状态，结合事件时间和 watermark 处理窗口、去重和 Join | 适合低延迟连续计算、乱序事件、实时风控或增量入湖。状态大小、反压和检查点决定吞吐与恢复时间。[Flink 应用](https://flink.apache.org/what-is-flink/flink-applications/) · [Flink 容错](https://nightlies.apache.org/flink/flink-docs-stable/docs/learn-flink/fault_tolerance/) |
| Apache Spark / Structured Streaming | Spark SQL 与 DataFrame 分布式执行批转换。Structured Streaming 默认以微批方式持续处理输入，复用 SQL、状态和数据源生态 | 适合大规模历史回填、复杂 ETL、数据科学，以及需要批流复用且可接受微批延迟的任务。[Spark SQL](https://spark.apache.org/sql/) · [Structured Streaming](https://spark.apache.org/docs/latest/streaming/index.html) |
| Hadoop HDFS / Hive | HDFS 分块存储文件。Hive 提供 SQL 和表、分区元数据，把分析交给执行引擎 | 适合已有 Hadoop 集群的吞吐型离线仓库。对象存储湖仓也常沿用 Hive Metastore 提供表目录。[HDFS](https://hadoop.apache.org/docs/current/hadoop-project-dist/hadoop-hdfs/HdfsDesign.html) · [Hive](https://hive.apache.org/docs/latest/introduction-to-apache-hive/) |
| Apache Airflow | 调度有依赖的 DAG，记录重试、回填和任务状态，执行可交给 Spark、SQL 服务等 | 适合周期性离线任务和跨系统编排。连续流作业的窗口、状态和故障恢复由对应流引擎负责。[Airflow](https://airflow.apache.org/docs/apache-airflow/stable/index.html) |

Flink 的 **watermark** 让窗口按事件时间推进，策略决定等多久以容纳乱序，算子再按配置处理迟到事件。**Checkpoint** 将算子状态和数据源位置关联起来。故障恢复时，Flink 从已保存的状态继续并重放输入，使事件对状态的结果保持 exactly-once。端到端也要求来源在恢复窗口内可重放，目标能够事务性提交或以幂等方式消除重放副作用。写 Kafka、提交 Iceberg 快照和调用外部 HTTP 分别有不同的保证条件。[事件时间与 watermark](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/) · [检查点](https://nightlies.apache.org/flink/flink-docs-stable/docs/dev/datastream/fault-tolerance/checkpointing/)

例如要算「下单后十分钟内完成付款的比例」，支付事件可能比订单晚到，也可能先到。Flink 可以按订单 ID 汇合两个流，保存十分钟窗口尚未匹配的状态，并在 watermark 推进后给出结果。Kafka 在这个场景中的价值是让支付、订单和多个消费者各自推进并可重放。Spark 更适合拿完整历史批量重算同一指标，或使用微批更新结果。DuckDB 可以在单机上对已落地的数据立即分析，Trino 等分布式引擎则在单机容量或扫描时间成为约束时，将数据读取和聚合分摊到多个节点，并为跨节点交换付出网络成本。追求的是同一个业务指标，输入是否完整、允许多大延迟和能否重算会决定执行方式。[Flink Join](https://nightlies.apache.org/flink/flink-docs-stable/docs/dev/table/sql/queries/joins/) · [Kafka](https://kafka.apache.org/intro/) · [Spark SQL](https://spark.apache.org/sql/) · [Trino 执行模型](https://trino.io/docs/current/overview/concepts.html)

### 湖表存储、查询与服务

Trino 的技术源头是 Facebook 2012 年启动的 Presto。它要让交互式 SQL 直接访问已经存在的大量数据。社区分支 PrestoSQL 在 2020 年改名 Trino，延续协调器、执行节点和 connector 的分工。对用户而言，按查询并行扫描和联接湖表可以减少专用数据拷贝。频繁低延迟的报表也可以使用 ClickHouse、Doris 或 StarRocks 的内部列存及物化结果，往往以持续摄取、排序和合并成本换取查询侧的稳定性。[Trino 项目历史](https://trino.io/blog/2022/08/08/trino-tenth-birthday.html) · [Presto 论文](https://trino.io/Presto_SQL_on_Everything.pdf) · [Trino 执行模型](https://trino.io/docs/current/overview/concepts.html)

| 产品或项目 | 工作原理 | 优势和适用场景 |
| --- | --- | --- |
| Iceberg / Delta Lake | Iceberg 用 snapshot、manifest 和元数据提交管理文件。Delta Lake 用事务日志维护 ACID 快照及可选变更数据流 | Iceberg 适合多引擎共享、模式与分区演进。Delta 便于 Spark、Databricks 的批流协作。读取和 DML 能力按客户端版本、表特性和 Catalog 接口确定。[Iceberg 可靠性](https://iceberg.apache.org/docs/latest/reliability/) · [Delta Lake](https://docs.delta.io/) |
| Apache Paimon / Hudi | Paimon 主键表用 LSM 组织连续 upsert，可维护 changelog。Hudi 以 timeline 管理变更，提供改写基础文件的 Copy-on-Write 和读时合并日志的 Merge-on-Read | Paimon 贴近 Flink 的持续更新和增量消费。Hudi 适合基于主键摄取、增量查询及在写放大和读时合并之间选择。[Paimon 主键表](https://paimon.apache.org/docs/2.1/primary-key-table/) · [Hudi 表类型](https://hudi.apache.org/docs/table_types/) |
| Trino | 分布式 SQL 查询通过 connector 访问湖表、关系库和其他来源 | 适合数据湖即席分析和跨源联邦查询。性能受存储布局、过滤下推和跨节点数据交换影响。[Trino Concepts](https://trino.io/docs/current/overview/concepts.html) |
| ClickHouse | 列式执行在 MergeTree 数据部件上扫描，部件按排序键组织并在后台合并，可由物化视图增量加工 | 适合高吞吐写入的日志、事件和实时分析。排序键选择和更新后的合并影响查询、写入成本。[MergeTree](https://clickhouse.com/docs/en/engines/table-engines/mergetree-family/mergetree) |
| Apache Doris / StarRocks | 列式向量化 MPP，提供内部表和湖上查询。Doris 有 Unique Key 模型，StarRocks 有 Primary Key 表及物化视图 | 适合并发 BI、实时摄取、主键更新和预聚合。内表用存储和维护开销换取低延迟分析。[Doris](https://doris.apache.org/docs/dev/getting-started/what-is-apache-doris/) · [StarRocks](https://docs.starrocks.io/docs/introduction/) |

对象存储负责持久文件，湖表格式管理一致快照，Catalog 负责表名及元数据入口。主键 upsert、行级删除、历史快照和小文件整理都会影响运行成本。托管产品提供不同的组合。阿里云实时计算 Flink 版托管流作业，Databricks 组合湖仓、计算和编排，Snowflake 以独立虚拟仓库执行查询，BigQuery 提供无服务器分析数仓。[阿里云实时计算 Flink](https://help.aliyun.com/zh/flink/product-overview/what-is-fully-managed-flink) · [Databricks](https://docs.databricks.com/aws/en/introduction/) · [Snowflake](https://docs.snowflake.com/en/user-guide/intro-key-concepts) · [BigQuery](https://docs.cloud.google.com/bigquery/docs/introduction)

### Parquet、Iceberg、Lance 和其他常见格式

**文件压缩、表事务和模型取样来自不同的需求。** Twitter 和 Cloudera 开发 Parquet，2013 年发布首版，沿用 Dremel 对嵌套记录的分解和重组方法，解决大量结构化数据的列式读取。Netflix 于 2017 年开发 Iceberg，以快照和文件级元数据取代对目录和分区列表的依赖，2018 年进入 Apache 孵化，2020 年毕业。Databricks 于 2016 年开始开发 Delta Lake，项目于 2019 年纳入 Linux Foundation 体系，用事务日志让 Spark 批处理和流处理共用表。LanceDB 团队从计算机视觉数据的快速抽样和向量取回出发开发 Lance，在文件层加入面向对象存储的随机访问设计，在表层管理版本和索引。**Lance** 指格式，**LanceDB** 则是用该格式构建的查询、索引与数据服务项目。[Parquet 开发与发布历史](https://hpts.ws/papers/2015/lightning/Parquet-HPTS-Lightning-talk.pdf#page=4) · [Parquet 设计动机](https://parquet.apache.org/docs/overview/motivation/) · [Netflix Iceberg 仓库](https://github.com/Netflix/iceberg) · [Iceberg 孵化记录](https://incubator.apache.org/projects/iceberg.html) · [Delta Lake 来历](https://people.eecs.berkeley.edu/~matei/papers/2021/cidr_lakehouse.pdf) · [Delta 治理](https://delta.io/) · [LanceDB 团队回顾](https://www.lancedb.com/blog/series-a-funding)

Uber 内部于 2016 年上线 Hudi，目的是把整表快照重载改成增量更新和增量消费。Paimon 从 Flink Table Store 演进，于 2023 年进入 Apache 孵化，目标是在湖存储上承接快速摄取的动态表及流、批计算。不同格式应结合写入形态选择。持续主键更新依赖合并和压实的调度。跨引擎读写依赖实现对同一表格式、快照和删除语义的支持。[Uber Hudi 工程回顾](https://www.uber.com/tr/en/blog/apache-hudi-graduation/) · [Paimon 孵化提案](https://cwiki.apache.org/confluence/pages/viewpage.action?pageId=240884682) · [Paimon 孵化记录](https://incubator.apache.org/projects/paimon.html)

这几条路线仍在演进。Lance 在 2025 年将文件格式 2.1 标为稳定版，文件格式版本与读取库的发行版本分别管理。DuckLake 于 2025 年公开，2026 年发布 1.0。它把湖表元数据放进具备查询和事务管理能力的 SQL 数据库，解决目录信息散落在对象存储文件中时的读取与维护开销。这也引入了目录数据库的可用性、备份和并发容量要求。[Lance 文件格式 2.1](https://www.lancedb.com/blog/lance-file-2-1-stable) · [DuckLake 早期设计](https://ducklake.select/2025/05/27/ducklake-01/) · [DuckLake 1.0](https://www.ducklake.select/2026/04/13/ducklake-10/)

| 格式 | 管哪一层 | 主要机制和优势 |
| --- | --- | --- |
| Parquet | 列式数据文件 | 文件由 row group、column chunk 和 page 组成，列单独编码和压缩，可通过统计跳过部分数据。适合只读少量列的大扫描。表是否已提交、哪些旧文件要剔除，由上层表格式或应用维护。[Parquet 文件格式](https://parquet.apache.org/docs/file-format/) |
| ORC / Avro | 列式文件 / 带 schema 的序列化与容器文件 | ORC 用 stripe 和索引帮助列式跳读，常见于 Hive 类仓库。Avro 以记录为中心，适合逐条交换、序列化消息，也可承载 Iceberg manifest。[ORC](https://orc.apache.org/docs/) · [Avro 规范](https://avro.apache.org/docs/current/specification/) |
| Iceberg | 开放表格式 | 表元数据引用当前 snapshot，manifest list 和 manifest 描述数据及删除文件。写入先生成文件和元数据，再协调原子提交。字段 ID 和分区规范支持 schema/partition 演进，适合 Spark、Flink、Trino、DuckDB 等按各自支持范围共享表。[Iceberg 规范](https://iceberg.apache.org/spec/) · [可靠性](https://iceberg.apache.org/docs/latest/reliability/) |
| Lance | 列式文件格式和版本化表格式 | 文件布局兼顾列式扫描与随机访问。表层用版本、fragment 和索引管理向量、结构化记录与多模态数据。适合按 ID 快速取样、向量检索后的随机取回、模型训练数据集及频繁读取少量行的场景。[Lance 文件](https://lance.org/format/file/) · [Lance 表](https://lance.org/format/table/) |
| Delta Lake | 开放表格式 | 事务日志及 checkpoint 记录数据文件的增删，支持版本查询和可选的 Change Data Feed。适合在 Spark、Databricks 生态复用批与流处理，互操作范围看表特性和客户端版本。[Delta 协议](https://github.com/delta-io/delta/blob/master/PROTOCOL.md) |
| Hudi / Paimon | 面向持续摄取的表格式 | Hudi 以 timeline 管理表活动，可在写时改写基础文件和读时合并日志之间选择。Paimon 以 LSM 组织主键更新，changelog 可供下游增量消费。两者都需要关注 compaction、小文件和数据保留。[Hudi 表类型](https://hudi.apache.org/docs/table_types/) · [Paimon 主键表](https://paimon.apache.org/docs/2.1/primary-key-table/) |
| DuckLake | SQL Catalog 加数据文件的开放表格式 | 快照、表定义和文件映射存到事务型 SQL 数据库，主要数据用 Parquet。可用 PG 处理多客户端的目录事务，也可按部署选择 DuckDB 或 SQLite 作为目录端。[DuckLake 规范](https://ducklake.select/docs/stable/specification/introduction) · [目录选择](https://ducklake.select/docs/stable/duckdb/usage/choosing_a_catalog_database) |

CSV、JSON 和 Arrow IPC 也很常用。CSV 与 JSON 方便交换和排查原始数据，长期多引擎分析通常会再转换为带列式统计的文件和可提交的表。Arrow 主要提供列式内存和进程间交换格式，适合在分析组件间传输数据块。[Arrow 格式](https://arrow.apache.org/docs/format/Columnar.html)

### Catalog 解决表发现、版本与提交

假设用户执行 `SELECT … FROM lake.sales.orders`。引擎先向 Catalog 解析 `lake.sales.orders` 对应的表，取得元数据位置、表定义或授权凭据，再按表格式选定快照及文件，根据过滤条件读取相关数据。写入 Iceberg 时，写引擎生成新文件和元数据，再通过 Catalog 提交新的元数据引用。并发提交冲突时，写引擎按表格式规则校验旧版本并重试或失败。这使多个引擎能用表名找到同一权威版本，并避免各自维护一份路径清单。[Iceberg 可靠性](https://iceberg.apache.org/docs/latest/reliability/) · [Iceberg REST 协议](https://iceberg.apache.org/docs/latest/rest-protocol/)

设想 Flink 在向订单表追加新数据，同时 Spark 在重写小文件。两边都可能已把新文件放进对象存储，但文件上传成功只说明字节已持久化。谁先发布新快照，后一个提交是否仍满足假设，必须以相同的表元数据为准。追加可以在适用的隔离规则下重新验证，覆盖或删除可能要因冲突而重做。发布前启动的读者仍可使用原快照。这个提交边界让查询不会把尚未提交的文件、压实前后的重复文件和已删除的数据误拼成一张表。[Iceberg 并发与一致性](https://iceberg.apache.org/docs/latest/reliability/)

PostgreSQL 有 `pg_catalog`，执行器在库内查表、解析依赖和检查角色。湖上的执行器与存储分开，Flink、Trino 和 DuckDB 还可能由不同团队管理。外部 Catalog 将这部分需要共识的状态通过服务或目录数据库暴露出来。例如统一授予销售团队分析表权限时，Catalog 可让兼容引擎用短期凭据读取所需文件。若用户仍可绕过这条访问路径直接读对象存储，该路径上的权限就要单独收敛。表名发现、当前版本的提交与终端用户的权限因此是三项相互配合的职责。[PG 系统目录](https://www.postgresql.org/docs/current/catalogs.html) · [Unity Catalog 凭据下发](https://docs.databricks.com/aws/en/external-access/iceberg)

| Catalog 形态 | 解决的主要问题 |
| --- | --- |
| Hive Metastore | 为 Hive 及可对接的引擎注册库、表、分区和存储位置，复用已有元数据。文件读取和湖表事务由执行器和所用表格式决定。[Hive Metastore](https://hive.apache.org/docs/latest/admin/adminmanual-metastore-administration/) |
| Iceberg REST Catalog | 定义标准表查找、读取元数据与提交接口。Apache Polaris、Lakekeeper 是服务实现，Nessie 还提供类似 Git 的分支和标签。客户端能否用某项功能，需要对应服务和引擎同时支持。[REST 协议](https://iceberg.apache.org/docs/latest/rest-protocol/) · [Polaris](https://polaris.apache.org/) · [Lakekeeper](https://docs.lakekeeper.io/) · [Nessie](https://projectnessie.org/guides/transactions/) |
| AWS Glue Data Catalog 和 Unity Catalog | 提供托管目录，可配套权限、审计、血缘或临时对象存储凭据。AWS Glue 配合 Lake Formation，Unity Catalog 能给兼容客户端发放受控临时凭据，具体控制范围与接入方式有关。[AWS Glue 与 Lake Formation](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-integrating-glue-endpoint.html) · [Unity Catalog 外部 Iceberg 访问](https://docs.databricks.com/aws/en/external-access/iceberg) |
| DuckLake SQL Catalog | DuckLake 把湖表状态放在目录数据库的 SQL 表里，可利用该后端做提交。主要数据用 Parquet，目录可选择 PostgreSQL、DuckDB 或 SQLite | 适合以数据库事务管理湖表、支持行级变更和时间旅行。读写能力随目录后端和客户端版本变化。[DuckLake 事务](https://ducklake.select/docs/stable/duckdb/advanced_features/transactions) · [DuckLake 规范](https://ducklake.select/docs/stable/specification/introduction) |

Catalog 的**元数据、事务和治理**能力需要分别确认。Iceberg REST 的多表原子提交是可选能力，单表提交的成功也只证明这一张表的新快照已发布。行列权限和跨引擎访问约束需要 Catalog、存储凭据及执行引擎配合。对于只在一个程序里临时扫描一组 Parquet 的任务，文件路径本身就可以作为读取入口。[Iceberg REST 多操作说明](https://iceberg.apache.org/docs/latest/rest-protocol/) · [Parquet 路径查询](https://duckdb.org/docs/stable/data/parquet/overview)

例如，让 Flink CDC 快照和追踪 PG `orders` 表，按主键清洗订单的变更，写入已配置 upsert 的非分区 Iceberg v2 表。若选择分区表，upsert 的等值字段须包含分区变换依赖的源列，例如 `days(ts)` 对应 `ts`。检查点成功后 Flink sink 尝试提交快照，读端按各自版本对等值删除等特性的支持读取已发布快照。缩短检查点间隔有机会降低写入可见延迟，也会增加状态快照和表提交频率。要给多个下游保留可独立重放的事件时，可用 `Debezium → Kafka → Flink` 接入。数据新鲜度受复制延迟、流处理与快照提交进度共同影响。[Flink CDC](https://nightlies.apache.org/flink/flink-cdc-docs-stable/docs/connectors/flink-sources/postgres-cdc/) · [Iceberg Flink sink](https://iceberg.apache.org/docs/latest/flink-writes/) · [Trino Iceberg](https://trino.io/docs/current/connector/iceberg.html) · [DuckDB 等值删除读取](https://github.com/duckdb/duckdb-iceberg/pull/201)

#### Iceberg Catalog 怎样发布一个新快照

**Catalog 管理表的名称和当前引用，Iceberg 文件承载各个版本。** 以 `sales.orders` 为例，通常从 Catalog 返回的 `metadata-location` 和表元数据开始。表元数据记录表 UUID、schema、分区规范、快照和分支引用。选定快照后，沿 manifest list 找到对应的 manifests，其中的文件指标和分区统计可用于跳读，再扫描数据文件并应用删除信息。FileIO 处理文件系统或对象存储的访问。这样，Catalog 能发布小得多的目录事务，执行引擎仍可并行读取大量数据文件。[Iceberg 规范](https://iceberg.apache.org/spec/) · [REST 协议](https://iceberg.apache.org/docs/latest/rest-protocol/)

1. **固定基线。** Flink 若从 `main` 的快照 42 开始追加订单，先读取表 UUID、当前引用和有关表配置，再写出新数据文件与 manifests。这些新文件在发布前可以存在于对象存储中，读者仍通过原快照查表。
2. **校验并发布。** REST 提交把校验条件和更新分开。例如用 `assert-table-uuid` 校验表身份、用 `assert-ref-snapshot-id` 校验 `main` 仍指向 42，再用 `add-snapshot` 和 `set-snapshot-ref` 请求增加快照并移动引用。Catalog 负责并发校验和原子发布新表元数据。即使对象存储中的单次文件操作具备原子性，一张表涉及的多份文件仍通过这个发布步骤取得一致版本。
3. **处理冲突和结果未知。** 如果已有另一批追加先提交，通常可以刷新基线、重新验证并保留已经写好的文件。覆盖、行级更新或压实要根据操作和隔离级别校验并发添加或删除的数据、被重写的文件等。提交响应丢失时，应先用提交状态、快照历史或客户端提供的幂等机制查证，再决定重试和回收文件。直接重发一批追加可能重复入表。[Iceberg 可靠性](https://iceberg.apache.org/docs/latest/reliability/) · [REST OpenAPI](https://github.com/apache/iceberg/blob/main/open-api/rest-catalog-open-api.yaml)

更新属性或某些 schema 变更可能只发布新的表元数据，继续引用原来的数据快照。历史查询能否继续使用一个快照也取决于保留策略。`expire_snapshots` 针对不再保留的历史版本，`remove_orphan_files` 清理在安全等待窗口之外、未被表元数据引用的文件。保留时间需覆盖长查询、写入及提交重试。Iceberg REST 定义了多表提交端点，端点可用性及保证取决于服务与客户端，单表提交能力无法推出跨表原子性。[Iceberg 维护](https://iceberg.apache.org/docs/latest/maintenance/) · [REST OpenAPI](https://github.com/apache/iceberg/blob/main/open-api/rest-catalog-open-api.yaml)

#### Iceberg Catalog 的常见实现

目录接口的演进主要由多引擎接入驱动。早期 Iceberg 可复用 Hadoop、Hive 或 JDBC 的目录设施，各引擎往往需要自己的后端客户端和依赖。Iceberg 1.0 在 2022 年的发布说明中列出了统一的 REST 客户端及提交协议，客户端可以共用 HTTP API，服务实现再选择存储和权限后端。2024 年 Databricks 开源 Unity Catalog 的 API 与服务端实现。同年 Polaris 进入 Apache 孵化，2026 年成为顶级项目。开源服务与各云厂商托管产品的功能支持分别按发行版或产品文档核对。[Iceberg 发布记录](https://iceberg.apache.org/releases/) · [Unity Catalog 开源公告](https://www.databricks.com/blog/open-sourcing-unity-catalog) · [Polaris 孵化与毕业](https://incubator.apache.org/projects/polaris.html)

| 目录或接口 | 当前表引用如何管理 | 为什么这样选 |
| --- | --- | --- |
| **HadoopCatalog** | 利用 warehouse 文件系统的目录和版本化元数据，提交依赖文件系统支持原子 rename | 适合已有受支持的 HDFS 部署，少运维一项在线目录服务。S3 这类对象存储上的并发写入需要选用适合对象存储的目录实现。[Iceberg HadoopCatalog](https://iceberg.apache.org/docs/latest/java-api-quickstart/#using-a-hadoop-catalog) |
| **HiveCatalog** | Iceberg 借用 Hive Metastore 的表条目登记 `metadata_location`，按 Hive 集成的锁与提交流程更新 | 复用已有 HMS 服务和引擎接入。Iceberg 表继续使用自己的快照、manifest 和删除语义。[Iceberg HiveCatalog](https://iceberg.apache.org/docs/latest/java-api-quickstart/) |
| **JdbcCatalog** | 用支持事务的关系库保存表标识和当前元数据位置，以有条件的 SQL 更新提交。快照和文件清单仍保存在 Iceberg 文件中 | 适合有数据库运维能力、愿直接管理 JDBC 连接的部署。与 DuckLake 都可使用 PG 做目录，但两者的元数据模型和读写客户端不同。[Iceberg JDBC](https://iceberg.apache.org/docs/latest/jdbc/) · [DuckLake 规范](https://ducklake.select/docs/stable/specification/introduction) |
| **Iceberg REST Catalog** | 定义表加载、权限接入、提交校验与更新等 HTTP API，持久化由服务实现选择 | 把数据库后端、锁和云认证逻辑留给服务端，减少每种引擎分别接 HMS 或数据库的成本。高级端点及凭据模式要看实际实现。[REST 协议](https://iceberg.apache.org/docs/latest/rest-protocol/) |
| **Apache Polaris / Lakekeeper** | 都实现 Iceberg REST API。Polaris 提供目录角色及面向存储的临时凭据。Lakekeeper 用 PostgreSQL 持久化目录状态，可接 OIDC 及授权后端 | 想在自有环境提供兼容的 REST 入口，并自行管理身份、权限和文件访问时，可选择相应实现并自行承担部署、升级、监控。[Polaris](https://polaris.apache.org/) · [Lakekeeper 架构](https://docs.lakekeeper.io/docs/latest/concepts/) |
| **Project Nessie** | 在表引用之外维护目录级版本、分支和标签。一个目录引用可包含多张表的版本 | 适用于多表共同演练、发布或回滚。目录分支与 Iceberg 表元数据中的单表分支作用域不同，跨表能力取决于具体接口和操作。[Nessie 事务](https://projectnessie.org/guides/transactions/) · [Iceberg 分支和标签](https://iceberg.apache.org/docs/latest/branching/) |
| **AWS Glue Iceberg REST 与 S3 Tables** | Glue 提供目录和 Iceberg REST 入口，可接入 S3 Tables，访问结合 IAM 和 Lake Formation。S3 Tables 承担表存储和托管维护 | 适合已有 AWS 权限、数据湖及计算生态。接入时确认使用 Glue REST 还是 S3 Tables 接口，并分别核对目录与数据访问权限。[Glue 与 S3 Tables](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-integrating-glue-endpoint.html) |
| **Databricks Unity Catalog** | 在统一治理入口开放 Iceberg REST。官方矩阵支持通过 Iceberg REST 读写 managed Iceberg，foreign Iceberg 经该入口为只读，外部源继续管理写入 | 在 Databricks 内外复用已治理的表和凭据。外部引擎、表类型、刷新及文件访问方式决定可用范围。[Unity Catalog Iceberg](https://docs.databricks.com/aws/en/external-access/iceberg) |
| **Snowflake Open Catalog / Horizon Catalog** | Open Catalog 是 Polaris 的托管服务。Horizon 集成 Polaris，对 Snowflake 托管表及符合条件的外部管理表提供 Iceberg REST 访问 | 想由服务商运维目录，或复用 Snowflake 的角色和治理时可采用。托管与外部表以及数据保护策略的支持范围分别核对。[Open Catalog](https://docs.snowflake.com/en/user-guide/opencatalog/overview) · [Horizon 外部管理表](https://docs.snowflake.com/en/release-notes/2026/other/2026-10-29-externally-managed-iceberg-tables-horizon-irc-ga) |

#### 怎样选 Iceberg Catalog 和验证互操作

以 Flink 持续写入、Spark 压实、Trino 服务报表、DuckDB 抽样核对为例。各引擎应指向同一个表标识和权威提交入口。若任务只读一批已经交付的文件，直接扫描 Parquet 最简单。若要复核一张 Iceberg 表的历史结果，可读已知版本的 `metadata.json`，保留该快照的 schema 与删除语义，前提是引用的文件还在。需要各引擎持续解析当前版本、提交新版本时，Catalog 才进入日常读写路径。已有 Hive 或 JDBC Catalog 且所有引擎都能接入时，可以继续复用。要求统一认证、跨团队接入和下发存储凭据时，通常更适合使用 REST 服务，同时要承担服务可用性和兼容性成本。[Iceberg Java 接入](https://iceberg.apache.org/docs/latest/java-api-quickstart/) · [DuckDB 读路径](https://duckdb.org/docs/2.0/core_extensions/iceberg/overview)

**Catalog 身份和文件访问权限是两条链。** 访问 REST API 可使用 OAuth、Bearer token 或实现支持的签名方式。查询引擎读取文件时，可用自身的短期云身份，也可接收 Catalog 下发的限范围、限时凭据。后者便于按表控制权限并减少长期密钥的分发，前提是客户端支持对应的凭据模式、存储端限制了绕行访问。拿到对象访问权限的引擎可能直接扫描原始文件。需要行级过滤或列掩码时，要单独确认当前引擎和访问方式怎样落实策略。[Iceberg REST 协议](https://iceberg.apache.org/docs/latest/rest-protocol/) · [Polaris 凭据下发](https://polaris.apache.org/releases/1.9.1/vended-credentials/) · [Unity Catalog 凭据下发](https://docs.databricks.com/aws/en/external-access/credential-vending)

下面用 DuckDB 2.0 的 Iceberg 扩展示例说明连接顺序。`warehouse` 与 URI 以 Catalog 的配置为准，示例 token 是占位符。所用对象存储还需配置可以访问表对应文件的身份。[DuckDB Catalog 接入](https://duckdb.org/docs/2.0/core_extensions/iceberg/catalogs)

```sql
INSTALL iceberg;
LOAD iceberg;

CREATE SECRET lake_auth (
    TYPE iceberg,
    TOKEN 'REPLACE_WITH_CATALOG_TOKEN'
);

ATTACH 'warehouse' AS lake (
    TYPE iceberg,
    URI 'https://catalog.example.com',
    SECRET 'lake_auth'
);

SELECT * FROM lake.sales.orders LIMIT 10;
```

互操作验证要覆盖实际的读写组合。先让写端提交一批含更新和删除的数据，再看 Trino 和 DuckDB 是否找到同一表 UUID 与已发布快照，并对比查询结果。表的 v2/v3 版本、等值删除、deletion vector、分区演进和 `MERGE` 要逐项确认，读取到表与正确解释文件是不同检查。遇到 Catalog 不可用，新的加载或提交可能失败，已固定快照的读可能继续。切换 Catalog 时应维护一个写入权威，切换前后对齐表标识、元数据引用和快照。不能依据对象存储目录中时间最新的文件判断哪个提交生效，因为并发写入和失败重试都会留下暂未引用的文件。[Iceberg 可靠性](https://iceberg.apache.org/docs/latest/reliability/) · [Trino Iceberg](https://trino.io/docs/current/connector/iceberg.html) · [DuckDB 写入 Iceberg](https://duckdb.org/docs/2.0/core_extensions/iceberg/writing_to_iceberg)

Iceberg v2 可以用位置删除文件和等值删除文件表达删行。v3 以紧凑的 deletion vector 表达新写入的位置删除。DuckDB 2.0 文档列出了 v3 的读写支持，包括删除向量、行血缘和部分新类型，`UPDATE`、`DELETE` 与 `MERGE` 的写入路径使用 merge-on-read。Trino 484 文档仍把 v3 标为实验性，创建表默认选 v2。所以要上 v3，先核对生产者、查询器和维护作业的支持范围，再升级共享表的版本。[Iceberg 删除规范](https://iceberg.apache.org/spec/#row-level-deletes) · [DuckDB Iceberg v3 与写入限制](https://duckdb.org/docs/2.0/core_extensions/iceberg/writing_to_iceberg) · [Trino Iceberg 版本](https://trino.io/docs/484/connector/iceberg.html)

## 八、PostgreSQL 近两年的发展趋势与生态

PostgreSQL 源于伯克利 1986 年启动的 POSTGRES 项目。1994 年加入 SQL，继而发布为 Postgres95，1996 年采用 PostgreSQL 名称。今天上游由 PostgreSQL Global Development Group 组织发布。云服务、插件和商业公司的交易分别发生在上游生态中。本节以 2024 年 12 月至 2026 年 12 月为主，较早事件用于解释产品来源。[PostgreSQL 官方历史](https://www.postgresql.org/docs/current/history.html) · [项目治理](https://www.postgresql.org/about/governance/)

### 内核发布与生产运维

| 上游发布 | 主要变化 | 对业务的影响 |
| --- | --- | --- |
| PostgreSQL 17，2024-09-26，窗口前的基线 | VACUUM 内存管理优化，`JSON_TABLE` 将 JSON 转为关系表，逻辑复制支持故障切换槽并改善升级衔接 | 让数据维护、JSON 查询和配置高可用的逻辑复制更平滑。[PG 17 发布](https://www.postgresql.org/about/news/postgresql-17-released-2936/) |
| PostgreSQL 18，2025-09-25 | 顺序扫描、bitmap heap scan 和 VACUUM 可用异步 I/O。多列 B-tree 增加 skip scan，`pg_upgrade` 可保留优化器统计。加入 `uuidv7()`、虚拟生成列和 OAuth 支持 | 大扫描可并发发起 I/O。升级后保留统计有助于更快恢复预期计划，应用多了有序 UUID 与身份集成入口。[PG 18 发布](https://www.postgresql.org/about/news/postgresql-18-released-3142/) |
| PostgreSQL 19，2026-11-19 | `REPACK (CONCURRENTLY)` 在线重写表，新增随核心发布的 `pg_plan_advice` 和 `pg_stash_advice`，AIO worker 自动伸缩。`wal_level=replica` 下创建逻辑槽时可提高实际 WAL 级别，通过 `effective_wal_level` 查看。支持序列逻辑复制与备库 `WAIT FOR LSN` | 减少维护和复制配置的停顿，应用可把写后读送到已追上位点的备库。分析负载要留意 JIT 默认关闭，以及带 LZ4 支持的构建将缺省 TOAST 压缩改为 `lz4`。[PG 19 发布](https://www.postgresql.org/about/news/postgresql-19-released-3449/) · [PG 19 发行说明](https://www.postgresql.org/docs/19/release-19.html) |

截至核对日，上游支持 15 至 19，PG 14 的常规支持于 2026 年 11 月 12 日结束。托管产品独立决定上线、维护周期、可安装扩展和参数。例如 AWS 的 PostgreSQL 19 首次公告针对 RDS Database Preview Environment。本文的 `rds_duckdb` 源码依据为 `RDS_16_STABLE`，部分分析加速基准使用了当时的 PG14 版本，部署时以目标产品的维护矩阵为准。[上游支持政策](https://www.postgresql.org/support/versioning/) · [AWS PG 19 预览](https://aws.amazon.com/about-aws/whats-new/2026/11/postgresql-19-amazon-rds-database-preview-environment/)

### 常见场景的插件和工具

| 场景 | 代表项目 | 原理与选择差异 |
| --- | --- | --- |
| 向量和语义检索 | `pgvector`、`pgvectorscale`、VectorChord | `pgvector` 提供向量类型、距离和 HNSW/IVFFlat 索引，`1.0.0` 在 2026 年 12 月发布。`pgvectorscale` 用 StreamingDiskANN，VectorChord 提供磁盘友好索引，改变大规模向量的存储和检索开销。业务过滤、索引内存和召回率决定效果。[pgvector 发布](https://github.com/pgvector/pgvector/releases/tag/v1.0.0) · [pgvectorscale](https://github.com/timescale/pgvectorscale) · [VectorChord](https://github.com/supervc-stack/VectorChord) |
| 全文与混合搜索 | 内置 `tsvector` 和 GIN、`pg_trgm`、ParadeDB `pg_search`、Tiger Data `pg_textsearch` | 原生全文功能提供分词、匹配与排序，`pg_trgm` 提供三元组相似度。`pg_search` 和 `pg_textsearch` 提供 BM25 相关度，服务于关键词检索以及与向量召回融合的应用。[内置全文](https://www.postgresql.org/docs/19/textsearch-tables.html) · [pg_trgm](https://www.postgresql.org/docs/19/pgtrgm.html) · [ParadeDB](https://www.paradedb.com/learn/search-in-postgresql/bm25) · [pg_textsearch](https://www.tigerdata.com/blog/pg-textsearch-bm25-full-text-search-postgres) |
| 时序、分区与地理 | TimescaleDB、`pg_partman`、PostGIS | TimescaleDB 以 hypertable 分块并提供连续聚合等能力。`pg_partman` 自动维护原生分区。PostGIS 通过空间类型、算子和索引解决地理查询。[TimescaleDB](https://github.com/timescale/timescaledb) · [pg_partman](https://github.com/pgpartman/pg_partman) · [PostGIS](https://postgis.net/) |
| 文档与半结构化 | `jsonb`、`JSON_TABLE`、DocumentDB | 原生 `jsonb` 可在关系表中保存并索引结构可变的字段，`JSON_TABLE` 将 JSON 变成可联接的行。DocumentDB 在 PG 上构建 BSON/文档操作以及 MongoDB 协议兼容生态，服务已有文档模型与客户端，兼容范围随项目版本变化。[PG JSON](https://www.postgresql.org/docs/19/functions-json.html) · [DocumentDB](https://github.com/documentdb/documentdb) |
| 分布式写入、SQL 联邦与分析 | Citus、`postgres_fdw`、`pg_duckdb`、`pg_clickhouse` | Citus 将表按分布键分片并协调执行。FDW 访问其他服务器的表。`pg_duckdb` 在 PG 内引入分析引擎，`pg_clickhouse` 从 PG 查询 ClickHouse 并下推支持的运算。持续复制 PG 到 ClickHouse 则由 PeerDB 或 ClickPipes 等链路处理。[Citus](https://github.com/citusdata/citus) · [postgres_fdw](https://www.postgresql.org/docs/19/postgres-fdw.html) · [pg_duckdb](https://github.com/duckdb/pg_duckdb) · [pg_clickhouse](https://github.com/ClickHouse/pg_clickhouse) |
| 数据同步与迁移 | 内置 publication/subscription 和 `pgoutput`、Debezium、Flink CDC、PeerDB | PG 内置逻辑复制用于支持的 PG 到 PG 同步。外部采集器将变更交给事件系统、流计算或分析库。源表副本标识、WAL 保留、快照衔接和目标幂等性影响迁移和恢复。[逻辑复制](https://www.postgresql.org/docs/19/logical-replication.html) · [Debezium](https://debezium.io/documentation/reference/stable/connectors/postgresql.html) · [PeerDB](https://github.com/PeerDB-io/peerdb) |
| 连接、高可用和备份 | PgBouncer、Patroni、CloudNativePG、pgBackRest | PgBouncer 复用后端连接。Patroni 管理复制拓扑与故障切换，CloudNativePG 在 Kubernetes 中用 Operator 管理实例。pgBackRest 管理基础备份和 WAL 归档以支持按时间点恢复。池化、高可用与恢复解决不同故障和容量问题。[PgBouncer](https://www.pgbouncer.org/) · [Patroni](https://patroni.readthedocs.io/en/latest/) · [CloudNativePG](https://www.cncf.io/projects/cloudnativepg/) · [pgBackRest](https://pgbackrest.org/) |
| 性能观测、定时任务和 API | `pg_stat_statements`、`auto_explain`、`pg_cron`、PostgREST | 核心随附的模块提供归一化 SQL 的执行统计与慢计划记录。`pg_cron` 在数据库侧调度 SQL。PostgREST 是独立进程，以数据库角色和 schema 暴露 HTTP API，常用于 BaaS。[统计](https://www.postgresql.org/docs/19/pgstatstatements.html) · [自动记录计划](https://www.postgresql.org/docs/19/auto-explain.html) · [pg_cron](https://github.com/citusdata/pg_cron) · [PostgREST](https://docs.postgrest.org/en/stable/) |

### 公司、产品与收购

| 时间和主体 | 事件与产品演进 | 解决的问题 |
| --- | --- | --- |
| 2025–2026，Databricks | 2025 年公布收购 Neon，随后 Mooncake Labs 加入。2026 年 Electric 加入，带来 PGlite 和实时同步技术。Lakebase 已分地区正式发布，Lakehouse//RT 直读事务存储按 Beta 能力对外提供。 | 为湖仓补充 Serverless PostgreSQL、应用在线服务与开发分支，再把事务数据接到独立分析计算。[Neon 收购](https://www.databricks.com/company/newsroom/press-releases/databricks-agrees-acquire-neon-help-developers-deliver-ai-systems) · [Mooncake](https://www.databricks.com/blog/mooncake-labs-joins-databricks-accelerate-vision-lakebase) · [Electric](https://www.databricks.com/blog/electric-joins-databricks-bring-wasm-postgres-ai-agent-sandboxes) · [实时分析进展](https://www.databricks.com/blog/ltap-action-lakebase-postgres-now-supports-real-time-analytics-live-operational-data) |
| 2025–2026，Snowflake | 宣布收购 Crunchy Data，2025 年 6 月 6 日交割。`pg_lake` 于 2025 年 11 月开源，Snowflake Postgres 于 2026 年 2 月 24 日在选定 AWS、Azure 地域正式发布。 | 通过托管 PG 承接事务，再用 `pg_lake` 打通 PG SQL、文件和 Iceberg。[收购说明](https://www.crunchydata.com/blog/crunchy-data-joins-snowflake) · [Snowflake 10-Q 交割记录](https://www.sec.gov/Archives/edgar/data/1640147/000164014725000187/snow-20250731.htm) · [pg_lake](https://github.com/Snowflake-Labs/pg_lake#history) · [Snowflake Postgres GA](https://docs.snowflake.com/en/release-notes/2026/other/2026-02-24-snowflake-postgres-ga) |
| 2024–2026，ClickHouse | 2024 年 7 月 PeerDB 加入，为 ClickPipes 提供 PG CDC 技术。2026 年 1 月 ClickHouse 公布托管 PG 并收购 LLM 可观测性项目 Langfuse。11 月 Managed Postgres 在 AWS GA，同时宣布收购 Xata，分支、克隆和缩到零是公布的集成方向。 | 打通 PG 事务、到 ClickHouse 的增量分析，以及应用与 AI 可观测性。[PeerDB](https://clickhouse.com/blog/clickhouse-welcomes-peerdb-adding-the-fastest-postgres-cdc-to-the-fastest-olap-database) · [Langfuse 与托管 PG](https://clickhouse.com/blog/clickhouse-raises-400-million-series-d-acquires-langfuse-launches-postgres) · [Managed Postgres 与 Xata](https://clickhouse.com/blog/managed-postgres-ga-xata-acquisition) |
| 2020–2026，EDB | 2020 年完成对 2ndQuadrant 的收购。2026 年 11 月宣布收购提供 ClickHouse 企业软件与服务的 Altinity，随后公布面向 PostgreSQL 和 Iceberg 的 EDB Postgres AI 治理能力。 | 将企业 PG 支持、独立分析计算和湖上治理纳入同一产品体系。[2ndQuadrant](https://www.enterprisedb.com/press-releases/edb-completes-acquisition-2ndquadrant-becomes-largest-dedicated-provider-postgresql) · [Altinity](https://www.enterprisedb.com/press-releases/edb-acquires-altinity-bring-together-two-leading-open-source-databases-advancing-its) · [EDB Postgres AI](https://www.enterprisedb.com/press-releases/edb-advances-its-sovereign-intelligence-data-system-launching-agent-governance) |
| 2019–2026，Microsoft Azure | 2019 年收购 Citus Data。2026 年正式发布的 Azure Database for PostgreSQL Elastic Clusters 是 Flexible Server 上的托管 Citus，可按行或 schema 分片，集群级 DDL 走协调节点。Azure HorizonDB 同年作为独立的 PostgreSQL 云产品发布。 | 将分片、多租户扩展与不同存算架构带入托管服务。Elastic Clusters 承接 Cosmos DB for PostgreSQL 的技术路线。[Citus 收购](https://www.citusdata.com/blog/2019/01/24/microsoft-acquires-citus-data) · [Elastic Clusters 架构](https://learn.microsoft.com/en-us/azure/postgresql/elastic-clusters/concepts-elastic-clusters) · [Cosmos DB for PostgreSQL](https://learn.microsoft.com/en-us/azure/cosmos-db/postgresql/concepts-benefits-database-postgresql) · [HorizonDB 发布](https://learn.microsoft.com/en-us/partner-center/announcements/2026-november#azure-horizondb-now-generally-available) |
| 2025–2026，Tiger Data、Supabase 和 PlanetScale | Timescale 公司更名为 Tiger Data，扩展继续名为 TimescaleDB。Supabase 在 2024 年收购 Oriole 团队，2026 年将 OrioleDB 存储引擎开放公测。PlanetScale 在 2025 年发布托管 Postgres GA，2026 年预览分片方案 Neki。 | 三条路线分别侧重时序与多模检索、完整的应用后端、托管集群的分片和开发工作流。[Tiger Data 更名](https://www.tigerdata.com/blog/timescale-becomes-tigerdata) · [Oriole 收购](https://supabase.com/blog/supabase-acquires-oriole) · [OrioleDB 公测](https://supabase.com/blog/orioledb-public-beta) · [PlanetScale Postgres](https://planetscale.com/blog/planetscale-for-postgres-is-generally-available) · [Neki](https://planetscale.com/changelog/neki) |

云与自托管生态还有两条清晰的路线。AWS 在 RDS PostgreSQL、Aurora PostgreSQL 和具有 PostgreSQL 兼容接口的 Aurora DSQL 上服务不同场景。Google AlloyDB 把列式分析、检索和湖表访问接入托管兼容数据库。自托管发行如 Pigsty 提供 PG、扩展包和运维编排，CloudNativePG 把部署和生命周期纳入 Kubernetes。协议或 SQL 兼容程度、可装扩展、复制面和存储控制方式随方案变化。[Aurora DSQL 接口](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with.html) · [AlloyDB Iceberg](https://cloud.google.com/blog/products/databases/direct-iceberg-access-in-alloydb) · [Pigsty v4.6](https://github.com/pgsty/pigsty/releases/tag/v4.6.0) · [CloudNativePG](https://www.cncf.io/projects/cloudnativepg/)

这两年的动向可以归成三条：内核继续改善在线维护、I/O 和逻辑复制，降低使用 PostgreSQL 作为事务源的成本。扩展让向量、全文、时序和部分分析计算更接近事务数据。厂商则把精力投入分支与弹性、面向 Agent 的应用后端，以及从事务库到独立分析系统的数据通路。对比方案时，PG 协议是接入层，共享存储、查询下推、异步 CDC 副本和湖表直读分别决定新鲜度、资源隔离与运维边界。

并购公告给出了业务动机。Databricks 用 Neon 补在线事务与应用开发，用 Mooncake 推进实时分析。Snowflake 借 Crunchy Data 建托管事务数据库，并沿用 PG 接口暴露 Iceberg。ClickHouse 分别通过 PeerDB 和 Xata 补上低延迟摄取与数据库开发工作流。由这些动作可推断，成熟的 PG 接口降低了客户沿用已有代码和工具的成本。企业间竞争也延伸到接口背后的存储、弹性、可靠性和数据接入。[Databricks Neon](https://www.databricks.com/company/newsroom/press-releases/databricks-agrees-acquire-neon-help-developers-deliver-ai-systems) · [Mooncake](https://www.databricks.com/blog/mooncake-labs-joins-databricks-accelerate-vision-lakebase) · [Crunchy Data](https://www.crunchydata.com/blog/crunchy-data-joins-snowflake) · [PeerDB](https://clickhouse.com/blog/clickhouse-welcomes-peerdb-adding-the-fastest-postgres-cdc-to-the-fastest-olap-database) · [Xata](https://clickhouse.com/blog/managed-postgres-ga-xata-acquisition)

## 九、Aurora PostgreSQL 与 Neon 的架构和生态

### Aurora PostgreSQL 怎样复用 AWS 的存储和分析服务

Aurora PostgreSQL 兼容版于 **2017 年 10 月**正式发布。Aurora 的早期设计论文指出，传统云部署在数据库和存储间传输日志与数据页，网络容易变成高吞吐事务的瓶颈。Aurora 将 redo 处理下沉到分布式存储，让计算端主要发送日志，由存储层持久化和维护页面。它也按存储副本做故障恢复和读节点扩展。随后不同形态分别补充弹性计算、分片写入及湖仓分析。[Aurora PostgreSQL 首次 GA](https://aws.amazon.com/blogs/aws/now-available-amazon-aurora-with-postgresql-compatibility/) · [Aurora SIGMOD 设计论文](https://www.amazon.science/publications/amazon-aurora-design-considerations-for-high-throughput-cloud-native-relational-databases)

标准 Aurora PostgreSQL 的同区域集群使用共享集群卷，数据由存储层跨三个可用区复制。一个 writer 承接写入，同一集群最多可配十五个 reader，每个实例各有计算和缓存。共享卷有利于快速增设读节点及故障时提升既有 reader。读节点可有可见性延迟。Aurora Global Database 为跨区域读访问与灾备提供异步存储复制，辅助区域使用自己的集群卷。这一层服务的是 Aurora 的事务数据库，本地 RDS 的 `rds_duckdb` 则另有自己的分析列存表示。[Aurora 复制架构](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Replication.html) · [存储冗余](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Overview.StorageReliability.html)

| 日期和能力 | 为什么这么做 | 使用条件与代价 |
| --- | --- | --- |
| 2024-11，Aurora Serverless v2 支持 0 ACU | 保留持久集群卷，用可调的计算规格覆盖波峰，低频环境可在空闲时暂停 | 计算按设置范围调整。唤醒有延迟，启用逻辑复制、Redshift Zero-ETL 等配置时，相关实例可能无法暂停。[自动暂停条件](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html) |
| 2024-10，Aurora PostgreSQL Limitless GA | 单 writer 成为瓶颈时，用 Router 和 Shard 把可分片的写入、存储与并行查询分散到多节点 | 需要设计分片键、共置表关系与查询路由策略。它有自己的 PG16 内核分支及受支持功能清单，Global Database、普通 reader 和 Zero-ETL 等能力按清单确定。[Limitless 架构与 GA](https://aws.amazon.com/blogs/aws/amazon-aurora-postgresql-limitless-database-is-now-generally-available/) · [功能限制](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/limitless-reqs-limits.html) |
| Apache Iceberg 和 Parquet 湖表直查，2026-09 GA | 同一个 PG 应用需要联查当前业务状态和历史数据，`aurora_analytics` 以 FDW 和内嵌 DuckDB 读取 S3 上的 Iceberg 或 Parquet，避免先复制整张历史表到 Aurora | Aurora PostgreSQL 17.11+ 或 18.6+，含受支持的 Serverless。可通过 S3 URI、S3 Tables 或 Glue Data Catalog 定义只读外表。计算运行在执行语句的 Aurora 节点，读到的湖表版本由表快照决定，可与本地表联接，在 writer 把结果写回 PG。[GA](https://aws.amazon.com/about-aws/whats-new/2026/09/aurora-postgresql-query-apache-iceberg-and-parquet/) · [执行机制](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-analytics-how-it-works.html) |
| Aurora PostgreSQL → Redshift，2024-10 GA | 让单独的数仓承接大扫描、复杂 BI 和多源分析，把整库复制和增量摄取交给 AWS | 先装载基线，再异步应用变更，分析读取目标仓库中已应用的数据。可选的源版本、目标类型及区域受产品矩阵限制。[Redshift Zero-ETL](https://aws.amazon.com/blogs/database/amazon-aurora-postgresql-zero-etl-integration-with-amazon-redshift-is-generally-available/) |
| Aurora PostgreSQL → SageMaker Lakehouse，2025-10 GA | 不同分析与机器学习工具可通过统一目录访问已摄取的业务数据 | Glue 管理目录，数据以 Redshift Managed Storage 为底座，经 Iceberg 接口访问。这一集成维护目标副本。[SageMaker Lakehouse 集成](https://aws.amazon.com/blogs/big-data/aurora-postgresql-zero-etl-integration-with-amazon-sagemaker/) |
| Aurora PostgreSQL → S3 Tables，2026-12 Preview | 让业务表增量进入由 AWS 托管的 Iceberg 表，方便湖上多引擎共享 | 先全量装载，再异步应用受支持的行和结构变更，可按文档选择源表。[S3 Tables Preview](https://aws.amazon.com/about-aws/whats-new/2026/12/aurora-postgresql-s3-tables-preview/) |

直查湖表和向外同步可以并用。把少量历史数据与当前记录联查，外表路径的使用门槛低。把许多系统的数据用于长时间 BI，独立的 Redshift 或湖仓计算可隔离资源，但 CDC 进度会成为数据新鲜度的一部分。Aurora 的外表设计还连接了 Glue 与 Iceberg REST 目录，避免每个应用维护文件清单及其访问凭据。[Aurora 外表](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-analytics-foreign-tables.html) · [Zero-ETL 区域和版本](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Concepts.Aurora_Fea_Regions_DB-eng.Feature.Zero-ETL.html)

`aurora_analytics` 的联查与当前 PostgreSQL 会话在同一进程，可看到本会话对本地表的未提交写入。外部 Iceberg 数据仍按湖表快照读取。Aurora 用关联到集群的 IAM 角色读 S3，可在实例本地缓存热数据，多个会话可复用。`aurora_analytics.query_mem` 限定查询工作内存，线程数据此调整，较大的中间结果可溢写到该实例的本地盘。因此外表的大扫描也会争用执行实例上的计算与 I/O，查询节点的选择是负载隔离的一部分。[Aurora 进程、快照和缓存](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-analytics-how-it-works.html)

2025 年 4 月 Aurora 支持 `pgvector` 0.8.0，迭代扫描可在应用过滤后继续扩大向量候选。2026 年 6 月 Aurora PostgreSQL 18.3 GA。同年 12 月推出三项预览。PG17+ 在 Ohio、Frankfurt、Mumbai 试点**可写数据库分支**，使用写时复制、独立端点和可归零的计算。**Data groups** 在同一集群中提供租户级密钥和恢复、迁移管理。PG19 在 RDS Database Preview Environment 提供测试，包含全文 BM25 等扩展。已有的 Aurora 集群卷克隆与这次上线的分支管理和生命周期接口分别使用。[pgvector](https://aws.amazon.com/about-aws/whats-new/2025/04/pgvector-0-8-0-aurora-postgresql/) · [PG18](https://aws.amazon.com/about-aws/whats-new/2026/06/amazon-aurora-postgresql-major-version-18/) · [分支预览](https://aws.amazon.com/about-aws/whats-new/2026/12/aurora-postgresql-branching-preview/) · [分支限制](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-branching-limitations.html) · [Data groups](https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-aurora-data-groups/) · [PG19 预览](https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-aurora-postgresql-19-rds-database-preview/)

AWS 将当前分支预览用于开发和测试。每个分支运行单个 Aurora Serverless 实例，继承父集群参数，文档规定 1 小时至 90 天的 TTL，当前没有多可用区故障转移、自动备份及 SLA。这样能较快派生可写的测试环境，生产副本则按所需的高可用和恢复能力配置。[分支限制与配额](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-branching-limitations.html)

**Aurora DSQL** 在 2025 年 5 月 GA，是 AWS 单独提供的分布式事务服务。它用乐观并发控制、IAM 和多区域主动-主动拓扑处理跨区域事务。2026 年发布记录显示，它逐步加入序列、`jsonb`、外键、部分索引、PL/pgSQL 及审计日志。应用依赖的扩展、DDL、锁和事务限制仍按 DSQL 的兼容范围核对。2026 年 7 月 8 日 DSQL 向 Kinesis 发布变更的 CDC 能力 GA，给应用提供异步下游。[DSQL 发布记录](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/release-notes.html) · [PostgreSQL 兼容范围](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with.html) · [DSQL CDC](https://aws.amazon.com/about-aws/whats-new/2026/07/amazon-aurora-dsql-cdc-ga/)

**AWS 的 DuckDB 布局**还包括 2026 年 8 月宣布收购 DuckLabs，DuckDB Foundation 继续管理项目及其 MIT 开源许可。12 月 AWS 推出 Athena powered by DuckDB 和 DuckDB Scales 的预览，并公开了更多 AWS 服务的相关计划。Athena 的查询服务、DuckDB 的分布式扩展方向，以及 Aurora 中的湖表 FDW，分别服务不同的执行入口。[AWS 收购公告](https://aws.amazon.com/blogs/big-data/aws-and-ducklabs-building-the-future-of-analytics-together/) · [DuckDB Foundation FAQ](https://duckdb.org/faq) · [DuckDB Scales](https://duckdb.org/2026/12/01/duckdb-scales)

### Neon 怎样把托管 PostgreSQL 做成应用后端

Neon 官方历史从 **2021 年首次提交、2022 年技术预览**到 **2024 年 4 月 GA**。其团队解释，开发工作已采用 Git 和自动部署预览，当数据库复制还依赖整库搬运时，每次改 schema 或开测试环境都成本较高。把计算与可按历史位置读取的存储分开，让短生命周期项目可以共享父数据并按需开计算。这些能力后来成为 Databricks Lakebase 的基础。Neon 则继续加上认证、对象存储、函数和部署集成，处理应用发布时需要同步创建的一组后端资源。[Neon 项目历史](https://neon.com/about-us) · [Neon Backend 发布背景](https://neon.com/blog/neon-backend-is-ga)

Neon 将有状态的 WAL 和 PG 页面放到 Safekeeper、Pageserver 与对象存储，将 PG 执行端做成可替换的计算。每个分支可开自己的读写端点及只读计算，初始化时从父分支共享历史页面，后续写入按分支保存。单个分支的只读节点使用已有存储，可横向增加查询容量。计算故障可通过重新启动和重连恢复，高可用的热备计算切换在 Neon 产品矩阵中仍列为计划。排查「扩了读计算为什么没有增写吞吐」时，应先辨认扩的是同一个分支的 reader，还是应用主动把写入分布到不同数据集。[架构](https://neon.com/docs/introduction/architecture-overview) · [只读节点](https://neon.com/docs/introduction/read-replicas) · [分支](https://neon.com/docs/introduction/branching) · [高可用](https://neon.com/docs/introduction/high-availability) · [产品矩阵](https://neon.com/docs/introduction/neon-and-lakebase)

| 近两年的动作 | 解决的问题与适用边界 |
| --- | --- |
| Vercel Postgres 用户迁往 Neon，分支接入部署预览 | PR 测试可使用独立 PG 分支和短生命周期环境，避免多名开发者写同一个测试库。团队仍需控制生产数据在预览环境中的使用权限。[Vercel](https://vercel.com/docs/postgres) · [Neon 部署集成](https://neon.com/docs/guides/vercel-overview) |
| PG18 在 2026-05 GA，PG19 在 2026-11 与上游同日开放新项目 | 应用可较快采用上游版本。已有项目的缺省版本、升级路径及扩展版本由 Neon 单独管理。[PG18](https://neon.com/docs/changelog/2026-05-01) · [PG19](https://neon.com/docs/changelog/2026-11-20) · [版本支持](https://neon.com/docs/postgresql/postgres-version-support) |
| 2026-09 Neon Backend GA | 将 PG、S3 兼容对象存储、函数、Managed Better Auth、AI Gateway 和 Data API 组合为后端。客户端可通过以 PostgREST 与 RLS 为基础的 HTTP API 访问数据，常规数据库服务仍可使用 PG 协议或 Neon 的 Serverless 驱动。[Backend GA](https://neon.com/blog/neon-backend-is-ga) · [发布记录](https://neon.com/docs/changelog/2026-09-18) |
| Electric 团队 2026-08 加入，Neon Realtime 2026-10 公测 | 在应用中订阅查询结果更新，降低用户界面轮询成本。Realtime SQL 订阅、数据库驱动、Data API 和逻辑复制分别有各自的权限和使用范围。[Electric](https://neon.com/blog/electric-joins-neon) · [Realtime](https://neon.com/docs/realtime/overview) |
| 2026 年 11 月文档中的 Lakebase Search | `lakebase_vector`、`lakebase_text` 和 `lakebase_tokenizer` 将向量与关键词检索接进 PG SQL，索引随存储持久化。该方式省去将源数据持续同步到另一套搜索服务的步骤。计算唤醒后的首批查询仍可能因加载索引而变慢。[Lakebase Search](https://neon.com/docs/ai/lakebase-search) |
| 逻辑复制与托管分析能力调整 | 可用 publication 和逻辑复制向外接入其他系统。长时间连接的订阅方会影响空闲暂停。2026-12 Neon 停止开放新的 `pg_mooncake` 和 `pg_duckdb` 安装，既有安装可继续运行，维护者公开的后续方向是存储层实时分析。[Neon 逻辑复制](https://neon.com/docs/guides/logical-replication-neon) · [两扩展的 Neon 托管状态](https://neon.com/blog/pg-mooncake-is-gone-long-live-mooncake) |

### Databricks Lakebase 比 Neon 多出的湖仓集成

两者使用同一套 Lakebase PostgreSQL 数据库基础。Neon 面向开发者的交付重点是数据库分支、部署预览和应用后端。Databricks 的交付重点是把事务服务、跨域分析与企业治理接起来。因此关键差异在于**湖仓读取、反向同步、变更流和权限审计**，单看 Serverless、PG 版本或分支能力很难判断产品适用性。[Neon 与 Databricks Lakebase 对照](https://neon.com/docs/introduction/neon-and-lakebase)

| 湖仓集成 | 数据方向与机制 | 背后的考量 |
| --- | --- | --- |
| **通过 Unity Catalog 查询 Lakebase 表** | 在 Unity Catalog 注册查询入口。Lakehouse//RT **Beta** 在独立分析计算上读取事务存储和一致快照，免建业务表复制管道。普通联邦查询也可注册并查询，具体计算会占用 PG 实例 | 让分析读取当前业务状态，同时把扫描负载与在线交易隔离。应确认使用的是 RT 路径以及对象、类型、版本是否受支持。[RT 查询和限制](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| **Synced Tables** | Lakehouse → Lakebase。把已治理的湖表装入 PG 服务侧的托管同步表，按快照、触发或持续模式刷新 | 将湖上大扫描预先算好，让在线应用以 PG 主键查询低延迟读取客户特征、风控名单或推荐结果，用一份服务侧副本换取稳定的读取延迟。[Synced Tables](https://docs.databricks.com/aws/en/oltp/projects/sync-tables) |
| **Change Data Feed** | Lakebase → Delta。行级变更持续发布为受管理的 Delta 历史表，当前为 Public Preview | Data Feed 为审计、下游流处理和事件消费保留「发生了什么」。RT 直读适合回答「现在是什么」。[Lakebase CDF](https://docs.databricks.com/aws/en/oltp/projects/lakebase-cdf) |
| **目录、权限与审计** | Unity Catalog 管理注册表的发现、分析访问权限及相关治理，平台可结合访问事件或审计日志。直接连接事务端时，访问还取决于 Databricks 身份、PG 角色和 PG 对象权限 | 在湖仓入口复用数据治理和审计流程。要覆盖整条链路，应同时看 Unity Catalog 授权、Lakebase 连接身份和 PG 内权限，以及各端产生的审计事件。[RT 权限](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) · [Lakebase 连接](https://docs.databricks.com/aws/en/oltp/projects/connect) · [Databricks 审计日志](https://docs.databricks.com/aws/en/admin/system-tables/audit-logs) |

## 十、腾讯 TDSQL PostgreSQL 及周边生态

### 分片 TDSQL、共享存储 TDSQL-C 和托管 PostgreSQL

腾讯公开的技术回顾将这条路线追溯到 2008 年内部使用单机 PostgreSQL 的阶段。业务容量增长后，团队开发可横向扩展的分布式事务执行。2019 年以 **TBase** 开源，项目说明列出 Postgres-XL 作为技术来源，使用协调节点、数据节点和 GTM 管理全局事务。2020 年 12 月腾讯云将分布式 HTAP 数据库 TBase 更名为 **TDSQL PostgreSQL 版**。TDSQL-C PostgreSQL 的公开架构则把日志持久化和更新放入多计算节点共享的存储，用于单集群扩读和计算故障接管。分片节点和共享存储计算节点承担的扩展职责不一样。[腾讯团队技术回顾](https://developer.cloud.tencent.com/article/1864503) · [TBase 架构](https://github.com/Tencent/TBase) · [TDSQL PostgreSQL 产品动态](https://main.qcloudimg.com/raw/document/product/pdf/1129_91698_cn.pdf#page=5) · [TDSQL-C PostgreSQL 架构](https://cloud.tencent.com/product/tdcpg)

| 产品线 | 设计与解决的问题 | 取舍与现状 |
| --- | --- | --- |
| **TDSQL PostgreSQL 版** | 历史产品同时提供集中式与分布式形态。分布式形态由 CN 处理接入、解析、优化和分发，DN 管理按分布键切分的数据，需要全局事务协调。TBase 社区项目可用于理解这一技术来源 | 合理分布键能增加容量、可分片写入和并行查询吞吐。缺少分布键的查询可能全节点发送请求，跨分片 Join、更新和事务要付网络与协调开销。腾讯公告自 2026-10-30 下线公有云新购与新建，既有客户及公告列出的部署形态继续服务。[架构](https://cloud.tencent.com/document/product/1129/51089) · [形态选择](https://cloud.tencent.com/document/product/1129/56381) · [查询优化](https://cloud.tencent.com/document/product/1129/39825) · [TBase](https://github.com/Tencent/TBase) · [下线公告](https://cloud.tencent.com/announce/detail/2330) |
| **TDSQL-C PostgreSQL** | 计算分离，底层使用 Raft 多副本存储，同集群计算共享底层数据。适合增添读计算、减少扩读时的数据重分布，设计更接近 Aurora 的区域共享集群卷 | 扩读主要增加计算，依然受共享 I/O 容量与单写者约束。旧 TDSQL-C PG 服务有向云数据库 PostgreSQL 迁移的公告。腾讯 2026 年在 TDSQL-C 系列展示 Branch 和 Serverless，PG 分支的开放范围按具体产品文档确认。[TDSQL-C 架构](https://cloud.tencent.com/product/tdcpg) · [旧服务公告](https://cloud.tencent.com/document/product/1556/121930) · [团队技术发布](https://developer.cloud.tencent.com/article/2729750) |
| **腾讯云数据库 PostgreSQL** | 按实例提供托管 PG、高可用、备份和常用扩展。2025 年 9 月发布 PG18，2026 年 11 月发布 PG19 支持，2026 年 7 月产品动态公布 DuckDB 加速 | 用户可以保留常规 PG 运维和事务语义，根据实例规格与版本选加速能力。大版本上线和插件/参数可用性分别看动态和扩展矩阵。[PG18 公告](https://cloud.tencent.com/announce/detail/2140) · [产品动态](https://cloud.tencent.com/document/product/409/48651) · [扩展矩阵](https://cloud.tencent.com/document/product/409/75121) |

TBase 生态还演进出 **TDSQL-A**，历史公开材料描述 TBase V2 上的列存、向量化和 MPP 分析，服务大范围扫描和并行聚合。这个历史设计解释了腾讯为何同时投资分布式事务和独立分析，现售产品和能力范围应从各自的服务文档确认。[TDSQL-A 团队分享](https://developer.cloud.tencent.com/article/1836289)

### TencentDB DuckDB 加速、湖仓及应用后端

| 入口 | 怎样使用 | 什么时候有优势 |
| --- | --- | --- |
| **腾讯云 PG 的 `pg_lake` 与 DuckDB 列存** | `CREATE TABLE … USING duckdb` 创建原生列存入口，可直接写入；也可对 PG heap 建 `_duckdb_sync` 镜像，通过后台同步保留原表写入。`Custom Scan (Query Pushdown)` 表示整句下推，`Foreign Scan` 路径可只委托部分扫描 | 全句下推可减少 PG 与 DuckDB 边界上的中间结果，直接列存适合分析数据，镜像适合存量业务。镜像新鲜度可查同步状态及 LSN，SQL 是否整句下推以执行计划为准。[DuckDB 加速指南](https://cloud.tencent.com/document/product/409/134732) |
| **`cos_fdw`、`starrocks_fdw`、`pgvector` 和 `tencentdb_ai`** | 通过外表读 COS 对象或联查 StarRocks，向量索引和 AI SQL 按扩展能力调用 | 已有 PG 报表可接低频外部数据，常用分析计算也可移到专用 StarRocks。外表读取取决于网络、权限、远端负载和支持的下推功能。[COS FDW](https://cloud.tencent.com/document/product/409/73657) · [StarRocks FDW](https://cloud.tencent.com/document/product/409/111197) · [扩展介绍](https://cloud.tencent.com/document/product/409/75121) |
| **Oceanus / WeData → DLC** | Flink CDC 从业务 PG 做初始摄取并跟踪 WAL，`iceberg-dlc` sink 将增量形成 COS 上的 Iceberg 表，查询由 DLC 等湖仓计算执行 | 能做跨库汇聚、乱序事件处理和业务变更加工，并隔离源库和湖上分析。需管理复制位点、消费延迟、目标提交和小文件。[Oceanus PG CDC](https://cloud.tencent.com/document/product/849/139463) · [Iceberg DLC sink](https://cloud.tencent.com/document/product/849/139509) · [DLC](https://cloud.tencent.com/product/dlc) |
| **CloudBase PostgreSQL** | 基于 PG17 提供 PostgREST、RLS、身份认证以及函数和对象存储等应用后端。2026 年 11 月环境分支文档标为 Private Alpha | 面向需要快速上线完整应用的团队，可隔离数据库和后端配置，部署路线可与 Neon 的 BaaS 对照。[PostgreSQL GA](https://docs.cloudbase.net/changelog/updates/postgresql-ga) · [产品概览](https://docs.cloudbase.net/quick-start/pg-overview) · [分支状态](https://cloudbase.cloud.tencent.com/blog/2026/11/10/agent-default-cloud-backend) |
| **TDSQL Nexa** | `NTS` 纳管数据、跨引擎索引同步和实时入湖。分析入口可讲 PostgreSQL 协议，数据层包含 Lance、Iceberg 和 COS | 适合把关系记录、文档、向量和非结构化数据交给不同引擎处理，又希望保留统一的访问方式。PostgreSQL 协议在这里解决客户端接入，物理架构见第六节。[Nexa 架构](https://cloud.tencent.com/document/product/1845/139495) · [产品动态](https://cloud.tencent.com/document/product/1845/139493) |

## 十一、从约束出发理解架构选型

### 为什么同一类问题会有不同的技术路线



**为什么都喜欢用 DuckDB，但接进去以后形态不同。** 列式读取、向量化算子、Parquet 等文件访问和可嵌入的 C/C++ 引擎可以复用，产品的主要工程投入随之转向数据怎么送进去、权限怎么沿用、何时可见。`pg_duckdb` 按需把 PG 行存等数据送入分析算子，适合想省建表和同步维护的查询，但扫描仍有逐批读 PG 及转换开销。`rds_duckdb` 将这个成本前移到持续维护列存，反复扫同一批表时可以摊薄。Aurora 则用同一类引擎解决外部湖文件读取，尽量避免把历史数据搬回事务库。[DuckDB 嵌入模型](https://duckdb.org/why_duckdb) · [pg_duckdb](https://github.com/duckdb/pg_duckdb) · [RDS 增量应用](external/rds_duckdb/src/replication.cpp) · [Aurora 湖表直读](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/query-iceberg-and-parquet-data.html)

**为什么 Databricks 愿意重做存储，其他产品继续用同步。** 独立 CDC 目标可以按下游需求改 schema、做清洗、保留一份长历史，重建与运维也可在目标系统单独进行。它很适合发布有独立生命周期的分析数据。代价是从事务提交到分析可见要经过解码、传输、应用和发布，频繁的小更新还会产生查找、删除标记及压实成本。Databricks 的 Mooncake 复盘明确指出了这种写放大。LTAP 围绕「按原事务快照查询当前状态」设计，由分析节点读共享存储中已经生成的列式表示，再按查询快照合入尚未物化的变化。这样改变了**新鲜度约束的所在位置**。复制进度让位于查询时的快照和增量读取，存储实现和两侧的版本管理更复杂。若下游想消费事件、重放和做状态计算，CDF、Flink 或 Kafka 仍提供单独的价值。[Mooncake 维护者复盘](https://neon.com/blog/pg-mooncake-is-gone-long-live-mooncake) · [Lakebase LTAP](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) · [RT 快照](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) · [Flink 容错](https://nightlies.apache.org/flink/flink-docs-stable/docs/learn-flink/fault_tolerance/)


**为什么云厂商在各自的平台上做出这些差异。** Databricks 从湖仓进入应用层，需要应用能用 PG 协议写回，并让生产数据迅速进入已有的 SQL、Agent 和治理工作流，Neon 提供了适合产品化的事务存储及分支基础。AWS 已有 Aurora、S3、Glue 和 Redshift，两个方向各有现成承接方。应用要读湖，就把 DuckDB 放在 Aurora 端，集中分析要读业务数据，就让湖仓或 Redshift 承接复制。火山 AIDAP 文档把生成分析表、开启同步和关闭同步做成显式操作，可以推导它首先解决应用团队接入分析数据的运维成本。腾讯 Nexa 的公开架构面向宽表、文档、向量和非结构化数据，共同命名和权限是跨引擎使用的基础。各家选择的入口与它已经拥有的存储、计算和客户工作流相关。[Databricks 首发](https://www.databricks.com/blog/announcing-lakebase-public-preview) · [AWS 分析接入](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/zero-etl.html) · [火山生成分析表](https://docs.volcengine.com/docs/aidap/lakebase-generating-analysis-table?lang=zh) · [腾讯 Nexa 架构](https://cloud.tencent.com/document/product/1845/139495)

### 把这些取舍落实到容量、延迟和恢复

下表把公开架构映射到常见的业务约束。「为什么适合」与成本是根据架构推导的，厂商明确披露的产品目标和适用范围见各自引用。

| 最先遇到的约束 | 为什么会采用这种做法 | 成本落在哪里 |
| --- | --- | --- |
| **业务 SQL 改动要小，报表开始拖慢事务** | `rds_duckdb` 在已有 PostgreSQL 接口背后添加列存副本与自动路由，把查询和本地列存同步部署到独立分析只读实例 | RDS 的磁盘、缓存与同步按实例承担。严格写后读还要看目标位点和回退策略。[RDS 分析只读](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/add-a-duckdb-read-only-instance) |
| **少量联查跨越 PG、文件、历史湖表** | `pg_duckdb` 或 Aurora 的 DuckDB FDW 让应用和现有驱动继续通过 PG 连接发起查询，按需连接外部数据。取得所需列和范围后，本地引擎完成计算 | 避免长期维护物化副本，换来查询时的对象读取、网络与执行资源消耗。多源查询可见性分别取决于各数据源的快照或读取规则。[pg_duckdb](https://github.com/duckdb/pg_duckdb) · [Aurora 直查湖数据](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/query-iceberg-and-parquet-data.html) |
| **多引擎需要独立权限访问同一份分析数据** | `pg_mooncake`、Aurora → S3 Tables 或火山 AIDAP 的分析表同步把业务变更移交给湖；Flink 在业务上需要实时转换时承担状态、窗口和关联。用 Iceberg 等格式发布快照，再用 Catalog 给各引擎同一张表的名字和提交入口 | 物化副本允许单独调计算和保留期限，但要为摄取延迟、重放、更新/删除语义、压实及文件保留负责。Catalog 还能集中发放访问凭据，前提是引擎和存储路径落实授权。[Mooncake 架构](https://github.com/Mooncake-Labs/pg_mooncake/blob/v0.3/docs/ARCHITECTURE.md) · [AIDAP 分析表](https://docs.volcengine.com/docs/aidap/lakebase-generating-analysis-table?lang=zh) · [Iceberg REST](https://iceberg.apache.org/docs/latest/rest-protocol/) |
| **必须在独立分析计算上尽快看到刚提交的交易** | Databricks LTAP 把行列表示和事务可见性放到共同的存储链路，通过查询快照和增量合并缩短从提交到分析可见的间隔 | 存储服务需要管理列式物化、快照、近期变更和多引擎权限。使用 RT Beta 前应核对查询支持和组织治理要求。[LTAP 架构](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) · [RT 限制](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| **许多应用、PR 或 Agent 环境偶尔活跃，仍需持久化** | Neon 与 Databricks Lakebase 用存算分离保留数据，再按环境建立计算与分支 | 计算归零可能引入唤醒时间。生产数据在开发或沙箱的分支需明确权限和保留策略。[Neon 分支](https://neon.com/docs/introduction/branching) · [Lakebase 计算配置](https://docs.databricks.com/aws/en/oltp/projects/manage-computes) |
| **一个主节点的事务写入或容量已到上限** | TDSQL 分布式版、Citus 和 Aurora Limitless 把数据与工作按键分布到多个 shard。扩 reader、缩到零、共享 Catalog 分别解决读容量、空闲利用率和数据发现 | 分片后需要一起设计分片键、事务范围、跨分片查询和迁移。分布偏斜时单个 shard 仍可达到瓶颈。[TDSQL 分布式架构](https://cloud.tencent.com/document/product/1129/51089) · [Citus](https://github.com/citusdata/citus) · [Aurora Limitless](https://aws.amazon.com/blogs/aws/amazon-aurora-postgresql-limitless-database-is-now-generally-available/) |

**用一笔退款把几个约束拆开。** 退款提交后，用户查看订单详情要求读到自己的写入，适合走能确认可见性的 PG 读路径。营业看板可以容纳秒级的可见性延迟，就可以用已同步的列存，测量从提交到 SQL 首次读到退款的时间。若看板要求查到查询开始前已提交的结果，同时又想隔离扫描算力，才有理由评估 LTAP 直读。财务离线审计更在意整个结算周期可回放，适合把变更写成带保留策略的 Delta 或 Iceberg 分析表。风控要持续关联支付、订单、退款的事件时间，Flink 的状态和迟到处理这时才有价值。[RDS 路由一致性](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/use-the-rds-duckdb-extension/) · [Lakehouse//RT 快照](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) · [Lakebase CDF](https://docs.databricks.com/aws/en/oltp/projects/lakebase-cdf) · [Flink 事件时间](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/)

对这几条路径分别测量，才能检验架构取舍。高峰期上报源库 P99 提交延迟、分析 P99 和可见性延迟，可以看出隔离是否生效。增加 RO 时同时测新增节点初始化时长、复制或共享存储带宽和同步追赶时间，可以判断瓶颈属于节点还是存储层。对分支与缩到零则分别测建分支速度、首次连接时间和缓存热身后的查询表现。这样能将「实时」「弹性」「共享」等产品说法还原为业务可验证的指标。

## 十二、Ray 在湖仓与 AI 计算中的位置

### Ray 是什么，为什么需要它

**Ray 是运行分布式 Python 任务和有状态 worker 的开源框架。** 它源于 UC Berkeley 的研究，2018 年 OSDI 论文讨论的是强化学习一类工作负载，仿真、采样、训练和服务之间有动态依赖，工作单元也有不同的时长和资源需求。现在同一模型常用于大规模文档、图片、视频、LLM 等处理。把这些步骤放在一个资源规格相同的进程池里，CPU 解码时 GPU 会等待，模型也可能被反复加载。Ray 分别调度各阶段的任务和常驻模型，在集群中让 CPU、GPU 以及 I/O 阶段并行推进。一个阶段的输出数量和内存开销随数据不同而变化，例如解码后的视频远大于压缩输入。Ray Data 的设计让任务和可运行的算子并发随数据流与可用资源调整，减少按固定分区或固定资源配比运行时的闲置。[Ray OSDI 论文](https://www.usenix.org/conference/osdi18/presentation/moritz) · [Ray Data 异构执行论文](https://arxiv.org/abs/2501.12407v6) · [Ray Data 批推理](https://docs.ray.io/en/latest/data/batch_inference.html)

| 机制 | 怎样做 | 解决的实际问题 |
| --- | --- | --- |
| **Task 与 Actor** | `@ray.remote` 可将函数提交为异步任务，也可将类实例化为有状态 Actor。Actor 的方法在承载其状态的 worker 上执行 | 解码与解析可按批次交给普通任务。模型可在 Actor 启动时加载到设备内，并为后续批次复用，减少加载权重和初始化的次数。[Ray Core 原语](https://docs.ray.io/en/latest/ray-core/key-concepts.html) |
| **ObjectRef 和对象存储** | 上游返回对象引用，作为下游的依赖。较大的中间对象可放节点共享内存，需要跨节点时从持有者所在节点拉取，符合条件的本地读取可以零拷贝 | 大数据块可在 worker 间流动，驱动进程主要传递引用及记录依赖。跨节点传输、序列化和格式转换仍消耗网络与内存。[任务生命周期](https://docs.ray.io/en/latest/core/internals/task-lifecycle.html) · [Ray Data 内部机制](https://docs.ray.io/en/latest/data/internals.html) |
| **分布式调度与资源组** | Head 节点运行 GCS 等控制进程，各节点的 raylet 参与任务调度与数据管理。任务可要求逻辑 CPU、GPU、内存或自定义资源，普通任务可受数据局部性影响。Placement group 一起预留多组资源，可偏向同节点或分散 | 可把 CPU 预处理放到 CPU 池、GPU 推理放到 GPU 池。多个训练或模型并行 worker 可以一起等资源，避免部分启动后长期空等。逻辑资源声明主要用于准入，模型显存仍要按实际峰值核算。[集群构成](https://docs.ray.io/en/latest/cluster/key-concepts.html) · [资源](https://docs.ray.io/en/latest/core/scheduling/resources.html) · [Placement groups](https://docs.ray.io/en/latest/ray-core/scheduling/placement-group.html) |
| **故障和恢复** | Ray 可按策略重试任务或重启 Actor。当对象由任务生成且依赖、所有者等恢复条件满足时，可重放相关任务重建对象。Actor 重启会重跑构造函数，恢复训练或应用状态需可用的 checkpoint | 机器故障后可恢复计算，但已经发生的写表和外部调用需要由目标提交、幂等键或检查点协调。一次调度成功和一次业务结果发布是两件事。[对象容错](https://docs.ray.io/en/latest/core/fault-tolerance/objects.html) · [Actor 容错](https://docs.ray.io/en/latest/ray-core/fault_tolerance/actors.html) |

### Ray Data 怎样串起湖表、文件和 GPU

Ray Data 把数据划成 Arrow 或 pandas **block**，按块调度读取和变换。`Dataset` 先描述惰性计划，由消费或写出触发执行。CPU 读到并处理一块，GPU 阶段便可开始处理，不必等整个输入处理完。`map_batches` 用函数时可分配任务池，用可调用类时可分配 Actor 池，让模型在多批数据间常驻。积压超过调度阈值会对上游施加反压，对象存储压力过大时 Ray 可把对象溢写到磁盘。溢写帮作业继续运行，也会增加 I/O，排序或跨节点重分区还会受 shuffle 影响。[Ray Data 执行及内存模型](https://docs.ray.io/en/latest/data/internals.html) · [批次与 Actor 池](https://docs.ray.io/en/latest/data/api/doc/ray.data.Dataset.map_batches.html)

以给知识库中的 PDF 和视频片段生成向量为例，可以沿下列路径执行。这个例子说明组件分工。

1. **确定输入版本。** Iceberg Catalog 根据表名找到语料表及快照。`ray.data.read_iceberg` 使用 PyIceberg 按快照、过滤条件和列投影规划数据文件，再由读任务并发加载。已有的 Parquet、Lance 或原始对象也可由相应入口读取。[Iceberg 读取](https://docs.ray.io/en/latest/data/loading-data.html) · [Lance 读取](https://docs.ray.io/en/latest/data/api/doc/ray.data.read_lance.html)
2. **分别调度 CPU 和 GPU。** CPU 任务读取对象、解析 PDF 或解码视频并形成批次。GPU Actor 在初始化时装载模型，连续消费批次并输出 embedding、标签和输入 ID。数据块可以边产出边消费，CPU 与 GPU 阶段可以根据各自进度配不同数量的 worker。[批推理](https://docs.ray.io/en/latest/data/batch_inference.html) · [视频批处理示例](https://docs.ray.io/en/latest/ray-overview/examples.html)
3. **发布可追溯的结果。** 输出可用 `write_parquet` 或 `write_lance` 写到对应存储。Iceberg 表可用 Ray Data 2.61 中标为 Alpha 的 `write_iceberg` 按 Catalog 支持范围提交，也可交由已有的 Spark 作业发布。记录输入快照、文档 ID、片段号和模型版本，可以在重跑时定位和去重。结果一旦发布，再由 Trino、DuckDB 或在线检索服务消费。[Ray Data 写入 API](https://docs.ray.io/en/latest/data/api/saving_data.html) · [Iceberg 写入 API](https://docs.ray.io/en/latest/data/api/doc/ray.data.Dataset.write_iceberg.html) · [Lance 写入 API](https://docs.ray.io/en/latest/data/api/doc/ray.data.Dataset.write_lance.html)

这条链路中，**Catalog 管输入表和版本，Iceberg 或 Lance 管文件的提交与快照，Ray 管模型计算和任务资源**。例如，换模型只需按同一个输入快照重跑计算。目标表是否原子发布，以及重试是否产生重复 chunk，取决于写入器和输出表的提交方案。[Iceberg 提交](https://iceberg.apache.org/docs/latest/reliability/) · [Ray Data Iceberg 写入](https://docs.ray.io/en/latest/data/api/doc/ray.data.Dataset.write_iceberg.html)

### Ray 上层库和部署生态

| 项目 | 放在哪一层 | 何时有价值 |
| --- | --- | --- |
| **Ray Core / Data** | Core 调度 Python 函数、Actor 与对象。Data 在其上提供读、变换、批推理和写出 | Core 适用于依赖动态变化的 Python 工作流。Data 适用于有界数据集的多阶段处理，能给 CPU、GPU 算子分别配资源。[Core](https://docs.ray.io/en/latest/ray-core/key-concepts.html) · [Data](https://docs.ray.io/en/latest/data/data.html) |
| **Ray Train / Tune / RLlib** | Train 启动训练进程、设置分布式框架环境并管理训练运行与 checkpoint，Ray 2.51 起默认走 Train V2。Tune 调度多组试验，支持提前结束表现差的配置。RLlib 处理强化学习的采样、环境交互和训练 | GPU 训练的模型算法和算子仍在 PyTorch 等框架内执行。Ray 帮团队组织 worker、试验和多轮采样，也可同时运行多组模型或超参数探索。[Train](https://docs.ray.io/en/latest/train/overview.html) · [Tune](https://docs.ray.io/en/latest/tune/index.html) · [RLlib](https://docs.ray.io/en/latest/rllib/index.html) |
| **Ray Serve / Serve LLM** | Serve 负责部署、副本、请求路由、动态合批及扩缩，Serve LLM 可接 vLLM 等推理实现。vLLM 管模型内部的推理执行、KV 缓存和 token 调度 | 适用于在线请求的模型组合、异构副本或复杂路由。在线成批可提高吞吐，也要把排队时间计入首 token 延迟和尾延迟。[动态合批](https://docs.ray.io/en/latest/serve/advanced-guides/dyn-req-batch.html) · [Ray Serve LLM 与 vLLM](https://www.anyscale.com/blog/high-performance-distributed-inference-ray-serve-llm-vllm-google-kubernetes-gke) |
| **KubeRay / Anyscale** | KubeRay 是 Kubernetes Operator，`RayCluster` 管集群、`RayJob` 管批作业、`RayService` 管长驻服务。Anyscale 提供托管集群、作业和服务 | Kubernetes 负责 Pod 和节点，Ray 负责 Pod 内外的应用级任务、对象与 Actor。托管入口把集群创建、扩缩和运维交给平台。[KubeRay](https://docs.ray.io/en/latest/kuberay/index.html) · [Anyscale 架构](https://docs.anyscale.com/get-started/architecture) |

### Databricks、腾讯和火山怎样接入 Ray

| 产品 | 公开接入方式 | 为什么这样接 |
| --- | --- | --- |
| **腾讯 TDSQL Nexa** | 官方将 Ray 列为 AI 计算引擎的兼容接口，举例为文档解析拆分、视频拆条和转码。NTS 负责异构索引同步和实时入湖，COS 与 Lance、Iceberg 承担湖存储 | 批量模型处理的资源和节奏与事务、SQL 扫描或向量召回不同，因此产品提供各自的计算入口，再组合到同一数据链路。Ray 版本、部署拓扑和具体作业库以产品实际开放的接口为准。[Nexa 架构](https://cloud.tencent.com/document/product/1845/139495) · [Nexa 数据加工场景](https://cloud.tencent.com/document/product/1845/139502) |
| **Databricks** | 经典计算可用 Ray on Spark，在支持的配置下通过 `ray.data.from_spark()` 从 Spark DataFrame 向 Ray 交数据。Ray 结果可经 Unity Catalog Volume 暂存，再由 Spark 写入目录表。AI Runtime 另提供 Ray 作业入口，可从 Unity Catalog Volume 或 SQL warehouse 取数。该入口当前按固定节点数和单一加速器类型执行 | Spark 处理关系型 ETL、过滤和治理接入，Ray 处理 Python 模型与异构任务。同一份平台数据也能服务 Lakebase 应用，Lakehouse//RT 的独立分析计算另有事务快照读取机制。[Spark 与 Ray 互操作](https://docs.databricks.com/aws/en/machine-learning/ray/connect-spark-ray) · [AI Runtime](https://docs.databricks.com/aws/en/machine-learning/ai-runtime/develop-workloads/ray) · [Lakehouse//RT](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| **字节／火山引擎** | MLP 自定义任务提供 Ray On MLP，EMR on VKE 通过 KubeRay 部署 Ray。湖仓一体分析服务 LAS 的 Daft 也以 Ray 调度分布式 Swordfish。字节 Seed 发起了强化学习训练项目 verl | MLP、VKE 和 LAS 分别提供训练作业入口、集群入口和多模态执行引擎。AIDAP Lakebase 的公开数据路径是 PostgreSQL 业务表与分析表之间的托管同步。[Ray On MLP](https://docs.volcengine.com/docs/ml-platform/ray-distributed-task-submission?lang=zh) · [Ray on VKE](https://docs.volcengine.com/docs/e-map-reduce/rayon-vke-product-introduction?lang=zh) · [LAS Daft 原理](https://docs.volcengine.com/docs/lake-ai-service/technical-principle?lang=en) · [verl](https://github.com/verl-project/verl) |

### Daft 是什么，能否用 DuckDB 替换

#### Daft 的来历与执行机制

**Daft 是 Eventual 开源的 DataFrame 与 SQL 执行引擎。** Eventual 在 2022 年成立，两位创始人 Sammy Sidhu、Jay Chia 都曾在 Lyft 做过自动驾驶系统或机器学习数据平台。视频和图像通常以文件保存，业务条件和标签以表保存，计算还要调用解码器、模型或外部 API。Daft 用一个惰性计划表示这些操作，让表格筛选、数据搬运与多模态计算一起优化。处理数百万文件时，单次失败率即使只有千分之一，也会有大量样本需要重试，模型工作和输出提交的恢复因此成为设计目标。[Eventual 背景](https://www.ycombinator.com/companies/eventual) · [Eventual 创始人回顾](https://www.eventual.ai/blog/eventual-raises-30m-to-build-the-future-of-data)

Daft 2023 年公开介绍时已经有 **Rust 计算内核、Ray 分布式执行和图像类型**。早期 Python 安装包叫 `getdaft`，2025 年 8 月改为 `daft`。随后 0.6.0 的 Flotilla 改变了分布式任务的执行粒度。多模态数据是改造的原因之一。例如先把一个分区里的视频全部解码，输入路径这一列就会在中间阶段展开为大量帧。局部流水线可以先向下一阶段交付一部分帧，降低同时持有的解码数据量。[Daft 2023 年发布](https://www.eventual.ai/blog/introducing-daft) · [PyPI 包名变更](https://pypi.org/project/getdaft/0.5.0/) · [Flotilla 设计说明](https://www.eventual.ai/blog/introducing-flotilla-simplifying-multimodal-data-processing-at-scale)

| 执行阶段 | Daft 做什么 | 省下的工作及约束 |
| --- | --- | --- |
| **构建与优化计划** | DataFrame 或 SQL 先产生逻辑计划，`collect()`、`show()` 或写出触发执行。优化器向下推可安全执行的过滤与投影，把下载、解码和推理放在可单独调度的节点 | 若日期、车型和历史标签已有元数据，先筛选后取媒体可直接减少 I/O 和推理。若过滤条件依赖本次模型生成的标签，要先计算相应标签。[Daft 计划与优化](https://docs.daft.ai/en/stable/architecture/) |
| **跨节点执行** | Flotilla 根据数据所在位置和负载分派分区任务，Ray Worker 上的 Actor 托管 Swordfish。分组和联接需要让相关记录汇合时，由分布式执行器安排数据交换 | 文件或分区之间的独立工作可并行，同键数据汇合仍有网络和缓冲成本。Ray 对象存储可用于内存间交换。Arrow Flight Shuffle 支持 worker 点对点传输和本地盘溢写，可缓解大规模交换时对象存储和 Head 的压力。具体路径随版本和配置变化。[Daft Flotilla 的交换方式](https://www.eventual.ai/blog/introducing-flotilla-simplifying-multimodal-data-processing-at-scale) · [火山 LAS Daft 实现](https://docs.volcengine.com/docs/lake-ai-service/technical-principle?lang=en) |
| **异构 UDF** | 类 UDF 可声明 `cpus`、`gpus` 及并发限制，批方法声明 `batch_size`。在工作实例初始化时加载模型，后续输入复用已加载权重 | 下载和解码使用 CPU，模型池按 GPU 工作量配置。扩大模型批次可能提高吞吐，也增加显存占用和凑齐一批的等待时间。缩短流水线等待和减少推理样本可以分别度量。[Daft UDF 接口](https://docs.daft.ai/en/stable/api/udf/) |

分区、流水线小批次与模型合批的大小可以不同。分区决定一份工作如何分给 worker，通常受输入文件组织方式影响。算子在分区内可按较小的 morsel 流转，模型再用合适的批大小处理。单个媒体文件过大时，应量解码时间、展开后的帧大小和队列峰值。旧 Ray Runner 的阶段边界通常需要先把中间结果交给对象存储。Flotilla 让同一 worker 上的算子流水线持续处理数据，阶段能够重叠时，较慢的下游可以限制上游积压。跨节点交换仍由计划触发。[Daft 分区与批大小](https://docs.daft.ai/en/stable/optimization/partitioning/) · [Swordfish 执行机制](https://www.eventual.ai/blog/exploring-daft-swordfish-execution-mechanism) · [Flotilla 设计](https://github.com/Eventual-Inc/Daft/discussions/4724)

在多机运行时，Daft 复用 Ray 的节点、资源调度、Actor 生命周期和 Python 作业环境。Flotilla 专注于在这些资源上推进数据计划。用 Ray Data 也能构建批推理流水线，适合已有 `Dataset.map_batches()`、PyTorch 或其他 Ray 库的团队。Daft 的入口更贴近表上的联接、过滤和 SQL，并能从同一个计划里决定媒体算子的执行位置。如果一台机器已经能满足处理窗口，可用 Native Runner 省去集群准备和跨节点通信，同时保留 Daft 的算子和模型接口。两种 Runner 的恢复等能力按各自文档核对。[Daft 分布式架构](https://docs.daft.ai/en/stable/architecture/) · [Ray Data 批推理](https://docs.ray.io/en/latest/data/batch_inference.html)

#### 用 DuckDB 替换哪些阶段

**能替换的是作业里一部分或全部计算逻辑，具体要看作业依赖什么。** Daft 和 DuckDB 都能处理列式数据和关系型查询，因此纯 SQL 是重叠最大的部分。多模态链路的主要成本常在文件解码、模型推理及它们的跨节点调度，移植这类作业还需要相应的运行和恢复机制。[Daft 算子及执行](https://docs.daft.ai/en/stable/architecture/) · [DuckDB 工作负载调优](https://duckdb.org/docs/guides/performance/how-to-tune-workloads)

| 要替换的范围 | 能否用 DuckDB | 需要保留的语义和运行能力 |
| --- | --- | --- |
| **单机可承载的表格处理**。读 Parquet 或受支持的湖表，过滤、联接、分组和输出结果 | **可以重写成 DuckDB SQL 或 Python Relation。** 数据量可以超过内存，DuckDB 可按算子溢写临时盘 | 验证单机 CPU、内存、临时盘和对象存储读速能达到目标，复杂联接与聚合仍要测峰值。按输入快照、删除文件、类型和输出提交语义核对结果。[DuckDB 外存执行](https://duckdb.org/docs/guides/performance/how-to-tune-workloads) · [Iceberg 读写](https://duckdb.org/docs/2.0/core_extensions/iceberg/overview) |
| **多节点上的结构化批任务** | **可用 Ray 调度各分片上的 DuckDB。** 对局部过滤和可分解聚合，可以把一个只读分片交给一个任务，再归并局部结果 | 分片策略、结果汇总、任务重试和输出幂等由应用或上层框架承担。跨分片 Join、全局去重和排序需要规划数据交换。Ray 上自行组装 SQL 任务的成本会随跨分区操作增多而上升。[Ray 任务生命周期](https://docs.ray.io/en/latest/core/internals/task-lifecycle.html) · [Daft 分布式执行](https://docs.daft.ai/en/stable/architecture/) |
| **文档／视频解码、带模型的 GPU 批推理** | **DuckDB 适合承担筛选与结果汇总。** 小规模任务可用 Python 或 Arrow UDF 调模型。大规模的完整迁移还要保留 Daft on Ray、Ray Data 或等价的模型运行层 | CPU/GPU 分池、模型常驻、合批、反压、失败恢复和重复输出是独立的工程问题。SQL 改写可以减掉参与推理的数据量，推理效率还取决于模型和资源调度。[DuckDB Python UDF](https://www.duckdb.org/2023/07/07/python-udf) · [Ray 批推理](https://docs.ray.io/en/latest/data/batch_inference.html) |


**Ray worker 各起 DuckDB 时，需要把局部结果按 SQL 语义归并。** 例如按 `doc_type` 计算 `AVG(pages)`，先把同一个输入快照拆成不重叠的文件清单，每个 DuckDB 任务产出 `SUM(pages) AS sum_pages` 和 `COUNT(pages) AS n`，最后按 `doc_type` 归并 `SUM(sum_pages) / NULLIF(SUM(n), 0)`。一个分片有 1 条值为 0，另一个有 99 条值为 100，全局平均值是 99，直接平均两个局部结果会得到 50。`COUNT(pages)` 会跳过空值。精确去重需要让同一个键汇合，Join 通常要求两侧按同一键对齐或广播合适的小表。对浮点聚合还要考虑归并顺序变化带来的误差。[DuckDB 聚合语义](https://duckdb.org/docs/current/sql/functions/aggregates) · [Daft 跨分区执行](https://docs.daft.ai/en/stable/architecture/)

单机 DuckDB 自身可以多线程扫描。只有并行获得更多 I/O、CPU 或 GPU，且收益能覆盖任务调度和归并时，多机会更快。对 DuckDB 原生库文件，嵌入式读写模式由单一进程打开，多个独立 worker 可以各写一个结果文件，再由协调端统一发布。需要多个进程共用一个写入口时，可通过 Quack 连接到持有该文件的服务器进程，或采用支持相应并发提交语义的湖表。[DuckDB 并发模型](https://duckdb.org/docs/2.0/connect/concurrency) · [Quack 协议](https://duckdb.org/docs/2.0/quack/overview)

#### 怎样验证替换是否划算

| 验证项 | 做法和判断依据 |
| --- | --- |
| **数据和 SQL 结果** | 固定源快照、schema、过滤条件与产物粒度，比较主键集合、行数、空值、重复键、时区和数值精度。湖表还要检查读者是否应用同样的删除文件，避免以直接扫底层 Parquet 代替读表的可见结果。[Daft Iceberg 连接器](https://docs.daft.ai/en/stable/connectors/iceberg/) · [DuckDB Iceberg](https://duckdb.org/docs/2.0/core_extensions/iceberg/overview) |
| **失败恢复和提交** | 模拟 worker 写完文件、Catalog 尚未提交时失败，再模拟刚提交、作业尚未确认时失败。核对重试后已提交版本、行数和键。上游 Daft 的 checkpoint 可按源键跳过已完成输入，并在 Iceberg、Delta Lake 的受支持路径上用幂等键标识提交。当前文档限定 Flotilla、逐行转换流水线和每次逻辑提交单写者。模型 API 调用仍可能重发，支持范围须按安装版本核对。[Daft checkpoint 机制及恢复边界](https://docs.daft.ai/en/stable/use-case/checkpointing/) · [Iceberg 写入](https://docs.daft.ai/en/stable/connectors/iceberg/) |
| **吞吐和费用** | 同一输入与输出下，先用同一组 CPU、GPU、存储做实现对照，再按相同预算比较最合适的规格。把冷启动、热跑、解码、推理、写入提交分别计时，并比较成功样本每秒、P95 作业时长、GPU 活跃度、临时盘和网络峰值、每千成功样本成本。两端模型版本、精度、抽帧规则和批参数要固定或记录。单机 SQL 的优化收益可对照纯 Daft 和 DuckDB 加 Daft，额外测量中间数据的写入和回读量。[DuckDB 性能调优](https://duckdb.org/docs/guides/performance/how-to-tune-workloads) · [Ray 工作负载监控](https://docs.ray.io/en/latest/data/monitoring-your-workload.html) |

对增量打标，通常需要把输入版本、模型版本和输出分区一同纳入逻辑作业身份。同一次试跑及重试使用同一个提交键，升级模型或换输入版本时使用与新产物对应的键及 checkpoint 范围，便于复算和审计。[Daft 幂等写入与恢复](https://docs.daft.ai/en/stable/use-case/checkpointing/)


### 和 Flink、Spark、DuckDB 及 Kubernetes 如何分工

| 最主要的工作 | 常用入口 | 什么情况下接 Ray |
| --- | --- | --- |
| 消费持续产生的事件，按事件时间做窗口、状态计算和 CDC 入湖 | **Flink**，配合 watermark、checkpoint 和可提交的 sink | 先由 Flink 持续生成有确定边界的批次或湖表快照，再提交较重的 GPU 推理。Ray Data 的流式执行用于把批数据分块推进，业务的窗口、迟到事件和消费位点仍由流计算层负责。[Flink 事件时间](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/) · [Ray Data 执行模型](https://docs.ray.io/en/latest/data/internals.html) |
| 大规模关系型 ETL、联接、历史回填和发布湖表 | **Spark**，也可用 Python UDF 跑模型，延续同一条 SQL/治理链路 | 当 CPU 预处理与 GPU 推理要独立伸缩，且模型需要在 worker 常驻时，适合测量拆出 Ray 阶段的收益。Spark 可先缩小输入或完成 Join，模型计算后再由 Spark 提交结果。[Databricks 的 Spark/Ray 分工](https://docs.databricks.com/aws/en/machine-learning/ray/spark-ray-overview) |
| 查询列式文件、计算报表、筛选训练样本 | **DuckDB** 做嵌入式分析，或用 **Trino** 承担分布式 SQL | 查询或规整数据后，可把文本、图像等交给 Ray 并行加工，产物再交回 SQL 或搜索。一次单机 SQL 即可完成的任务通常省去了集群调度和数据交换成本。[DuckDB](https://duckdb.org/why_duckdb) · [Trino](https://trino.io/docs/current/overview/concepts.html) |
| 运行一个已封装好的批处理容器，或把服务部署在集群 | **Kubernetes Job / Deployment**，固定分片也可以由已有作业调度器处理 | 应用内部存在动态任务图、跨节点数据依赖、常驻 Actor 或多阶段资源池时，Ray 的调度才明显减少自写控制逻辑。KubeRay 处理它在 Kubernetes 上的生命周期。[Ray Core](https://docs.ray.io/en/latest/ray-core/key-concepts.html) · [KubeRay](https://docs.ray.io/en/latest/kuberay/index.html) |

### 效果怎么样，怎样看公开数字

| 公开测试 | 测到什么 | 结果说明什么 |
| --- | --- | --- |
| **Ray 项目文档的 1 万份 PDF embedding**，Digital Corpora、`all-MiniLM-L6-v2`，一台 head 和八台 `g6.xlarge` worker。预热后测四轮，Ray Data 2.50 对 Daft 0.6.2 | 平均耗时 **29.4 ± 0.8 秒** 对 **51.3 ± 1.3 秒**。以均值算约 1.74 倍吞吐 | 两者都能在 Ray 上运行，结果反映这个文档流水线、输入和资源配置下数据处理库的差异。[Ray Data 基准数据及代码](https://docs.ray.io/en/latest/data/benchmark.html) |
| **同一基准做图像分类的 CPU 规格分组**，800k ImageNet 图像、ResNet18 | 在 `g6.xlarge` 组，Ray Data **456.2 秒**，Daft **315.0 秒**。在 `g6.8xlarge` 组，Ray Data **111.2 秒**，Daft **195.3 秒** | 同一任务改变 CPU 资源就能改变排序。先查读取、解码、GPU 等待及写出阶段的时间，单个 GPU 数量不足以解释实测吞吐。[图像分类资源分组](https://docs.ray.io/en/latest/data/benchmark.html) |
| **Anyscale 的历史 Spark 对照**，10 GB S3 Parquet 图像、ResNet50、单台 AWS `g4dn.12xlarge`，48 CPU、4 GPU，Spark 3.3.1 | 文章报告此配置下 Ray Data 图像吞吐约为 Spark 的 **2 倍** | 属于厂商在当时软件栈及各自运行环境下的测试，适合复现工作负载和比较资源利用率。[实验条件及代码入口](https://www.anyscale.com/blog/offline-batch-inference-comparing-ray-apache-spark-and-sagemaker) |
| **Anyscale 与 Google GKE 的在线推理比较**，8 张 H100、8 个 Qwen3-0.6B 副本、Ray 2.56 nightly 与 vLLM 0.22.0 | 在并发 256 的 prefill-heavy 测试，平均首 token 延迟 **355 ms** 对 vllm-router 的 **389 ms**，测试中的请求吞吐接近 | 把 token 数据流从 Python 路由环节移到可直接连副本的路径，能降低编排开销。这里量的是在线请求，和处理一整批文件的吞吐口径不同。[在线测试和复现配置](https://www.anyscale.com/blog/high-performance-distributed-inference-ray-serve-llm-vllm-google-kubernetes-gke) |

Daft 开发商 Eventual 也公布了自己的对照。在八台 `g6.xlarge` 上，每台配置 4 vCPU 和 1 张 L4，Daft 0.6.2 在其四类多模态作业上快于 Ray Data 2.49.2。两方结果都提示要把 CPU/GPU 配比、软件版本、列裁剪、批大小和写出条件纳入比对。[Eventual 的基准和配置](https://www.eventual.ai/blog/benchmarks-for-multimodal-ai-workloads) · [Anyscale 的复测分析](https://www.anyscale.com/blog/ray-data-daft-benchmarking-multimodal-ai-workloads)

吞吐的上界由读入、CPU 预处理、GPU 推理和写出中最慢的一段决定。假设 CPU 只能产出每秒 400 个模型输入，而 GPU 理论上可处理每秒 800 个，继续加卡也难以突破每秒 400 个。此时应先看对象存储读速、CPU 算子和批次队列。相反，GPU 已经持续忙、模型已是瓶颈时，Ray 主要提供分布式调度和恢复能力。大量小任务、跨节点传输、对象溢写、过小或过大的 batch、模型加载和输出小文件都可能消耗掉并行收益。[Ray Data 性能](https://docs.ray.io/en/latest/data/internals.html) · [工作负载监控](https://docs.ray.io/en/latest/data/monitoring-your-workload.html)

验证效果时固定输入快照、模型、精度和输出语义，保持对照配置与预算可比。离线作业记录端到端耗时、成功样本或 token 每秒、GPU 活跃度、每千成功样本成本、失败重试和重复或遗漏的输出。在线服务看不同并发下的吞吐、首 token 延迟、每 token 时间和 P95/P99，另外记下冷启动。这样才能确定增加 Ray 集群的收益究竟来自模型常驻、更多可用硬件、阶段重叠，还是测量时跳过了写入和故障成本。

## 附：ADBC、Quack 与 DuckDB 的 MPP 方向

**ADBC（Arrow Database Connectivity）。** 给客户端提供基于 Arrow 列式内存的数据库访问接口。JDBC/ODBC 按行或逐值交付结果，列式引擎与客户端之间因此多一次行列转换；ADBC 直接把列式批次交给调用方，省掉转换和大部分类型映射。DuckDB 有 ADBC 客户端驱动，社区另有 `adbc_scanner` 扩展，可从 DuckDB 读取任意 ADBC 数据源。[ADBC 官方文档](https://arrow.apache.org/adbc/) · [DuckDB ADBC 客户端](https://duckdb.org/docs/stable/clients/adbc) · [adbc_scanner](https://duckdb.org/community_extensions/extensions/adbc_scanner)

**Quack。** 客户端通过 HTTP 连接持有数据库文件的 DuckDB 服务端，结果按原生列式序列化返回。嵌入式 DuckDB 只允许一个进程写入，多客户端共享同一份数据得先有人代持文件。Quack 让服务端独占文件、其余进程远程访问，不引入外部数据库，代价是单写者与部署运维。方向与 `postgres_scanner` 相反：后者是 DuckDB 去连 PostgreSQL。[Quack 概览](https://duckdb.org/docs/2.0/quack/overview) · [并发模型](https://duckdb.org/docs/2.0/connect/concurrency)

**DuckDB MPP（分布式执行）。** 单机内核已有多线程、morsel 驱动的并行执行；跨节点一层由 DuckDB Scales 提供。单机扩到容量或扫描时间上限后，只能把计划拆到多台机器：协调器拆分 SQL 计划，worker 用 DuckDB 执行阶段任务，阶段之间通过对象存储交接文件，小查询仍走单机路径，免得付协调开销。[DuckDB Scales 公告](https://duckdb.org/2026/12/01/duckdb-scales) · [执行架构说明](https://ducklabs.com/news/2026/12/01/duckdb-scales/) · [DuckDB 并发模型](https://duckdb.org/docs/2.0/connect/concurrency)

## 参考与延伸阅读：一手文档与发布文章

下面按领域列出官方文档、规范、论文和传播较广的发布文章，每条一句话说明它能回答什么问题，需要时回到原文核对。

### DuckDB 引擎与扩展

- [DuckDB 官方历史](https://duckdb.org/history/)：从 CWI 研究项目到嵌入式分析引擎的时间线，解释“为什么要把分析放进进程内”。
- [Why DuckDB](https://duckdb.org/why_duckdb)：DuckDB 的定位、向量化执行和直接文件读取的设计理由。
- [SIGMOD 2019 演示论文](https://duckdb.org/library/duckdb-sigmod-demo/)：公开 0.1 时的架构说明，是理解其执行模型的一手材料。
- [DuckDB 1.0 发布](https://duckdb.org/2024/06/03/announcing-duckdb-100)：稳定性承诺与存储格式向后兼容的背景。
- [官方扩展目录](https://duckdb.org/docs/extensions/official_extensions) / [Community 目录](https://duckdb.org/community_extensions/list_of_extensions)：扩展如何分发、签名与按平台构建。
- [Quack 概览](https://duckdb.org/docs/2.0/quack/overview) 与 [DuckDB Scales](https://duckdb.org/2026/12/01/duckdb-scales)：远程协议与分布式执行两条扩展路线的官方说明。
- [DuckDB 并发模型](https://duckdb.org/docs/2.0/connect/concurrency)：为什么单进程写入、多进程共享需要额外方案。

### PostgreSQL 集成：pg_duckdb、pg_mooncake、rds_duckdb

- [pg_duckdb README](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/README.md)：在 PG 内托管 DuckDB 的部署、权限与扩展边界。
- [MotherDuck：pg_duckdb 发布文章](https://motherduck.com/blog/pg_duckdb-postgresql-extension-for-duckdb-motherduck/)：项目起源与“同一条 SQL 联查 PG 和文件”的动机。
- [pg_mooncake v0.3 架构](https://github.com/Mooncake-Labs/pg_mooncake/blob/v0.3/docs/ARCHITECTURE.md)：Moonlink 如何用全量复制加逻辑复制维护 Iceberg 镜像。
- [pg_mooncake v0.3 发布](https://github.com/Mooncake-Labs/pg_mooncake/releases/tag/v0.3)：版本范围与迁移限制的一手记录。
- [rds_duckdb 产品文档](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/duckdb-analytics-acceleration/) 与 [RDS PG 发布记录](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/rds-pg)：RDS 上的列存加速、分析只读实例与版本演进。
- [PostgreSQL 系统目录](https://www.postgresql.org/docs/current/catalogs.html)：理解 PG 插件、权限与元数据的官方入口。

### Lakebase、Neon 与 LTAP

- [Lakebase 公开预览](https://www.databricks.com/blog/announcing-lakebase-public-preview) 与 [正式发布](https://www.databricks.com/blog/databricks-lakebase-generally-available)：产品定位、Serverless PG 与分支能力的背景。
- [LTAP 公告](https://www.databricks.com/company/newsroom/press-releases/databricks-launches-ltap-first-lake-transactionalanalytical) 与 [LTAP 文档](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview)：为什么要把事务存储与独立分析计算接到同一套快照语义。
- [Lakehouse//RT](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt)：Beta 查询路径、支持范围与快照可见性。
- [Synced Tables](https://docs.databricks.com/aws/en/oltp/projects/sync-tables) 与 [Lakebase CDF](https://docs.databricks.com/aws/en/oltp/projects/lakebase-cdf)：反向同步与变更流两条路径的边界。
- [Neon 架构](https://neon.com/docs/introduction/architecture-overview) 与 [分支](https://neon.com/docs/introduction/branching)：Safekeeper、Pageserver、对象存储与写时复制分支。
- [Mooncake 团队复盘](https://neon.com/blog/pg-mooncake-is-gone-long-live-mooncake)：外置 CDC 在热行更新下的写放大，以及转向存储层转码的原因。

### Lakehouse 格式与 Catalog

- [Apache Iceberg 规范](https://iceberg.apache.org/spec/) 与 [可靠性文档](https://iceberg.apache.org/docs/latest/reliability/)：快照、manifest、提交与并发写入的一手规则。
- [Iceberg REST 协议](https://iceberg.apache.org/docs/latest/rest-protocol/)：多引擎共享 Catalog 的标准化入口。
- [Delta 协议](https://github.com/delta-io/delta/blob/master/PROTOCOL.md)：事务日志、检查点与变更数据流的定义。
- [DuckLake 规范](https://ducklake.select/docs/stable/specification/introduction)：把湖表目录放进 SQL 数据库的模型与取舍。
- [Paimon 主键表](https://paimon.apache.org/docs/2.1/primary-key-table/) 与 [Hudi 表类型](https://hudi.apache.org/docs/table_types/)：持续摄取场景的 LSM 与 COW/MOR 设计。
- [Lakehouse 论文（CIDR 2021）](https://people.eecs.berkeley.edu/~matei/papers/2021/cidr_lakehouse.pdf)：湖仓两层架构的成本与动机。
- [Arrow 列式格式](https://arrow.apache.org/docs/format/Columnar.html)：分析组件间交换数据块的基础。

### 流处理、批处理与查询引擎

- [Kafka 介绍](https://kafka.apache.org/intro/)：分区日志、消费位点与重放的设计原因。
- [Flink 事件时间](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/) 与 [容错](https://nightlies.apache.org/flink/flink-docs-stable/docs/learn-flink/fault_tolerance/)：watermark、检查点与 Exactly-once 的官方解释。
- [Spark SQL](https://spark.apache.org/sql/) 与 [Structured Streaming](https://spark.apache.org/docs/latest/streaming/index.html)：批流复用与微批执行。
- [Trino 概念](https://trino.io/docs/current/overview/concepts.html)：协调器、执行节点与 connector 的分工。
- [Ray OSDI 2018 论文](https://www.usenix.org/conference/osdi18/presentation/moritz)：动态任务图与异构资源的原始设计动机。
- [Ray Data 内部机制](https://docs.ray.io/en/latest/data/internals.html) 与 [批推理](https://docs.ray.io/en/latest/data/batch_inference.html)：流式算子、反压与模型常驻。
- [Daft 架构](https://docs.daft.ai/en/stable/architecture/)：Swordfish 单机流水线与 Flotilla 跨节点调度的设计说明。

### PostgreSQL 生态与版本

- [PostgreSQL 19 发行说明](https://www.postgresql.org/docs/19/release-19.html) 与 [支持政策](https://www.postgresql.org/support/versioning/)：版本能力与维护窗口的一手依据。
- [pgvector 1.0 发布](https://github.com/pgvector/pgvector/releases/tag/v1.0.0)：向量类型、距离与索引的官方入口。
- [postgres_fdw](https://www.postgresql.org/docs/19/postgres-fdw.html) 与 [Citus](https://github.com/citusdata/citus)：外表访问与分布式分片的两种路线。
- [PgBouncer](https://www.pgbouncer.org/) / [Patroni](https://patroni.readthedocs.io/en/latest/) / [pgBackRest](https://pgbackrest.org/)：连接池、高可用与备份恢复的官方文档。

### Aurora 与云上 PostgreSQL

- [Aurora SIGMOD 设计论文](https://www.amazon.science/publications/amazon-aurora-design-considerations-for-high-throughput-cloud-native-relational-databases)：把 redo 下沉存储层、计算与存储分离的原始理由。
- [Aurora 复制](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Replication.html) 与 [存储可靠性](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Overview.StorageReliability.html)：共享集群卷、读节点与跨区复制。
- [Aurora 湖表直查](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-analytics-how-it-works.html)：在 PG 会话里联查 Iceberg/Parquet 的执行机制。
- [AWS 与 DuckLabs](https://aws.amazon.com/blogs/big-data/aws-and-ducklabs-building-the-future-of-analytics-together/)：DuckDB 在 AWS 分析产品中的角色背景。

