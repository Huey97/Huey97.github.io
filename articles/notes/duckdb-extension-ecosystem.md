## 连接器、开放湖表与 PG 集成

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
