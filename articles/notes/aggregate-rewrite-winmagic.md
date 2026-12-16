## Q17 的聚合子查询与 WinMagic

TPC-H Q17 的结构是“外层过滤 + 内层按关联键求平均 + 外层比较阈值”。数据库如果直接按嵌套循环执行，每行 `part` 都要重新扫一遍 `lineitem`；如果只做最简单的去相关，仍可能保留两次对大表的访问。WinMagic 展示的是另一种方向：把相关聚合改写成窗口函数，并把外层的过滤条件提前，使一次扫描同时完成分组计算与外层连接。

WinMagic 的论文把改写拆成三步：先检查查询是否满足可变换条件，再把聚合转换成按关联键分区的窗口计算，最后利用连接或键约束把外层与窗口结果合并。以 Q17 为例，原查询在 `lineitem` 上求每个 `l_partkey` 的平均 `l_quantity`，再与 `part` 中特定品牌与容器的平均阈值比较；改写后可以先在 `lineitem` 扫描时计算窗口平均值，`part` 的过滤在聚合前参与，从而消掉一次对 `lineitem` 的访问。[WinMagic: Subquery Elimination Using Window Aggregation](https://liuyehcf.github.io/resources/paper/WinMagic-Subquery-Elimination-Using-Window-Aggregation.pdf)

论文在 DB2 上的结果说明了收益与边界：

| 查询 | 规模 | 相对既有 magic decorrelation 的报告结果 |
| --- | --- | --- |
| Q17 | 100GB | 约 50% 提升；很大部分来自消除一次 `lineitem` 访问 |
| Q2 | 100GB | 约 10%–15%；涉及的表较小，冗余访问的页可能在缓冲池中 |
| Q17 | 10TB | 50%–60% |
| Q2 | 10TB | 约 50% |

这说明优化收益不只取决于改写有多“漂亮”，还取决于瓶颈是 CPU、I/O 还是缓存命中。Q2 在 100GB 上提升较小，并不意味着改写无效，而是冗余访问的成本被缓冲池吸收了一部分。

### 相关聚合子查询的几种改写方向

- **分组预聚合 + 连接。** 先按关联键计算 `avg`、`sum`、`count` 等，再与外层做等值连接。这是最通用的去相关方式；前提是关联条件为等值、分组键与外层键的映射关系明确。
- **窗口函数消除。** WinMagic 用 `avg(...) OVER (PARTITION BY l_partkey)` 之类的形式把聚合放回扫描阶段，再与外层连接或过滤合并。它适合“按关联键求聚合、再与外层比较”的形态，但依赖键唯一性与空值语义。
- **提前聚合（eager aggregation）。** 在连接前先对一侧做部分聚合，把行数压下来再接另一侧；Yan 与 Larson 的 eager/lazy aggregation 讨论的就是在什么条件下提前聚合是等价的，以及如何估计收益。[Eager and Lazy Aggregation](https://www.vldb.org/conf/1995/P345.PDF)
- **把 GROUP BY 纳入连接优化。** 分组本身可能改变连接顺序与中间结果大小，单独把聚合放在最后，会错过“先聚合再连接”的计划。F03 讨论了把 group-by 与连接顺序联合考虑的做法。[Including Group-By in Query Optimization](https://www.vldb.org/conf/1994/P354.PDF)

### 物化视图：把代价从查询时移到维护时

与改写等价相关的另一条路线是物化视图。Goldstein 与 Larson 的论文解决的是“物化视图已经存在时，优化器如何按代价决定用不用它”：它把视图匹配实现为基于变换的优化器规则，为每个查询生成多个改写，再与原始计划一起比较代价。论文在 SQL Server 上使用 1000 个随机 SPJG 视图测试，平均每查询优化时间约 0.15 秒，且随视图数量线性增长；1000 个视图时约 87% 的查询最优计划使用了视图。[Optimizing Queries Using Materialized Views](https://sigmodrecord.org/2001/06/14/optimizing-queries-using-materialized-views-a-practical-scalable-solution/)

代价是数据新鲜度与维护：每次基表变化都要维护视图，或者接受定时刷新带来的延迟。对 Q1、Q5、Q13 这类聚合型查询，预聚合可以省掉大量运行时计算；对更新频繁的在线表，它可能把问题推到刷新窗口。

### 边界

聚合改写最怕语义细节：`COUNT(*)` 与 `COUNT(col)` 对 NULL 的处理不同；空输入时 `SUM` 返回 NULL，而某些改写会返回一行 `0`；带 `HAVING` 或窗口分区的查询要确认过滤发生在聚合前还是后。CSE 与窗口函数可以减少重复表达式，但同一表达式在聚合前和聚合后的值不一定相同，必须沿着相同的分组与过滤上下文复用。
