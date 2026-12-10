## 路由、扫描与代价

`pg_duckdb` 由 MotherDuck、Hydra 和 DuckDB Labs 于 2024 年公开合作，2025 年发布 `v1.0.0`。截至核对日，GitHub 最新正式发布为 2026 年 11 月 23 日的 `v1.2.2`，内嵌 DuckDB `v2.0.1`。它以 PostgreSQL 作为连接和 SQL 入口，使分析查询可在同一条语句中访问 PG 表与外部文件，也可以显式调用 DuckDB SQL。[项目起源](https://motherduck.com/blog/pg_duckdb-postgresql-extension-for-duckdb-motherduck/) · [v1.0.0 发布](https://github.com/duckdb/pg_duckdb/releases/tag/v1.0.0) · [v1.2.2 发布](https://github.com/duckdb/pg_duckdb/releases/tag/v1.2.2)

最初要解决的是应用数据已经在 PostgreSQL 中，而报表与外部文件联查又依赖另一套分析引擎。2024 年 10 月的 Beta 已展示使用 DuckDB 扫描当前 PG 数据及对象存储。把 DuckDB 放进 PostgreSQL 后端后，客户端可以保留 PG 协议，扫描本库 PG 表时可沿用当前事务快照，也能选用 MotherDuck 处理已放到云端的数据。这个选择省去为本库数据预建镜像的步骤，查询时需要承担从 PG 读取和转换行数据的开销。[MotherDuck 项目介绍](https://motherduck.com/blog/pg_duckdb-postgresql-extension-for-duckdb-motherduck/) · [Beta 公告](https://motherduck.com/blog/pgduckdb-beta-release-duckdb-postgres/) · [PG 表读取实现](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/scan/postgres_table_reader.cpp)

- **路由与执行。** PG 执行语法分析、语义解析和规则改写。规划钩子识别 DuckDB 表和 DuckDB 专用函数，在满足条件时从 PG 查询树生成 DuckDB SQL 并包装为 Custom Scan。仅引用普通 PG 表的查询默认由 PG 处理，可用 `duckdb.force_execution = true` 尝试 DuckDB。结果从 DuckDB 的数据块转回 PG 元组。[规划钩子](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/pgduckdb_hooks.cpp) · [计划包装](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/pgduckdb_planner.cpp)
- **扫描 PG 表。** DuckDB 通过进程内适配器解析当前库的 PG 关系，读取当前 PostgreSQL 快照。可翻译的过滤与列投影交给内部 PG 扫描，扫描结果转换为 DuckDB 向量。查询开销包含 PG 读取和转换。与查询前维护列存副本的做法相比，这里的开销发生在查询时，需要读取并转换 PG 行数据。[扫描实现](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/scan/postgres_scan.cpp) · [PG 快照与读取](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/scan/postgres_table_reader.cpp)
- **DuckDB 表和文件。** `CREATE TEMP TABLE … USING duckdb` 可建会话级 DuckDB 内存表。此版本的持久 `USING duckdb` 表需要 MotherDuck 配置。`read_parquet`、`read_csv`、`read_json` 读文件，动态列用 `r['列名']`。`duckdb.query()` 可接收 `PIVOT` 等 DuckDB 特有语句。`httpfs`、`json` 随扩展提供，Iceberg、Delta、Azure 等按版本安装和授权。[建表实现](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/pgduckdb_ddl.cpp#L1362-L1452) · [查询语法](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/docs/gotchas_and_syntax.md) · [DuckDB 扩展支持](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/docs/extensions.md)
- **写入与权限。** 默认以不同事务分别写 PG 表和 DuckDB 表。部分 `INSERT INTO PG表 SELECT …` 可使用 DuckDB 供数，PG 的 `ModifyTable` 负责写入。需要核对实际角色、文件访问权限、类型转换及 SQL 兼容性。部署使用预加载和 `CREATE EXTENSION pg_duckdb`，项目提供容器和按 PG 主版本构建的软件包。[混合执行计划](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/src/pgduckdb_planner.cpp#L623-L655) · [事务行为](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/docs/transactions.md) · [部署与配置](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/README.md)

例如，已启用扩展和本地文件读取权限的 PostgreSQL 会话可直接把客户表与 Parquet 联查。[上游联查示例](https://github.com/duckdb/pg_duckdb/blob/v1.2.2/docs/gotchas_and_syntax.md#hybrid-queries-joining-postgresql-and-external-data)

```sql
SELECT c.id, sum(o['amount'])
FROM public.customers AS c
JOIN read_parquet('/data/orders.parquet') AS o ON c.id = o['customer_id']
GROUP BY c.id;
```
