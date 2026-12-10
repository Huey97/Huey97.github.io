## 约束与取舍

### 为什么同一类问题会有不同的技术路线



**为什么都喜欢用 DuckDB，但接进去以后形态不同。** 列式读取、向量化算子、Parquet 等文件访问和可嵌入的 C/C++ 引擎可以复用，产品的主要工程投入随之转向数据怎么送进去、权限怎么沿用、何时可见。`pg_duckdb` 按需把 PG 行存等数据送入分析算子，适合想省建表和同步维护的查询，但扫描仍有逐批读 PG 及转换开销。Aurora 则用同一类引擎解决外部湖文件读取，尽量避免把历史数据搬回事务库。[DuckDB 嵌入模型](https://duckdb.org/why_duckdb) · [pg_duckdb](https://github.com/duckdb/pg_duckdb) · [Aurora 湖表直读](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/query-iceberg-and-parquet-data.html)

**为什么 Databricks 愿意重做存储，其他产品继续用同步。** 独立 CDC 目标可以按下游需求改 schema、做清洗、保留一份长历史，重建与运维也可在目标系统单独进行。它很适合发布有独立生命周期的分析数据。代价是从事务提交到分析可见要经过解码、传输、应用和发布，频繁的小更新还会产生查找、删除标记及压实成本。Databricks 的 Mooncake 复盘明确指出了这种写放大。LTAP 围绕「按原事务快照查询当前状态」设计，由分析节点读共享存储中已经生成的列式表示，再按查询快照合入尚未物化的变化。这样改变了**新鲜度约束的所在位置**。复制进度让位于查询时的快照和增量读取，存储实现和两侧的版本管理更复杂。若下游想消费事件、重放和做状态计算，CDF、Flink 或 Kafka 仍提供单独的价值。[Mooncake 维护者复盘](https://neon.com/blog/pg-mooncake-is-gone-long-live-mooncake) · [Lakebase LTAP](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) · [RT 快照](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) · [Flink 容错](https://nightlies.apache.org/flink/flink-docs-stable/docs/learn-flink/fault_tolerance/)



**为什么云厂商在各自的平台上做出这些差异。** Databricks 从湖仓进入应用层，需要应用能用 PG 协议写回，并让生产数据迅速进入已有的 SQL、Agent 和治理工作流，Neon 提供了适合产品化的事务存储及分支基础。AWS 已有 Aurora、S3、Glue 和 Redshift，两个方向各有现成承接方。应用要读湖，就把 DuckDB 放在 Aurora 端，集中分析要读业务数据，就让湖仓或 Redshift 承接复制。火山 AIDAP 文档把生成分析表、开启同步和关闭同步做成显式操作，可以推导它首先解决应用团队接入分析数据的运维成本。各家选择的入口与它已经拥有的存储、计算和客户工作流相关。[Databricks 首发](https://www.databricks.com/blog/announcing-lakebase-public-preview) · [AWS Zero-ETL](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/zero-etl.html) · [火山生成分析表](https://docs.volcengine.com/docs/aidap/lakebase-generating-analysis-table?lang=zh)

### 把这些取舍落实到容量、延迟和恢复

下表把公开架构映射到常见的业务约束。「为什么适合」与成本是根据架构推导的，厂商明确披露的产品目标和适用范围见各自引用。

| 最先遇到的约束 | 为什么会采用这种做法 | 成本落在哪里 |
| --- | --- | --- |
| **少量联查跨越 PG、文件、历史湖表** | `pg_duckdb` 或 Aurora 的 DuckDB FDW 让应用和现有驱动继续通过 PG 连接发起查询，按需连接外部数据。取得所需列和范围后，本地引擎完成计算 | 避免长期维护物化副本，换来查询时的对象读取、网络与执行资源消耗。多源查询可见性分别取决于各数据源的快照或读取规则。[pg_duckdb](https://github.com/duckdb/pg_duckdb) · [Aurora 直查湖数据](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/query-iceberg-and-parquet-data.html) |
| **多引擎需要独立权限访问同一份分析数据** | `pg_mooncake`、Aurora → S3 Tables 或火山 AIDAP 的分析表同步把业务变更移交给湖；Flink 在业务上需要实时转换时承担状态、窗口和关联。用 Iceberg 等格式发布快照，再用 Catalog 给各引擎同一张表的名字和提交入口 | 物化副本允许单独调计算和保留期限，但要为摄取延迟、重放、更新/删除语义、压实及文件保留负责。Catalog 还能集中发放访问凭据，前提是引擎和存储路径落实授权。[Mooncake 架构](https://github.com/Mooncake-Labs/pg_mooncake/blob/v0.3/docs/ARCHITECTURE.md) · [AIDAP 分析表](https://docs.volcengine.com/docs/aidap/lakebase-generating-analysis-table?lang=zh) · [Iceberg REST](https://iceberg.apache.org/docs/latest/rest-protocol/) |
| **必须在独立分析计算上尽快看到刚提交的交易** | Databricks LTAP 把行列表示和事务可见性放到共同的存储链路，通过查询快照和增量合并缩短从提交到分析可见的间隔 | 存储服务需要管理列式物化、快照、近期变更和多引擎权限。使用 RT Beta 前应核对查询支持和组织治理要求。[LTAP 架构](https://docs.databricks.com/aws/en/oltp/projects/ltap-overview) · [RT 限制](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| **许多应用、PR 或 Agent 环境偶尔活跃，仍需持久化** | Neon 与 Databricks Lakebase 用存算分离保留数据，再按环境建立计算与分支 | 计算归零可能引入唤醒时间。生产数据在开发或沙箱的分支需明确权限和保留策略。[Neon 分支](https://neon.com/docs/introduction/branching) · [Lakebase 计算配置](https://docs.databricks.com/aws/en/oltp/projects/manage-computes) |

**用一笔退款把几个约束拆开。** 退款提交后，用户查看订单详情要求读到自己的写入，适合走能确认可见性的 PG 读路径。营业看板可以容纳秒级的可见性延迟，就可以用已同步的列存，测量从提交到 SQL 首次读到退款的时间。若看板要求查到查询开始前已提交的结果，同时又想隔离扫描算力，才有理由评估 LTAP 直读。财务离线审计更在意整个结算周期可回放，适合把变更写成带保留策略的 Delta 或 Iceberg 分析表。风控要持续关联支付、订单、退款的事件时间，Flink 的状态和迟到处理这时才有价值。[PostgreSQL MVCC](https://www.postgresql.org/docs/current/mvcc-c.html) · [Lakehouse//RT 快照](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) · [Lakebase CDF](https://docs.databricks.com/aws/en/oltp/projects/lakebase-cdf) · [Flink 事件时间](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/)

对这几条路径分别测量，才能检验架构取舍。高峰期上报源库 P99 提交延迟、分析 P99 和可见性延迟，可以看出隔离是否生效。增加 RO 时同时测新增节点初始化时长、复制或共享存储带宽和同步追赶时间，可以判断瓶颈属于节点还是存储层。对分支与缩到零则分别测建分支速度、首次连接时间和缓存热身后的查询表现。这样能将「实时」「弹性」「共享」等产品说法还原为业务可验证的指标。
