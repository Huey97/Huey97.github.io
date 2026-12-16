## 只关心“有没有匹配”时，内连接会做多余的事

`EXISTS`、`IN`、`NOT EXISTS` 与 `NOT IN` 在业务 SQL 里很常见。它们问的是“是否存在匹配行”，而不是“匹配了多少行”。如果直接用内连接来回答，外表的一行会按照匹配次数被复制，最后再用 `DISTINCT` 去重；这既产生多余的中间行，也让去重成为一个昂贵的单独步骤。

优化器把这类模式转换为两种算子：

- **半连接（semijoin）**：外行只要在内表找到至少一个匹配就输出一次，不复制匹配次数。
- **反连接（antijoin）**：外行在内表没有任何匹配时输出。

TPC-H 中 Q4 的 `EXISTS`、Q20 的 `IN`、Q21 的 `EXISTS` 与 `NOT EXISTS`、Q22 的 `NOT EXISTS` 都是典型例子；Q16 则考验 `IN` 与 `NOT IN` 在可空列上的语义。

### 优化器有哪些半连接策略

公开资料把半连接在准备阶段的实现归为几类常见策略，优化器会根据表大小、索引、去重代价和相关性来选择：[Execution Strategies for SQL Subqueries](https://www.cse.iitb.ac.in/infolab/Data/Courses/CS632/2010/Papers/subquery-proc-elhemali-sigmod07.pdf) · [Oracle 19c Query Transformations](https://docs.oracle.com/en/database/oracle/oracle-database/19/tgsql/query-transformations.html)

| 策略 | 做法 | 主要代价或前提 |
| --- | --- | --- |
| Table pullout | 把内表直接提到外层，用连接处理 | 只适用于内表按连接键去重后的简单形态 |
| Duplicate weedout | 先连接，再用临时表按外键去重 | 需要额外的去重结构与临时空间 |
| FirstMatch | 对外行逐行查内表，找到第一条匹配即停 | 依赖内表连接键索引；匹配集中时受外行驱动影响 |
| LooseScan | 按内表连接键分组扫描，每组只取一个值 | 适合内表连接键有序或可利用索引扫描 |
| Materialization | 把内表结果物化后做半连接 | 物化开销与内表结果大小有关 |

这些策略不是同一个执行模板的不同名字，而是代价差异很大的物理实现。不同优化器的转换范围和开关不同：有的系统让 `EXISTS` 与 `IN` 共用半连接转换，有的把 `NOT IN`、`NOT EXISTS` 及其取反形式转为反连接；语义前提比具体版本号更关键。[Oracle 19c Query Transformations](https://docs.oracle.com/en/database/oracle/oracle-database/19/tgsql/query-transformations.html) · [Decorrelating Subqueries](https://techcommunity.microsoft.com/blog/sqlserver/decorrelating-subqueries/383159)

### 空值语义：为什么 `NOT IN` 不能随便改写

三值逻辑是半连接与反连接转换里最容易出错的地方：

- `x IN (SELECT y ...)` 在子查询返回 NULL 且没有匹配时，结果可能是 UNKNOWN，而不是 FALSE。
- 因此 `x NOT IN (SELECT y ...)` 在子查询含 NULL 时可能对任何 `x` 都不返回 TRUE；直接改写成反连接会多返回行。
- `NOT EXISTS` 只判断集合是否为空，不受内表 NULL 值的影响，通常更容易安全地改写为反连接。

此外还有几类前提：`IN` 子查询可能需要对连接键去重；外连接上的过滤如果写在 `ON` 还是 `WHERE` 会影响语义；`NOT EXISTS` 与 `LEFT JOIN ... IS NULL` 的等价化需要证明匹配行上过滤列为非空。PostgreSQL 文档明确说明 `NOT IN` 与 `NOT EXISTS` 在 NULL 下的行为差异；[Oracle 19c Query Transformations](https://docs.oracle.com/en/database/oracle/oracle-database/19/tgsql/query-transformations.html) 和 [SQL Server 的去相关实践](https://techcommunity.microsoft.com/blog/sqlserver/decorrelating-subqueries/383159) 也都把子查询展开、反连接和空值处理放在同一套语义约束下。

### 看计划时确认什么

在 `EXPLAIN` 里，半连接和反连接可能表现为 `Hash Semi Join`、`Nested Loop Semi Join`、`Hash Anti Join`、`Hash Right Anti Join` 等节点，也可能在改写后表现为普通连接加 `Distinct`/`Group By`。关注三件事：内表是否被按连接键去重、外行是否只返回一次、去重发生在连接前还是连接后。若 `NOT IN` 的计划里出现意外的 `Materialize` 或 `Hash Anti Join`，先核对列的可空性与 `NOT NULL` 约束是否被优化器看见。
