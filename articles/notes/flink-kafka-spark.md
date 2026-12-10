## 流批生态的分工

一条分析链路可以有不同的输入和输出。以订单为例，PostgreSQL 负责下单事务，CDC 提取变更，Flink 可持续加工并写出湖表，Trino 或 DuckDB 对已发布的数据执行查询。如果任务只是加速当前业务库中的报表，`pg_duckdb` 可以在同一条 PostgreSQL 连接里完成。需要跨库汇总、处理乱序事件、实时产出指标，或让多个下游独立消费时，才会用到对应的采集、流计算和存储组件。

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
