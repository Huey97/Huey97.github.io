## TPC-H 的估计为什么“不现实地好”

Leis 等人在 2015 年的论文里做了一个后来被反复引用、也常被误解的对照：PostgreSQL 的简单基数估计器在几条较大的 TPC-H 查询上估得相当准，在真实 IMDB 数据的 JOB 查询上却出现严重高估和低估。作者因此没有用 TPC-H、TPC-DS 或 SSB 作为主要评测集，理由很直接：这些基准的数据生成器采用了均匀、独立等假设，正好与优化器的简化假设一致；对基数估计来说，它们太“友好”了。[How Good Are Query Optimizers, Really?](https://www.vldb.org/pvldb/vol9/p204-leis.pdf)

十年后的回顾把这一点说得更具体：TPC-H 中每个订单包含 1 到 7 个 `lineitem`，取值均匀随机；真实数据里有取值偏斜、频率偏斜、连接命中率偏斜，以及列间、表间的相关。例如 `model='accord' AND make='honda'` 中，第二个谓词可能不再增加选择性，独立性假设会把行数乘错。[Still Asking: How Good Are Query Optimizers, Really?](http://www.vldb.org/pvldb/vol18/p5531-viktor.pdf)

所以 TPC-H 适合验证实现是否正确、执行方式和改写是否有效，却不适合作为“基数估计器够不够好”的最终证据。一个估计器在 TPC-H 上误差很小，移到真实业务表上仍可能被偏斜和相关性击穿。

### 基数估计如何影响计划

基数估计是行数，不是字节数。它沿着连接和过滤向上传播，决定了：

- 连接顺序：哪个子集先连，中间结果更小。
- 连接算法：小表适合广播/嵌套循环，大表更适合哈希或排序合并。
- 聚合方式：哈希聚合还是排序聚合，是否需要落盘。
- 并行与内存：是否值得拆成并行分区，哈希表能否放进内存。

TPC-H Q9 有 6 张表和多列表达式，估计误差会沿连接链放大；Q17、Q18 的子查询改写后，如果对分组基数估计不准，去相关后的连接计划也可能选错探测端。真实 JOB 查询的误差更大的同时，查询自身连接更多，错误会级联到最外层。

### 统计信息能补到哪一层

- **单列统计。** PostgreSQL 的 `ANALYZE` 收集每列的 NULL 比例、不同值个数、MCV 列表和直方图；选择率估计按这些统计计算。官方文档给出了逐步示例，可以看到过滤条件如何转换成行数估计。[PostgreSQL: Row Estimation Examples](https://www.postgresql.org/docs/current/row-estimation-examples.html)
- **多列统计。** `CREATE STATISTICS` 可以收集函数依赖、不同值计数（ndistinct）和 MCV 列表，缓解列间相关导致的独立性错误；PostgreSQL 文档用具体例子展示何时有效。[PostgreSQL: Multivariate Statistics Examples](https://www.postgresql.org/docs/current/multivariate-statistics-examples.html)
- **跨表统计。** 外键连接上的列间相关比单表多列相关更难；传统统计通常假设连接两侧独立。pgsql-hackers 上的一份 POC 尝试用连接 MCV 统计修正 JOB 上的低估：在 PostgreSQL 上只增加一个连接统计对象，就把 JOB 冷跑从 140.75s 降到 85.81s、热跑从 117.72s 降到 65.24s。这是原型补丁的结果，也说明跨表统计的收益与实现复杂度都真实存在。[pgsql-hackers: join statistics POC](https://www.postgresql.org/message-id/CAK98qZ0LwJbUoiZjjFXitojHy4UskkjYDiSd_JZfGE9LbfZm9w%40mail.gmail.com)
- **运行时采样与学习型估计。** 索引采样、动态统计或神经估计器可以在查询时或后台补充信息，但会引入额外开销、训练成本与冷启动问题。

### 实践上先看什么

1. `EXPLAIN (ANALYZE, BUFFERS)` 对比估算行数与实际行数，找出偏差最大的节点，而不是只看总耗时。
2. 检查过滤条件是否因为函数、类型转换或参数化而无法使用统计；参数敏感计划需要额外关注。
3. 对相关列用 `CREATE STATISTICS` 并 `ANALYZE`，不要手工改 `pg_class` 里的统计值。
4. 对连接查询，确认统计是否在最新数据上收集；大表批量导入后忘记 `ANALYZE` 是常见原因。
5. 用真实数据的样本或 JOB 而不是只跑 TPC-H 来验证估计器；TPC-H 能通过不代表真实负载能通过。
