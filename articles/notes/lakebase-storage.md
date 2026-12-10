## 事务存储与查询路径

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

Lakebase 有四条数据路径：

| 路径 | 如何取数 | 解决的问题与边界 |
| --- | --- | --- |
| Lakehouse → Lakebase Synced Tables | Lakeflow 将 Unity Catalog 源表发布为 Lakebase 的受管同步表，按快照、触发或持续方式刷新。创建时可启用 LTAP Direct Writes，让初次装载和快照模式的全量刷新直接写入后台存储，减轻在线计算端的批写负载 | 给应用提供 PG 上的低延迟在线查询，比如推荐特征。持续模式的文档最短配置间隔为 15 秒，实际新鲜度由管道进度决定。Databricks 建议应用按只读数据使用。[Synced Tables、Direct Writes 与同步模式](https://docs.databricks.com/aws/en/oltp/projects/sync-tables) |
| Lakebase → Lakehouse//RT | 独立分析计算直接读 Lakebase 存储及查询快照 | 分析查询可看到查询开始前已提交的 PG 数据。当前为 Beta、只读，受支持的 PG 版本、对象、权限和类型有范围，SQL 使用 Databricks 语义。[RT 使用和限制](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| Lakebase → Delta 变更流 | Change Data Feed 把 PG 行级变更发布为受管理的 Delta 历史表 | 供审计、流式消费和下游处理。当前为 Public Preview，与 RT 读取表当前状态的语义不同。[Lakebase CDF](https://docs.databricks.com/aws/en/oltp/projects/lakebase-cdf) |
| Lakehouse → Lakebase 联邦查询 | 普通 SQL warehouse 可通过注册目录把读取交给 Lakebase 计算 | 以湖仓 SQL 联查为入口，查询负载会使用 PG 算力。RT 路径适合需要独立分析计算的情况。[查询路径对比](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |

**独立分析计算解决什么。** 代价是新增一类资源与运维边界：分析算力、版本与权限要单独规划。只有长扫描确实挤占在线延迟时，才值得做这层隔离。[LTAP 架构](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview)

**与 Neon 单独使用时的差异。** Lakebase 的 PostgreSQL 底座来自 Neon。Neon 面向开发者的重点是数据库分支、部署预览和应用后端。Databricks 的交付重点是把事务服务、跨域分析与企业治理接起来。因此关键差异在于**湖仓读取、反向同步、变更流和权限审计**，单看 Serverless、PG 版本或分支能力很难判断产品适用性。[Neon 与 Databricks Lakebase 对照](https://neon.com/docs/introduction/neon-and-lakebase)

| 湖仓集成 | 数据方向与机制 | 背后的考量 |
| --- | --- | --- |
| 通过 Unity Catalog 查询 Lakebase 表 | 在 Unity Catalog 注册查询入口。Lakehouse//RT 在独立分析计算上读取事务存储和一致快照；普通联邦查询也可注册并查询，具体计算会占用 PG 实例 | 让分析读取当前业务状态，同时把扫描与在线交易隔离。应确认使用的是 RT 路径以及对象、类型、版本是否受支持。[RT 查询和限制](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| Synced Tables | Lakehouse → Lakebase。把已治理的湖表装入 PG 服务侧的托管同步表，按快照、触发或持续模式刷新 | 预先算好湖上大扫描，让在线应用以 PG 主键查询低延迟读取客户特征、风控名单或推荐结果，用一份服务侧副本换取稳定读取延迟。[Synced Tables](https://docs.databricks.com/aws/en/oltp/projects/sync-tables) |
| Change Data Feed | Lakebase → Delta。行级变更持续发布为受管理的 Delta 历史表 | CDF 为审计、下游流处理和事件消费保留「发生了什么」。RT 直读适合回答「现在是什么」。[Lakebase CDF](https://docs.databricks.com/aws/en/oltp/projects/lakebase-cdf) |
| 目录、权限与审计 | Unity Catalog 管理注册表的发现、分析访问权限及相关治理。直接连接事务端时，访问还取决于 Databricks 身份、PG 角色和 PG 对象权限 | 在湖仓入口复用数据治理和审计流程。要覆盖整条链路，应同时看 Unity Catalog 授权、Lakebase 连接身份、PG 内权限以及各端审计事件。[RT 权限](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) · [Lakebase 连接](https://docs.databricks.com/aws/en/oltp/projects/connect) · [审计日志](https://docs.databricks.com/aws/en/admin/system-tables/audit-logs) |
