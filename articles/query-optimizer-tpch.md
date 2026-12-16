# 查询优化器：经典场景与 TPC-H 性能优化

`TPC-H` 的 22 条查询覆盖了优化器最常面对的几种结构：单表扫描与聚合、多表连接、相关子查询、半连接、反连接和外连接。它的数据集和查询固定、可重复，适合把“改写、基数估计、计划搜索、执行方式”各自贡献了什么拆开观察。但 `TPC-H` 也是一个系统级基准，测到的是整条 SQL 处理链路，不能把成绩全部归给优化器。本文按经典场景整理公开资料中的 TPC-H 结果，说明收益从哪里来、数字应该怎样读。

## 一、TPC-H 的 22 条查询在考什么

`TPC-H` 的数据模型由 8 张表组成：`region`、`nation`、`customer`、`supplier`、`part`、`partsupp`、`orders`、`lineitem`。规模用 `SF` 表示，`SF=1` 时 `lineitem` 大约 600 万行，常见实验还会跑到 100GB 和 10TB。标准文档定义了 22 条查询及其结果校验规则，完整定义以 [TPC-H 3.0.1 规范](https://www.tpc.org/tpc_documents_current_versions/pdf/tpc-h_v3.0.1.pdf) 为准。

按计划形态，可以把这些查询分成几组：

| 形态 | 代表查询 | 主要考验 |
| --- | --- | --- |
| 单表过滤、表达式与聚合 | Q1、Q6 | 扫描、表达式求值、向量化/编译执行 |
| 多表内连接 | Q3、Q5、Q7、Q8、Q9、Q10 | 连接顺序、连接算法、基数估计 |
| 相关聚合子查询 | Q2、Q17、Q18、Q20 | 子查询去相关、聚合改写 |
| `EXISTS` / `IN` / `NOT EXISTS` | Q4、Q16、Q20、Q21、Q22 | 半连接、反连接、空值语义 |
| 外连接与分组 | Q13 | 外连接化简、聚合语义 |
| 组合形态 | Q11、Q12、Q14、Q15、Q19 | 多种规则叠加后的代价判断 |

`TPC-H` 的数据生成器按规范产生相对均匀、独立的数据。对连接顺序和基数估计来说，这比真实业务数据“友好”得多：Leis 等人在 JOB 上的实验发现，PostgreSQL 的简单估计器在几条较大的 TPC-H 查询上相当准确，在真实 IMDB 连接上却会出现数量级的行数偏差。[How Good Are Query Optimizers, Really?](https://www.vldb.org/pvldb/vol9/p204-leis.pdf) 十年后的回顾仍然指出，TPC-H 的列间相关性、偏斜和长尾远少于真实数据。[Still Asking: How Good Are Query Optimizers, Really?](http://www.vldb.org/pvldb/vol18/p5531-viktor.pdf)

所以 TPC-H 适合回答“某类改写或执行方式在标准结构上能带来多大变化”，不适合单独预测真实负载上的优化器表现。阅读后面的数字时，先看它相对什么基线、在哪个规模、哪台机器上测得。

## 二、十个经典场景与 TPC-H 对应关系

下表把公开资料中反复出现的十类优化与 TPC-H 查询对应起来。这里的“量级”是论文或工程博客在各自环境中的报告值，彼此不能直接相加。

| 场景 | 代表查询 | 优化器在做什么 | 公开结果中的变化 | 主要边界 |
| --- | --- | --- | --- | --- |
| 谓词下推与列裁剪 | Q1、Q3、Q6 | 把过滤和投影尽量推到扫描或数据源；列存/Parquet 只读需要的列和行组 | 减少进入连接和聚合的行数、列数；Trino 等连接器还能把谓词传给数据源 | 函数、隐式转换、外连接会阻止下推；下推能力取决于数据源 |
| 连接顺序与代价搜索 | Q3、Q5、Q9 | 用动态规划、Cascades 或超图搜索枚举连接顺序，按代价选计划 | 中间结果大小随顺序呈指数级差异；估计错了，搜索也选不对 | 搜索空间、基数估计误差、非内连接与复杂谓词 |
| 子查询去相关 | Q2、Q4、Q17、Q18、Q20、Q21 | 把逐外行求值的依赖连接改写成普通连接、半连接或分组聚合 | HyPer 关闭/开启去嵌套：Q4 为 157,616ms 对 7ms，Q17 为 4,664ms 对 9ms；CedarDB 博客中 PostgreSQL 的 Q17 从 26 分钟降到手工改写的 2 秒内 | 外层很小且内层有索引时，嵌套循环可能更合适；去相关后的计划也要参与代价比较 |
| 半连接与反连接 | Q4、Q16、Q20、Q21、Q22 | 把 `EXISTS`、`IN`、`NOT EXISTS` 转成只返回一次匹配的半连接或反连接 | 不同优化器的转换范围与开关不同；`NOT IN` 的语义前提比版本号更关键 | `NOT IN` 遇到 NULL 的三值逻辑；去重位置；外连接化简前提 |
| 聚合改写、窗口与物化 | Q1、Q13、Q17 | 提前聚合、公共子表达式复用、用窗口函数消除相关聚合子查询，或匹配物化视图 | WinMagic 在 DB2 100GB TPC-H 上让 Q17 相对既有 magic decorrelation 提升约 50%，10TB 上为 50%–60% | 改写依赖键和分组语义；物化视图要维护，数据新鲜度有代价 |
| 分区裁剪、动态过滤与数据诱导谓词 | Q17 及多数连接查询 | 用维表谓词推导事实表上的过滤条件；运行时传播动态过滤；跳过不满足条件的分区或文件 | 数据诱导谓词在 100GB Q17 上把初始 I/O 降低约 20 倍；range-set 统计下 TPC-H/TPC-DS/JOB 中 50% 的查询可跳过至少 33% 输入 | 依赖列间相关与统计质量；动态过滤需要运行时等待和额外协调 |
| 基数估计与统计 | Q3、Q9、Q17、Q18 | 用直方图、MCV、多列统计或采样估算中间结果行数，作为代价模型输入 | 估计偏差会改变连接顺序和连接算法；JOB 上一个连接统计对象即可让总耗时下降 39%–45%（POC） | 真实数据的偏斜、相关列和跨表相关，单一估计器很难覆盖 |
| 执行模型与晚物化 | Q1、Q3、Q6、Q9、Q18 | 向量化或编译执行降低解释开销；晚物化减少列到行的拼接和中间结果 | X100 在 100GB TPC-H 上报告比此前技术高 1–2 个数量级的原始执行能力；同系统对比中 Typer 在 Q1 快 74%，Tectorwise 在 Q9 快 32% | 执行模型不等于逻辑改写；缓存、内存带宽和查询形态会改变结论 |
| 自适应执行与学习型优化 | 连接、倾斜与重复查询 | 运行期按真实统计重优化；在既有优化器上学习 hint 选择或计划排名 | Spark AQE 提供分区合并、倾斜拆分和连接策略切换；Bao 约 1 小时训练可超过传统优化器，Lero 报告相对 PostgreSQL 最多降低 70% 执行时间 | 尾部回退、训练与运维成本、可解释性和稳定性 |
| 验证与可重复实验 | Q1–Q22 | 用 `EXPLAIN ANALYZE`、profile、查询划分测试与差分计划测试核对计划和结果 | TLP 在多个数据库中发现 175 个未知 bug；DQP 复现 14/15 个已知连接 bug 并新发现 26 个 | 系统级基准混入 I/O 与执行层；微基准结论不能直接外推 |

下面几节展开其中影响最大的几条线索。

## 三、Q17 为什么能差出三个数量级

TPC-H Q17 的典型写法是在 `lineitem` 上按 `l_partkey` 求平均数量，再让外层 `part` 与这个聚合结果比较：

```sql
SELECT sum(l_extendedprice) / 7.0 AS avg_yearly
FROM lineitem, part
WHERE p_partkey = l_partkey
  AND p_brand = 'Brand#23'
  AND p_container = 'MED BOX'
  AND l_quantity < (
    SELECT 0.2 * avg(l_quantity)
    FROM lineitem
    WHERE l_partkey = p_partkey
  );
```

如果优化器按逐行方式执行内层子查询，每一行候选 `part` 都要再扫一次 `lineitem`。CedarDB 的博客在 PostgreSQL、`SF=1` 上给出了一个可复现的观察：计划中的 `SubPlan` 被执行了 6088 次，每次扫描约 600 万行的 `lineitem`，Q17 耗时约 26 分钟；手工改写成“先按 `l_partkey` 预聚合，再等值连接”后不到 2 秒。[Reclaiming SQL's Declarative Power](https://cedardb.com/blog/unnest_sql/)

同一条查询还有两层不同的优化空间：

- **去相关。** Neumann 与 Kemper 在 HyPer 上对比了关闭/开启去嵌套的结果：`SF=1` 的 Q4 从 157,616ms 降到 7ms，Q17 从 4,664ms 降到 9ms。TPC-H 的子查询并不难去相关，这说明商业系统普遍具备这项能力是必要的，而不是可有可无的装饰。[Unnesting Arbitrary Queries](https://15799.courses.cs.cmu.edu/spring2025/papers/11-unnesting/neumann-btw2015.pdf)
- **消除重复访问。** WinMagic 把相关聚合改写成窗口聚合，并利用 `lineitem` 与 `part` 的连接关系消除一次对大表的访问。论文报告 DB2 在 100GB TPC-H 上 Q17 相对既有 magic decorrelation 提升约 50%，10TB 上为 50%–60%；表较小的 Q2 在 100GB 上只有 10%–15%，到 10TB 才扩大到约 50%。[WinMagic: Subquery Elimination Using Window Aggregation](https://liuyehcf.github.io/resources/paper/WinMagic-Subquery-Elimination-Using-Window-Aggregation.pdf)
- **少读分区。** 数据诱导谓词用 `part` 上的过滤条件推导 `lineitem` 连接列上不可能命中的取值，把谓词变成对事实表分区或行组的跳过条件。论文报告 100GB Q17 的初始 I/O 减少约 20 倍；在 TPC-H、TPC-DS 与 JOB 的混合集合里，使用 range-set 统计后 50% 的查询可以跳过至少 33% 的输入。[Data-Induced Predicates](https://www.vldb.org/pvldb/vol13/p252-orr.pdf)

这些结果不是同一层面的加法：去相关改变的是执行结构，WinMagic 改变的是聚合与连接的组织方式，数据诱导谓词减少的是扫描量；机器、规模和基线也不同。它们共同说明的是，Q17 的“慢”可能来自任何一个环节，单看总耗时无法定位问题。

Neumann 在 2025 年进一步处理了多层嵌套的子查询：论文示例在 PostgreSQL 16、TPC-H `SF=1` 上超过 26 分钟，应用广义去嵌套后为 1.3 秒，快于 1000 倍。作者也提醒，这项收益来自消除了依赖连接的二次复杂度，继续增大数据还会放大差距。[Improving Unnesting of Complex Queries](https://dl.gi.de/server/api/core/bitstreams/c1918e8c-6a87-4da2-930a-bfed289f2388/content)

## 四、连接顺序、半连接与基数估计

Q3、Q5、Q8、Q9 这类查询把多张表按外键连接起来。System R 用动态规划按计划大小枚举左深树，把访问路径选择与连接排序统一进代价搜索；Cascades 把规则、Memo 和搜索调度拆分，成为许多现代优化器的骨架；DPhyp 则用超图处理涉及三个以上关系的复杂谓词以及外连接、反连接等非内连接。[Access Path Selection in a Relational Database Management System](https://courses.cs.duke.edu/compsci516/cps216/spring03/papers/selinger-etal-1979.pdf) · [The Cascades Framework for Query Optimization](https://15721.courses.cs.cmu.edu/spring2016/papers/graefe-ieee1995.pdf) · [Dynamic Programming Strikes Back](https://15721.courses.cs.cmu.edu/spring2020/papers/20-optimizer2/p539-moerkotte.pdf)

搜索算法能枚举的顺序很多，但选择依赖代价模型和基数估计。基数估计把每个连接或过滤后的行数估错，代价最小的计划就可能变成执行最慢的计划。Leis 等人用 JOB 指出，基数估计误差是坏计划的主要原因；而 TPC-H 生成的均匀、独立数据恰好符合优化器的简化假设，所以 TPC-H 上的估计看起来“不现实地好”。[How Good Are Query Optimizers, Really?](https://www.vldb.org/pvldb/vol9/p204-leis.pdf) 一份 2026 年的 pgsql-hackers POC 也显示，在 PostgreSQL 上针对 JOB 增加一个跨表连接统计对象后，冷跑从 140.75s 降到 85.81s，热跑从 117.72s 降到 65.24s；这是特定原型补丁的结果，不是现成功能。[pgsql-hackers: join statistics POC](https://www.postgresql.org/message-id/CAK98qZ0LwJbUoiZjjFXitojHy4UskkjYDiSd_JZfGE9LbfZm9w%40mail.gmail.com)

半连接与反连接解决的是另一类重复与语义问题。`EXISTS` 或 `IN` 只关心是否存在匹配，不需要内连接那样按匹配次数复制外行；`NOT EXISTS` 或 `NOT IN` 则只返回没有匹配的行。常见优化器把 `EXISTS`/`IN` 转为半连接，把 `NOT EXISTS`/`NOT IN` 转为反连接；工程上常见的策略包括 table pullout、duplicate weedout、first match、loose scan 和 materialization，选择取决于表大小、索引、去重代价与相关性。[Execution Strategies for SQL Subqueries](https://www.cse.iitb.ac.in/infolab/Data/Courses/CS632/2010/Papers/subquery-proc-elhemali-sigmod07.pdf) · [Oracle 19c Query Transformations](https://docs.oracle.com/en/database/oracle/oracle-database/19/tgsql/query-transformations.html) · [Decorrelating Subqueries](https://techcommunity.microsoft.com/blog/sqlserver/decorrelating-subqueries/383159) `NOT IN` 的三值逻辑是这里最常见的陷阱：内表返回 NULL 时，`x NOT IN (...)` 结果不是 TRUE 而是 UNKNOWN，不能随意改写成反连接；`NOT EXISTS` 通常更容易保持语义。

## 五、扫描、分区与执行层：优化器之外的变量

TPC-H Q1 和 Q6 几乎不涉及连接，却常被用来观察执行层。Q1 只扫描 `lineitem`，做一组表达式和聚合，计划非常简单，差异主要来自表达式求值、向量化批处理、编译执行和内存带宽。MonetDB/X100 用它作为 CPU 效率的显微镜，报告在 100GB TPC-H 上原始执行能力比此前技术高 1–2 个数量级。[MonetDB/X100: Hyper-Pipelining Query Execution](https://www.cidrdb.org/cidr2005/papers/P19.pdf) Kernel 级的对比论文把 HyPer 风格的编译执行（Typer）和 VectorWise 风格的向量化执行（Tectorwise）放进同一系统，只切换执行模型：单线程下 Typer 在 Q1 快 74%，Tectorwise 在 Q9 快 32%、Q3 快 4%，而 HyPer 与 PostgreSQL 的差距是 1–2 个数量级。[Everything You Always Wanted to Know About Compiled and Vectorized Queries](https://db.cs.cmu.edu/papers/2018/p2209-kersten.pdf) 列存中的晚物化也属于同一层：推迟把列拼成行，有时能比早物化快一个数量级，但并非所有负载都占优。[Materialization Strategies in a Column-Oriented DBMS](https://www.cs.umd.edu/~abadi/papers/abadiicde2007.pdf)

谓词下推和分区裁剪把过滤尽量前移。传统优化器把选择下推到扫描和连接之下；在分布式引擎里，Trino 可以把谓词、聚合等操作下推到连接器，或利用运行时收集的维表值做动态分区裁剪，跳过事实表中不可能命中的分区。[Trino: Pushdown](https://trino.io/docs/current/optimizer/pushdown.html) · [Dynamic Partition Pruning](https://trino.io/blog/2020/06/14/dynamic-partition-pruning) Spark 的 AQE 则把“运行时用真实统计重新优化计划”做成一套机制：合并 shuffle 分区、拆分倾斜分区、把 sort-merge join 转成 broadcast 或 shuffled hash join，并对倾斜连接做拆分。[Spark SQL Performance Tuning](https://spark.apache.org/docs/latest/sql-performance-tuning.html)

执行层与优化层的界线并非绝对。向量化、编译执行、晚物化和 AQE 都会改变代价模型所描述的代价；目标都是减少真实硬件上的时间，而不是让计划看起来更“理论最优”。

## 六、怎样做一次可信的 TPC-H 对比

TPC-H 数字容易失真，通常不是 SQL 本身的问题，而是比较方法的问题。至少有六项需要在实验记录里写清楚：

1. **基线。** 是关闭去相关、关闭向量化，还是和另一个数据库比？两者差异的归因完全不同。论文里的“提升 50%”可能只是从旧改写切换到新改写，而不是相对原始嵌套循环。
2. **规模与硬件。** `SF=1` 的缓存命中、并行度和 100GB/10TB 的分区布局会改变瓶颈；同一算法在小数据上测 CPU，在大数据上测 I/O。
3. **冷热缓存。** 首次执行的读盘时间与预热后的内存时间不能混在一起；论文通常报告预热后的单线程时间，工程中也要分别记录。
4. **重复与方差。** 取多次执行的中位数或预热后最小值，同时记录并行度、并发和缓存状态。
5. **计划与结果一起验证。** 用 `EXPLAIN (ANALYZE, BUFFERS)` 或引擎的 profile 看估算行数、实际行数、循环次数和缓冲区访问；DuckDB 的 profiling、PostgreSQL 的 `auto_explain`、HypoPG 都能帮助定位计划选择。[DuckDB Profiling](https://duckdb.org/docs/1.4/dev/profiling) · [PostgreSQL auto_explain](https://www.postgresql.org/docs/current/auto-explain.html) · [HypoPG](https://github.com/HypoPG/hypopg)
6. **结果正确性。** 改写、去相关、窗口化和 LLM 改写都是等价变换；等价性出错时结果可能静默错误。TLP 用 `p`、`NOT p`、`p IS NULL` 拆分查询对比结果，DQP 强制同一查询走不同计划对比结果，SQLancer 把这类方法用于自动化测试。[Finding Bugs in Database Systems via Query Partitioning](https://www.manuelrigger.at/preprints/TLP.pdf) · [Keep It Simple: Testing Databases via Differential Query Plans](https://bajinsheng.github.io/assets/pdf/dqp_sigmod24.pdf) · [SQLancer](https://github.com/sqlancer/sqlancer)

## 七、配套专题与十篇笔记

十篇独立笔记对每个场景展开做法、前提和反例：

- [谓词下推与列裁剪：先把不需要的数据挡在扫描前](notes/predicate-pushdown-projection.html)
- [连接顺序搜索：从 System R 到 DPhyp 与 Cascades](notes/join-order-search.html)
- [子查询去相关：TPC-H Q4、Q17 为什么差几个数量级](notes/subquery-decorrelation.html)
- [半连接与反连接：EXISTS、IN 和 NULL 的边界](notes/semijoin-antijoin.html)
- [聚合改写与物化：TPC-H Q17 的 WinMagic 视角](notes/aggregate-rewrite-winmagic.html)
- [分区裁剪、动态过滤与数据诱导谓词](notes/partition-pruning-dip.html)
- [基数估计与统计信息：TPC-H 很友好，JOB 不友好](notes/cardinality-estimation.html)
- [向量化与编译执行：TPC-H Q1 的 CPU 账单](notes/vectorized-compiled-execution.html)
- [自适应执行与学习型优化器：从 AQE 到 Bao](notes/adaptive-learned-optimizer.html)
- [如何验证一次优化：EXPLAIN、基准与差分测试](notes/explain-and-verification.html)

## 八、参考与延伸阅读

- **TPC-H 与基准**：[TPC-H 3.0.1 规范](https://www.tpc.org/tpc_documents_current_versions/pdf/tpc-h_v3.0.1.pdf) · [Join Order Benchmark（JOB）](https://github.com/gregrahn/join-order-benchmark)
- **优化器基础**：[Selinger 等，1979](https://courses.cs.duke.edu/compsci516/cps216/spring03/papers/selinger-etal-1979.pdf) · [Graefe，Cascades，1995](https://15721.courses.cs.cmu.edu/spring2016/papers/graefe-ieee1995.pdf) · [Moerkotte & Neumann，DPhyp，2008](https://15721.courses.cs.cmu.edu/spring2020/papers/20-optimizer2/p539-moerkotte.pdf) · [SQLite query planner](https://www.sqlite.org/queryplanner-ng.html)
- **子查询与聚合**：[WinMagic](https://liuyehcf.github.io/resources/paper/WinMagic-Subquery-Elimination-Using-Window-Aggregation.pdf) · [Neumann & Kemper，2015](https://15799.courses.cs.cmu.edu/spring2025/papers/11-unnesting/neumann-btw2015.pdf) · [Neumann，2025](https://dl.gi.de/server/api/core/bitstreams/c1918e8c-6a87-4da2-930a-bfed289f2388/content) · [CedarDB: Reclaiming SQL's Declarative Power](https://cedardb.com/blog/unnest_sql/) · [Elhemali 等，2007](https://www.cse.iitb.ac.in/infolab/Data/Courses/CS632/2010/Papers/subquery-proc-elhemali-sigmod07.pdf) · [Oracle 19c Query Transformations](https://docs.oracle.com/en/database/oracle/oracle-database/19/tgsql/query-transformations.html)
- **估计、代价与统计**：[Leis 等，2015](https://www.vldb.org/pvldb/vol9/p204-leis.pdf) · [Still Asking，2025](http://www.vldb.org/pvldb/vol18/p5531-viktor.pdf) · [PostgreSQL 行数估计](https://www.postgresql.org/docs/current/row-estimation-examples.html) · [PostgreSQL 多列统计](https://www.postgresql.org/docs/current/multivariate-statistics-examples.html)
- **执行、自适应与物化**：[MonetDB/X100](https://www.cidrdb.org/cidr2005/papers/P19.pdf) · [Neumann，2011](https://www.vldb.org/pvldb/vol4/p539-neumann.pdf) · [Abadi 等，2007](https://www.cs.umd.edu/~abadi/papers/abadiicde2007.pdf) · [Kersten 等，2018](https://db.cs.cmu.edu/papers/2018/p2209-kersten.pdf) · [Goldstein & Larson，2001](https://sigmodrecord.org/2001/06/14/optimizing-queries-using-materialized-views-a-practical-scalable-solution/) · [Spark AQE](https://spark.apache.org/docs/latest/sql-performance-tuning.html)
- **分区裁剪与学习型优化**：[Orr 等，Data-Induced Predicates](https://www.vldb.org/pvldb/vol13/p252-orr.pdf) · [Trino Pushdown](https://trino.io/docs/current/optimizer/pushdown.html) · [Trino 动态分区裁剪](https://trino.io/blog/2020/06/14/dynamic-partition-pruning) · [Bao](https://15799.courses.cs.cmu.edu/spring2022/papers/17-queryopt1/marcus-sigmod2021.pdf) · [Lero](https://www.vldb.org/pvldb/vol16/p1466-zhu.pdf) · [验证 LLM 改写](https://www.vldb.org/cidrdb/2026/leveraging-query-optimizers-to-verify-the-soundness-of-llm-based-query-rewrites-for-real-world-workloads.html)
- **验证工具**：[TLP](https://www.manuelrigger.at/preprints/TLP.pdf) · [DQP](https://bajinsheng.github.io/assets/pdf/dqp_sigmod24.pdf) · [SQLancer](https://github.com/sqlancer/sqlancer) · [DuckDB Profiling](https://duckdb.org/docs/1.4/dev/profiling) · [auto_explain](https://www.postgresql.org/docs/current/auto-explain.html) · [HypoPG](https://github.com/HypoPG/hypopg)
