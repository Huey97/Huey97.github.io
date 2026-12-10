# Databricks Lakebase：把 PostgreSQL 事务接入湖仓

核对日期为 2026 年 12 月 10 日。资料以 Databricks 与 Neon 的产品文档、发布说明和公开公告为准；架构解释说明来自厂商设计说明，或由已披露的机制推导。能力与版本按对应产品文档核对。

在线事务需要快速处理少量行和稳定的尾延迟，分析需要长时间使用大量 CPU、内存和 I/O。两者共享得越多，接入越方便，也越容易互相争用资源。Databricks 的 Lakebase 选择把 PostgreSQL 事务放进与湖仓相连的存储体系：事务仍由 PostgreSQL 语义负责，分析侧则在独立的计算上读取一致快照。

## 一、Lakebase 要解决的问题

Databricks 将 Lakebase 定位为与湖仓集成的 **托管 PostgreSQL 事务数据库**。应用和 Agent 用低延迟 SQL 保存订单、会话、工作流和配置，也能在线读取已经加工好的湖仓数据。核心问题有两个：事务端要能快速建库、弹性伸缩并隔离环境；经常变化的业务数据，又要能进入分析。[Lakebase 发布说明](https://www.databricks.com/blog/announcing-lakebase-public-preview) · [LTAP 设计](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview)

这条产品线的演进伴随几次连续动作。Databricks 宣布收购 Neon，取得存算分离与写时复制分支的 PostgreSQL 基础；随后 Mooncake Labs 加入，带来把 PostgreSQL 变更交给湖仓的工程经验；2026 年 Electric 加入，把 PGlite 与实时同步能力带入 Agent 沙箱场景。[Neon 收购](https://www.databricks.com/company/newsroom/press-releases/databricks-agrees-acquire-neon-help-developers-deliver-ai-systems) · [Mooncake 加入](https://www.databricks.com/blog/mooncake-labs-joins-databricks-accelerate-vision-lakebase) · [Electric 加入](https://www.databricks.com/blog/electric-joins-databricks-bring-wasm-postgres-ai-agent-sandboxes)

Mooncake 的外置 CDC 镜像是相关的早期探索。团队复盘把问题归结为一组约束：Moonlink 需要安装扩展，而托管 PG 往往不允许；交易型应用又希望保留 PG 原生事务与约束。用 Moonlink 做外置 CDC 能保留交易入口，但在反复改写少量热行的测试里，团队观察到摄取、索引查找和压实的工作被放大。这份经历被列为转向 LTAP 存储层转码的设计背景。[Mooncake 团队复盘](https://neon.com/blog/pg-mooncake-is-gone-long-live-mooncake)

| 时间 | 事件 |
| --- | --- |
| 2025 年 5 月 | Databricks 公布收购 Neon，Neon 的存算分离和写时复制分支构成 Lakebase 的技术基础。[Neon 历史](https://neon.com/about-us) |
| 2025 年 6 月 11 日 | Lakebase Public Preview，公开展示 Serverless Postgres、分支与湖仓集成。[预览公告](https://www.databricks.com/blog/announcing-lakebase-public-preview) |
| 2025 年 10 月 1 日 | Databricks 宣布 Mooncake Labs 加入，推进 PostgreSQL 业务数据与湖仓分析的整合。[收购说明](https://www.databricks.com/blog/mooncake-labs-joins-databricks-accelerate-vision-lakebase) |
| 2026 年 1 月 22 日及后续 | AWS 发行说明记录 1 月 22 日 GA，官方博客于 2 月 3 日对外宣布。Azure 和 Google Cloud 随后分别发布 GA 公告。[AWS 发行说明](https://docs.databricks.com/aws/en/release-notes/lakebase) · [GA 公告](https://www.databricks.com/blog/databricks-lakebase-generally-available) · [Azure](https://www.databricks.com/blog/azure-databricks-lakebase-generally-available) · [Google Cloud](https://www.databricks.com/blog/lakebase-postgres-now-generally-available-google-cloud) |
| 2026 年 6 月 16 日 | 公布 LTAP（Lake Transactional/Analytical Processing），以统一的存储层连接 PostgreSQL 事务与独立分析引擎。各子能力分阶段发布。[LTAP 公告](https://www.databricks.com/company/newsroom/press-releases/databricks-launches-ltap-first-lake-transactionalanalytical) · [能力状态](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) |
| 2026 年 8 月 11 日 | Electric 加入 Databricks。PGlite 把 PostgreSQL 放进 Agent 沙箱，Electric 的同步组件连接本地上下文与中央 Lakebase。[Electric 公告](https://www.databricks.com/blog/electric-joins-databricks-bring-wasm-postgres-ai-agent-sandboxes) |

## 二、Neon 的技术底座

Neon 官方历史从 **2021 年首次提交、2022 年技术预览** 到 **2024 年 4 月 GA**。其团队解释，开发工作已采用 Git 和自动部署预览，当数据库复制还依赖整库搬运时，每次改 schema 或开测试环境都成本较高。把计算与可按历史位置读取的存储分开，短生命周期项目就能共享父数据并按需开计算。[Neon 项目历史](https://neon.com/about-us) · [Neon Backend 发布背景](https://neon.com/blog/neon-backend-is-ga)

**事务存储。** PostgreSQL 计算节点处理 SQL 和事务，把 WAL 发给跨可用区的 Safekeeper，以多数派持久化提交。Pageserver 消费 WAL、物化页面，并按所需 LSN 提供页面。持久数据落对象存储，计算节点可独立扩缩或在闲置时缩到零。分支从当前或历史位置派生，最初共享父分支数据，修改按写时复制独立保存，适合并行测试和 Agent 隔离环境。[Lakebase 架构](https://docs.databricks.com/aws/en/oltp/projects/architecture) · [存储职责](https://docs.databricks.com/aws/en/oltp/projects/storage-architecture)

每个分支可开自己的读写端点及只读计算，初始化时从父分支共享历史页面，后续写入按分支保存。单个分支的只读节点使用已有存储，可横向增加查询容量。计算故障可通过重新启动和重连恢复，高可用的热备计算切换在产品矩阵中仍列为计划。排查「加了只读计算，为什么写入吞吐没涨」时，先确认加的是同一分支的 reader（只分担读），还是写入已经分散到不同分支。[只读节点](https://neon.com/docs/introduction/read-replicas) · [分支](https://neon.com/docs/introduction/branching) · [高可用](https://neon.com/docs/introduction/high-availability) · [产品矩阵](https://neon.com/docs/introduction/neon-and-lakebase)

Neon 近两年的动作延续了这条路线。PG18 在 2026 年 5 月 GA，PG19 在 2026 年 11 月与上游同日开放新项目。2026 年 9 月 Neon Backend GA，把 PG、S3 兼容对象存储、函数、认证、AI Gateway 和 Data API 组合成应用后端。Electric 团队在 2026 年 8 月加入后，Neon Realtime 于 10 月公测，订阅查询结果更新，减少界面轮询。11 月的 Lakebase Search 则把向量与关键词检索接入 PG SQL。[PG18](https://neon.com/docs/changelog/2026-05-01) · [PG19](https://neon.com/docs/changelog/2026-11-20) · [Backend GA](https://neon.com/blog/neon-backend-is-ga) · [Realtime](https://neon.com/docs/realtime/overview) · [Lakebase Search](https://neon.com/docs/ai/lakebase-search)

**为什么 Lakebase 常搭配 Serverless PostgreSQL。** Databricks 要补的是湖仓旁的在线事务层。例如 Agent 在执行过程中高频写入状态、权限和队列，在线服务按主键读取结果，后台还要把新数据和历史湖表一起分析。选择 PostgreSQL 能复用 SQL、事务语义、驱动、ORM 和扩展。选择 Neon 的存算分离，则让持久数据独立于运行查询的计算节点，为在线库按需启动、分支和恢复提供基础。[Lakebase 首发](https://www.databricks.com/blog/announcing-lakebase-public-preview) · [Lakebase 存算架构](https://docs.databricks.com/aws/en/oltp/projects/architecture)

## 三、Lakebase 的存储与查询路径

Lakebase 的事务端沿用 Neon 的结构：PostgreSQL 计算节点处理 SQL，WAL 交给多数派 Safekeeper 持久化，Pageserver 消费 WAL 并物化页面，最终数据落对象存储；计算节点可以按需扩缩、缩到零，分支从历史位置写时复制。[Lakebase 架构](https://docs.databricks.com/aws/en/oltp/projects/architecture)

```mermaid
flowchart LR
    App["应用 / Agent"] -->|SQL| PG["PG 计算节点"]
    PG -->|WAL| SK["Safekeeper 多数派"]
    SK -->|消费 WAL| PS["Pageserver"]
    PS -->|持久化| OS[("对象存储")]
    PS -->|页面 / LSN| RO["只读计算 / 分支"]
    PS -->|快照 + 近期变更| RT["Lakehouse//RT"]
    UC["Unity Catalog"] -->|目录 / 权限 / 凭据| RT
```

**LTAP 的分析读取。** 按 Databricks 的架构和查询文档，存储层将行数据转码为 Parquet，PG 页面和索引继续服务点查。Unity Catalog 解析表名并校验权限，Lakehouse//RT（下文简称 RT）向 Lakebase 主计算请求事务一致快照的元数据，包含标记读取位置的 LSN。独立分析引擎扫描已物化的列存，再合入 Pageserver 上尚未物化的近期变更，按 PG MVCC 规则判断行可见性。每条 RT 查询对其引用的 Lakebase 表使用一个 Read Committed 快照。这个分工将大扫描移出 PG 计算节点，保留 PG 页面、列式文件和缓存等多种物理表示，按查询需要选用。[LTAP 数据路径](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) · [RT 快照与权限](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt)

**RT 目前是 Beta、只读。** 当前文档支持 PG 16、17、18 上符合条件的常规表、单个分区及已填充的物化视图。含 `jsonb`、数组或 `vector` 等未支持类型的表，以及启用 PG 行级安全或列级授权的表，RT 查询会报错。按目录配置的 Unity Catalog ABAC 策略有其独立生效路径。SQL 使用 Databricks 语义，版本、对象、类型和权限都有范围。[RT 使用和限制](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt)

Lakebase 提供了四条不同类型的数据路径：

| 路径 | 如何取数 | 解决的问题与边界 |
| --- | --- | --- |
| Lakehouse → Lakebase Synced Tables | Lakeflow 将 Unity Catalog 源表发布为 Lakebase 的托管副本，按快照、触发或持续方式刷新。创建时可启用 LTAP Direct Writes，让初次装载和快照模式的全量刷新直接写入后台存储，减轻在线计算端的批写负载 | 给应用提供 PG 上的低延迟在线查询，比如推荐特征。持续模式的文档最短配置间隔为 15 秒，实际新鲜度由管道进度决定。Databricks 建议应用按只读数据使用。[Synced Tables、Direct Writes 与同步模式](https://docs.databricks.com/aws/en/oltp/projects/sync-tables) |
| Lakebase → Lakehouse//RT | 独立分析计算直接读 Lakebase 存储及查询快照 | 分析查询可看到查询开始前已提交的 PG 数据。当前为 Beta、只读，受支持的 PG 版本、对象、权限和类型有范围，SQL 使用 Databricks 语义。[RT 使用和限制](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| Lakebase → Delta 变更流 | Change Data Feed 把 PG 行级变更发布为受管理的 Delta 历史表 | 供审计、流式消费和下游处理。当前为 Public Preview，与 RT 读取表当前状态的语义不同。[Lakebase CDF](https://docs.databricks.com/aws/en/oltp/projects/lakebase-cdf) |
| Lakehouse → Lakebase 联邦查询 | 普通 SQL warehouse 可通过注册目录把读取交给 Lakebase 计算 | 以湖仓 SQL 联查为入口，查询负载会使用 PG 算力。RT 路径适合需要独立分析计算的情况。[查询路径对比](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |

**独立分析计算解决什么。** 业务请求追求短而稳定的延迟，长时间扫描会消耗 CPU、内存和 I/O。LTAP 通过独立的分析计算读事务存储的分析表示和一致快照，把大扫描从在线计算节点移走。它同时依赖列式布局、可见性判断和 Unity Catalog 的授权。独立计算意味着额外的资源与运维边界，适合确实需要把分析从在线瓶颈中隔离出来的场景。[LTAP 架构](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview)

**与 Neon 单独使用时的差异。** 两者建立在同一套 PostgreSQL 基础之上：Lakebase 的底座来自 Neon。Neon 面向开发者的重点是数据库分支、部署预览和应用后端。Databricks 的交付重点是把事务服务、跨域分析与企业治理接起来。因此关键差异在于**湖仓读取、反向同步、变更流和权限审计**，单看 Serverless、PG 版本或分支能力很难判断产品适用性。[Neon 与 Databricks Lakebase 对照](https://neon.com/docs/introduction/neon-and-lakebase)

| 湖仓集成 | 数据方向与机制 | 背后的考量 |
| --- | --- | --- |
| 通过 Unity Catalog 查询 Lakebase 表 | 在 Unity Catalog 注册查询入口。Lakehouse//RT 在独立分析计算上读取事务存储和一致快照；普通联邦查询也可注册并查询，具体计算会占用 PG 实例 | 让分析读取当前业务状态，同时把扫描与在线交易隔离。应确认使用的是 RT 路径以及对象、类型、版本是否受支持。[RT 查询和限制](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| Synced Tables | Lakehouse → Lakebase。把已治理的湖表装入 PG 服务侧的托管同步表，按快照、触发或持续模式刷新 | 预先算好湖上大扫描，让在线应用以 PG 主键查询低延迟读取客户特征、风控名单或推荐结果，用一份服务侧副本换取稳定读取延迟。[Synced Tables](https://docs.databricks.com/aws/en/oltp/projects/sync-tables) |
| Change Data Feed | Lakebase → Delta。行级变更持续发布为受管理的 Delta 历史表 | Data Feed 为审计、下游流处理和事件消费保留「发生了什么」。RT 直读适合回答「现在是什么」。[Lakebase CDF](https://docs.databricks.com/aws/en/oltp/projects/lakebase-cdf) |
| 目录、权限与审计 | Unity Catalog 管理注册表的发现、分析访问权限及相关治理。直接连接事务端时，访问还取决于 Databricks 身份、PG 角色和 PG 对象权限 | 在湖仓入口复用数据治理和审计流程。要覆盖整条链路，应同时看 Unity Catalog 授权、Lakebase 连接身份、PG 内权限以及各端审计事件。[RT 权限](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) · [Lakebase 连接](https://docs.databricks.com/aws/en/oltp/projects/connect) · [审计日志](https://docs.databricks.com/aws/en/admin/system-tables/audit-logs) |

## 四、能力与成本

| 能力 | 为什么需要 | 依赖与成本 |
| --- | --- | --- |
| 运行中自动扩缩容 | 让活跃库的 CPU、内存跟上业务或 Agent 并发的波峰，负载回落时降低计算费用 | 按设定范围改变计算规格。数据库写入仍受主写节点、事务冲突和存储吞吐约束。[Autoscaling](https://docs.databricks.com/aws/en/oltp/projects/autoscaling) |
| 闲置缩到零 | 测试环境、短期 Agent 任务和预览分支可能很多，同时活跃的仅占一部分 | 合格的计算可按空闲时间暂停，持久数据继续保留。AWS 文档给出的空闲触发范围为 60 秒至 7 天，默认 24 小时，这是暂停计时。下一次连接触发唤醒，冷启动和缓存回温另行影响首批请求。[Scale to zero](https://docs.databricks.com/aws/en/oltp/projects/scale-to-zero) |
| 可写分支与按时间恢复 | 测试迁移、回放故障或让多个 Agent 并行改数据时，需要接近真实的数据和隔离的写入环境 | 版本化存储允许从同一历史点创建写时复制分支，只有新变化占用增量空间。每个分支有自己的计算、权限和生命周期，历史保留也有成本。[Core concepts](https://docs.databricks.com/aws/en/oltp/projects/core-concepts) |
| 独立分析计算 | 业务请求追求短而稳定的延迟，长时间扫描会消耗 CPU、内存和 I/O | LTAP 通过独立的分析计算读事务存储的分析表示和一致快照。它还需要列式布局、可见性和授权机制，得益于存储层集成。[LTAP 架构](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) |

所以自动扩容只回答「活跃时给多少算力」。Lakebase 还要回答「从哪里启动」「闲置时保留什么」和「其他引擎怎样读」。Databricks 早期提供手工调规格的 Lakebase Provisioned，2026 年 7 月完成迁移到新平台。现平台仍可选固定规格，也可关闭缩到零，适合需要持续在线的计算。[Provisioned 迁移](https://docs.databricks.com/aws/en/oltp/instances) · [计算配置](https://docs.databricks.com/aws/en/oltp/projects/manage-computes)

## 五、和 HTAP、Lakehouse、CDC 的区别

**OLTP** 处理交易、约束和短事务，**OLAP** 处理扫描、聚合和分析查询。`HTAP` 描述一套系统同时服务这两类负载的目标。`LTAP` 是 Databricks 2026 年用于其湖上事务与分析架构的名称，具体机制是从同一个逻辑数据集取得事务一致的分析视图。比较方案时，可以问三件事：业务写入由哪一侧提交，查询读取同一存储、派生副本还是远端服务，查询可见性由哪个快照或同步位点决定。[Databricks LTAP](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview)

| 概念 | 解决的问题与常见实现 | 查询所见的数据 |
| --- | --- | --- |
| HTAP | 同时支撑事务写入和分析。常见做法是行存加派生列存（或共享存储上的列式索引），适合在业务库语义内加速分析 | 往往读取列存的已应用位点。可以按产品配置等待同步，或者回退到行存。 |
| Lakehouse，湖仓一体 | 在对象存储和开放文件的基础上，增加事务表格式、目录与治理，供批处理、流处理及多个计算引擎访问 | 读湖表已经提交的快照。业务数据库的写入何时可见，取决于数据如何进入该表。[Lakehouse](https://docs.databricks.com/aws/en/lakehouse/) · [Iceberg 快照](https://iceberg.apache.org/docs/latest/reliability/) |
| LTAP | Lakebase 用 PostgreSQL 服务事务，Lakehouse//RT 以独立算力读同一逻辑数据的列式表示，合入近期未物化变更 | 在当前 Beta 路径中，按 PG 提供的快照和 MVCC 判断可见性。它可以和单独的变更订阅、反向同步共存。[LTAP 架构](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) · [实时查询](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| CDC 与 Zero-ETL | CDC 捕获增删改。Zero-ETL 是用户由平台托管数据集成的用法，平台负责初始装载与继续复制 | 读目标服务已应用的副本。同步延迟、DDL 范围和补数仍取决于集成方案。[Lakebase CDF](https://docs.databricks.com/aws/en/oltp/projects/lakebase-cdf) |
| 反向 ETL | 把湖仓产出的特征、名单或指标物化到在线服务，用于低延迟点查 | 目标里的同步表按刷新策略更新。例如 Unity Catalog → Lakebase Synced Tables。[Synced Tables](https://docs.databricks.com/aws/en/oltp/projects/sync-tables) |
| 联邦查询和数据共享 | 联邦查询以外表或 connector 查询数据所在系统。数据共享通过权限或共享协议给消费者开放已发布数据集 | 联邦常开销在远端计算和网络，数据共享以已授权的发布版本为准。跨源可见性取决于各源快照与执行路径。[联邦查询](https://docs.databricks.com/aws/en/query-federation/database-federation) · [Delta Sharing](https://delta.io/sharing/) |

## 六、怎么评估与落地

**用一笔退款把几个约束拆开。** 退款在 Lakebase 提交后，用户查看订单详情要求读到自己的写入，适合走 PG 计算节点这一侧的读路径。营业看板可以容纳秒级的可见性延迟，就可以使用已同步的分析副本，测量从提交到 SQL 首次读到退款的时间。若看板要求查到查询开始前已提交的结果，同时又想隔离扫描算力，才有理由评估 Lakehouse//RT。财务离线审计更在意整个结算周期可回放，适合把变更通过 CDF 写成带保留策略的 Delta 历史表；风控要持续关联支付、订单、退款的事件时间，则需要单独的流处理链路。

**对这几条路径分别测量，才能检验架构取舍。**

- 高峰期上报源库 P99 提交延迟、分析 P99 和可见性延迟，确认隔离是否生效。RT Beta 的可见性以查询开始时的快照为准，而 Synced Tables 的可见性由同步管道进度决定。
- 增加只读计算时，同时测新增节点初始化时长、共享存储带宽和缓存回温时间，判断瓶颈属于计算还是存储。
- 对分支与缩到零，分别测建分支速度、首次连接时间（冷启动）和缓存热身后的查询表现。
- 对 Synced Tables，记录配置的刷新模式与实际端到端延迟；对 CDF，确认消费起点和保留周期满足审计要求。

**权限要覆盖整条链路。** 应用连接 Lakebase 时受 Databricks 身份与 PG 角色约束；分析通过 RT 访问时，Unity Catalog 先做表名解析和权限校验，再下发受控的存储访问；如果还有程序可以绕过这些入口直接访问存储，需要单独收敛。RT 当前不支持含 `jsonb`、数组、`vector` 等类型的表，也不支持启用行级安全或列级授权的表，规划分析模型时应提前核对。[RT 支持范围](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt)

**上线前的检查清单。** 确认 Lakebase 的 PostgreSQL 版本与区域可用性；确认写入路径使用 PG 事务语义，读路径按业务选择 PG 读、Synced Tables、RT 或 CDF；确认 Unity Catalog 的授权、凭据和审计覆盖查询与连接两端；确认 RT Beta 与 CDF Public Preview 的适用范围；为缩到零、分支和独立分析计算分别设定资源与成本边界。这样可以把「实时」「弹性」「湖仓一体」这些产品说法，还原成可验证的指标。

## 七、资料来源

- Databricks： [Lakebase 架构](https://docs.databricks.com/aws/en/oltp/projects/architecture) · [LTAP](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) · [Lakehouse//RT](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) · [Synced Tables](https://docs.databricks.com/aws/en/oltp/projects/sync-tables) · [Lakebase CDF](https://docs.databricks.com/aws/en/oltp/projects/lakebase-cdf) · [Autoscaling](https://docs.databricks.com/aws/en/oltp/projects/autoscaling) · [Scale to zero](https://docs.databricks.com/aws/en/oltp/projects/scale-to-zero)
- Neon： [项目历史](https://neon.com/about-us) · [架构](https://neon.com/docs/introduction/architecture-overview) · [分支](https://neon.com/docs/introduction/branching) · [只读节点](https://neon.com/docs/introduction/read-replicas)
- 公告与复盘： [Neon 收购](https://www.databricks.com/company/newsroom/press-releases/databricks-agrees-acquire-neon-help-developers-deliver-ai-systems) · [Lakebase 预览](https://www.databricks.com/blog/announcing-lakebase-public-preview) · [Mooncake 加入](https://www.databricks.com/blog/mooncake-labs-joins-databricks-accelerate-vision-lakebase) · [Electric 加入](https://www.databricks.com/blog/electric-joins-databricks-bring-wasm-postgres-ai-agent-sandboxes) · [LTAP 公告](https://www.databricks.com/company/newsroom/press-releases/databricks-launches-ltap-first-lake-transactionalanalytical) · [Mooncake 团队复盘](https://neon.com/blog/pg-mooncake-is-gone-long-live-mooncake)

---

*核对日期：2026-12-10。产品能力分阶段发布，具体可用范围以对应区域与版本的官方文档为准。*
