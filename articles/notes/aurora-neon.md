## 两种存算分离

### Aurora PostgreSQL 怎样复用 AWS 的存储和分析服务

Aurora PostgreSQL 兼容版于 **2017 年 10 月**正式发布。Aurora 的早期设计论文指出，传统云部署在数据库和存储间传输日志与数据页，网络容易变成高吞吐事务的瓶颈。Aurora 将 redo 处理下沉到分布式存储，让计算端主要发送日志，由存储层持久化和维护页面。它也按存储副本做故障恢复和读节点扩展。随后不同形态分别补充弹性计算、分片写入及湖仓分析。[Aurora PostgreSQL 首次 GA](https://aws.amazon.com/blogs/aws/now-available-amazon-aurora-with-postgresql-compatibility/) · [Aurora SIGMOD 设计论文](https://www.amazon.science/publications/amazon-aurora-design-considerations-for-high-throughput-cloud-native-relational-databases)

标准 Aurora PostgreSQL 的同区域集群使用共享集群卷，数据由存储层跨三个可用区复制。一个 writer 承接写入，同一集群最多可配十五个 reader，每个实例各有计算和缓存。共享卷有利于快速增设读节点及故障时提升既有 reader。读节点可有可见性延迟。Aurora Global Database 为跨区域读访问与灾备提供异步存储复制，辅助区域使用自己的集群卷。这一层服务的是 Aurora 的事务数据库。[Aurora 复制架构](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Replication.html) · [存储冗余](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Overview.StorageReliability.html)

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
