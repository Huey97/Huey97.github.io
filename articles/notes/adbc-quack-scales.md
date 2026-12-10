## 三条扩展路线

**ADBC（Arrow Database Connectivity）。** 给客户端提供基于 Arrow 列式内存的数据库访问接口。JDBC/ODBC 按行或逐值交付结果，列式引擎与客户端之间因此多一次行列转换；ADBC 直接把列式批次交给调用方，省掉转换和大部分类型映射。DuckDB 有 ADBC 客户端驱动，社区另有 `adbc_scanner` 扩展，可从 DuckDB 读取任意 ADBC 数据源。[ADBC 官方文档](https://arrow.apache.org/adbc/) · [DuckDB ADBC 客户端](https://duckdb.org/docs/stable/clients/adbc) · [adbc_scanner](https://duckdb.org/community_extensions/extensions/adbc_scanner)

**Quack。** 客户端通过 HTTP 连接持有数据库文件的 DuckDB 服务端，结果按原生列式序列化返回。嵌入式 DuckDB 只允许一个进程写入，多客户端共享同一份数据得先有人代持文件。Quack 让服务端独占文件、其余进程远程访问，不引入外部数据库，代价是单写者与部署运维。方向与 `postgres_scanner` 相反：后者是 DuckDB 去连 PostgreSQL。[Quack 概览](https://duckdb.org/docs/2.0/quack/overview) · [并发模型](https://duckdb.org/docs/2.0/connect/concurrency)

**DuckDB MPP（分布式执行）。** 单机内核已有多线程、morsel 驱动的并行执行；跨节点一层由 DuckDB Scales 提供。单机扩到容量或扫描时间上限后，只能把计划拆到多台机器：协调器拆分 SQL 计划，worker 用 DuckDB 执行阶段任务，阶段之间通过对象存储交接文件，小查询仍走单机路径，免得付协调开销。[DuckDB Scales 公告](https://duckdb.org/2026/12/01/duckdb-scales) · [执行架构说明](https://ducklabs.com/news/2026/12/01/duckdb-scales/) · [DuckDB 并发模型](https://duckdb.org/docs/2.0/connect/concurrency)
