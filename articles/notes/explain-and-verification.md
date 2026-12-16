## 优化是否成立，要用计划和结果同时证明

一次查询优化包含两个不同的问题：

1. **计划是否变快？** 需要确认新计划真的少读了数据、少做了计算、用了更合适的连接或并行方式。
2. **结果是否仍然正确？** 改写、去相关、窗口化、物化视图和 LLM 改写都是等价变换；一旦语义不成立，结果可能静默出错，而不会报错。

TPC-H 的 22 条查询自带结果校验，但它只能验证标准查询；对自定义改写，需要用测试工具补齐。下面是一套可以直接执行的检查顺序。

### 第一步：读计划，不只看总耗时

- `EXPLAIN` 看计划形状与估算行数；`EXPLAIN (ANALYZE, BUFFERS)` 看实际行数、循环次数、缓冲区命中和耗时。两者对照，先找估算与实际偏差最大的节点。
- 对 DuckDB，开启 profiling 可以看每个算子的耗时与行数，判断瓶颈在扫描、哈希连接还是聚合。[DuckDB Profiling](https://duckdb.org/docs/1.4/dev/profiling)
- 在 PostgreSQL 上，`auto_explain` 可以把慢查询的实际计划写入日志，适合捕获线上偶发的坏计划。[PostgreSQL auto_explain](https://www.postgresql.org/docs/current/auto-explain.html)
- 如果怀疑“加个索引会不会更好”，HypoPG 可以创建不占资源的假设索引，只用 `EXPLAIN` 观察优化器是否采用；它不会在 `EXPLAIN ANALYZE` 中真正使用，适合先做候选筛选。[HypoPG](https://github.com/HypoPG/hypopg)

### 第二步：把变量拆开

比较两种优化时，尽量让执行环境、数据规模、并行度、缓存状态和统计信息保持一致：

- **基线明确。** 是关闭某个优化开关，还是与另一版查询、另一数据库比较？
- **冷热分开。** 首次执行与预热后的时间分别记录。
- **重复与方差。** 取多次执行的中位数或预热后最小值，记录并行度、并发与缓存状态。
- **规模与瓶颈。** 小数据测 CPU、大数据测 I/O 与网络；TPC-H `SF=1` 的结论不一定适用于 100GB 或 10TB。
- **对照真实负载。** TPC-H 的均匀数据对估计器太友好；需要基数估计、自适应或学习型方法的结论时，补上 JOB 一类真实数据基准。[Join Order Benchmark](https://github.com/gregrahn/join-order-benchmark)

### 第三步：验证语义等价

- **TLP（Ternary Logic Partitioning）。** 任取一个布尔谓词 `p`，把查询拆成 `p`、`NOT p`、`p IS NULL` 三个分区，再组合结果，必须等于原查询。TLP 可用于 `WHERE`、`GROUP BY`、`HAVING`、聚合和 `DISTINCT`；作者用这套方法在多个数据库中发现 175 个未知 bug，其中 77 个是逻辑错误。[Finding Bugs in Database Systems via Query Partitioning](https://www.manuelrigger.at/preprints/TLP.pdf)
- **DQP（Differential Query Plans）。** 对同一查询强制使用不同执行计划，比较结果是否一致。DQP 复现了 TQS 发现的 15 个已知 bug 中的 14 个，又新发现 26 个唯一 bug；每个系统的实现不到 100 行代码。[Keep It Simple: Testing Databases via Differential Query Plans](https://bajinsheng.github.io/assets/pdf/dqp_sigmod24.pdf)
- **SQLancer。** 把 TLP、DQP、NoREC 等测试策略组织成面向多个数据库的自动化工具，适合持续测试优化器改动。[SQLancer](https://github.com/sqlancer/sqlancer)
- **对 LLM 改写。** 让优化器验证等价性，或至少对改写前后执行 TLP/DQP 与结果校验；不能把“模型说等价”当作证据。[验证 LLM 改写](https://www.vldb.org/cidrdb/2026/leveraging-query-optimizers-to-verify-the-soundness-of-llm-based-query-rewrites-for-real-world-workloads.html)

### 一张检查表

| 检查项 | 命令或工具 | 期望看到什么 |
| --- | --- | --- |
| 过滤是否下推 | `EXPLAIN` | 过滤位于扫描节点，扫描返回行数下降 |
| 连接顺序是否合理 | `EXPLAIN (ANALYZE, BUFFERS)` | 中间节点实际行数较小，没有巨大的中间连接 |
| 估算是否准确 | 估算 vs 实际行数 | 偏差可解释；偏差点能定位到统计或谓词 |
| 改写是否等价 | TLP / DQP / 结果对账 | 改写前后结果集一致，包括 NULL 边界 |
| 性能是否稳定 | 重复执行、冷热分开 | 收益超过方差，不依赖单次运行 |
| 计划是否可回退 | 开关或 hint | 线上出现回退时可以按查询恢复默认计划 |
