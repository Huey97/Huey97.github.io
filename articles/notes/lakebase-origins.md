## 各家 Lakebase 的做法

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



所以自动扩容只回答「活跃时给多少算力」。Lakebase 还要回答「从哪里启动」「闲置时保留什么」和「其他引擎怎样读」。Databricks 早期提供手工调规格的 Lakebase Provisioned，2026 年 7 月完成迁移到新平台。现平台仍可选固定规格，也可关闭缩到零，适合需要持续在线的计算。[Provisioned 迁移](https://docs.databricks.com/aws/en/oltp/instances) · [计算配置](https://docs.databricks.com/aws/en/oltp/projects/manage-computes)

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
