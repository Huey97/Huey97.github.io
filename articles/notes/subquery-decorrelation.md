## 相关子查询为什么会变成逐行求值

TPC-H 的 Q2、Q4、Q17、Q18、Q20、Q21 都包含相关子查询。相关子查询的写法接近业务问题，读起来清楚，但如果优化器不把它改写成连接或聚合，执行层就可能按“外层每一行都执行一次内层”来求值。这样的依赖连接复杂度随两侧规模乘积增长，外层有几百万行时，性能会迅速恶化。

CedarDB 的博客在 PostgreSQL、TPC-H `SF=1` 上复现了 Q17 的这种情况：计划里的 `SubPlan` 被执行 6088 次，每次扫描约 600 万行的 `lineitem`，总耗时约 26 分钟；手工改写成“先按 `l_partkey` 预聚合，再等值连接”后不到 2 秒。[Reclaiming SQL's Declarative Power](https://cedardb.com/blog/unnest_sql/)

去相关（decorrelation / unnesting）做的事，就是把这个“每行求值一次”的依赖结构，改写成只对每个不同参数值求值一次，再用普通连接、半连接或分组把结果接回外层。

### 三种常见形态

- **标量聚合子查询。** 例如 Q17 中的 `0.2 * avg(l_quantity)` 按 `p_partkey` 求值。改写可以先按关联键分组计算聚合，再与外层连接；如果连接键唯一，还能进一步消掉重复访问。
- **`IN` / `EXISTS` 成员谓词。** Q4、Q20、Q21 这类只关心是否存在匹配的查询，改写目标是半连接或直接转成连接加去重，避免为每个外行重复扫描。
- **嵌套聚合与多层相关。** Q18 先按订单聚合再筛选外层客户；更深的嵌套需要逐层消除依赖连接，不能只处理最内层。

### 改写之外：WinMagic 与窗口聚合

WinMagic 用另一种方式消除相关聚合：把内层聚合改写成按关联键分区的窗口函数。以 Q17 为例，可以先按 `l_partkey` 计算每组的平均数量，再让 `part` 在聚合前参与计算，从而去掉对 `lineitem` 的一次访问。论文报告 DB2 在 100GB TPC-H 上 Q17 相对已有的 magic decorrelation 提升约 50%，10TB 上为 50%–60%；由于 Q2 涉及的表较小，它在 100GB 上的收益只有 10%–15%，到 10TB 才扩大到约 50%。[WinMagic: Subquery Elimination Using Window Aggregation](https://liuyehcf.github.io/resources/paper/WinMagic-Subquery-Elimination-Using-Window-Aggregation.pdf)

这类 rewrite 依赖严格的前提：关联键唯一性、分组语义、空值和重复计数的处理。对 `IN` 改为半连接时，也不能简单用内连接替代，否则外行会按匹配次数被复制。Microsoft 与 Oracle 的文档也把这组变换按语义分类说明。[Decorrelating Subqueries](https://techcommunity.microsoft.com/blog/sqlserver/decorrelating-subqueries/383159) · [Oracle 19c Query Transformations](https://docs.oracle.com/en/database/oracle/oracle-database/19/tgsql/query-transformations.html)

### 去相关不一定总是嵌套循环的替代品

Neumann 与 Kemper 在 HyPer 上给出的数字非常醒目：TPC-H `SF=1` 的 Q4 从 157,616ms 降到 7ms，Q17 从 4,664ms 降到 9ms（关闭与开启去嵌套）。[Unnesting Arbitrary Queries](https://15799.courses.cs.cmu.edu/spring2025/papers/11-unnesting/neumann-btw2015.pdf) 但这不意味着所有相关子查询都应转成连接：当外层很小、内层有合适索引时，按外层键做索引查找的嵌套循环可能比先物化整组聚合更便宜。现代优化器会把“保留嵌套求值”和“去相关后的连接计划”放在同一代价框架里比较，而不是看到子查询就一律改写。

更复杂的多层嵌套需要更一般的算法。Neumann 在 BTW 2025 给出的广义去嵌套示例在 PostgreSQL 16、TPC-H `SF=1` 上超过 26 分钟，应用算法后降到 1.3 秒。[Improving Unnesting of Complex Queries](https://dl.gi.de/server/api/core/bitstreams/c1918e8c-6a87-4da2-930a-bfed289f2388/content)

子查询执行策略的系统谱系可参考 Elhemali 等人的工作：不同策略适用于不同的去重、空值和代价条件。[Execution Strategies for SQL Subqueries](https://www.cse.iitb.ac.in/infolab/Data/Courses/CS632/2010/Papers/subquery-proc-elhemali-sigmod07.pdf)
