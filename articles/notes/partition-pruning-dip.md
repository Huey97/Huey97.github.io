## 谓词只在小表上，大表怎么跳过数据

TPC-H 里很多查询的过滤条件只写在维表上。例如 Q17 的 `p_brand` 与 `p_container` 在 `part` 上，`lineitem` 自身没有直接谓词；执行器却要扫描海量 `lineitem`，再在连接时把绝大多数行丢掉。传统谓词下推只能把已有的谓词往下推，对这种“事实表连接列上没有谓词”的情况无能为力。

数据诱导谓词（data-induced predicates，diP）用统计信息补上这一步：如果 `part` 上过滤后的 `p_partkey` 只落在某个范围，而 `lineitem.l_partkey` 与它等值连接，那么不在这个范围的 `lineitem` 分区或行组一定不会产生结果。diP 把维表谓词转换成事实表上的过滤条件，在优化阶段就跳过这些数据；查询执行本身不需要额外的过滤算子。[Data-Induced Predicates](https://www.vldb.org/pvldb/vol13/p252-orr.pdf)

### 效果与依赖

E04 使用 zone-map、直方图、Bloom filter 和 range-set 等统计来构造 diP。用现有集群常备的 zone-map 就有收益；使用更完整的 range-set 统计时，TPC-H、TPC-DS 与 Join Order Benchmark 中 50% 的查询可以跳过至少 33% 的输入，论文报告生产环境的中位查询约快 2 倍。对 100GB 的 TPC-H Q17，初始 I/O 减少约 20 倍，因为 `part` 上只有两个分区满足谓词，diP 让 `lineitem` 的许多分区无需读取。

它有效的前提是**连接列上的取值与过滤列上的取值有统计相关**：分区/行组的 min-max 或 range-set 能覆盖实际取值，且统计不能过期。维表过滤后取值范围越窄、事实表按连接列聚簇或分区得越好，跳过率越高；如果数据分布完全随机、每个分区都包含所有连接键，diP 能排除的分区就很少。

### 动态分区裁剪：运行时再确认一次

trino 的动态分区裁剪解决的是星型模式中的另一面：事实表按日期分区，维表 `date_dim` 有过滤条件，但 SQL 文本里没有对事实表的过滤。执行时，worker 先从维表收集满足连接条件的键值并送给协调器，协调器据此生成事实表的分区过滤条件，跳过不匹配的分区。与只对 ORC/Parquet 广播连接生效的早先动态过滤不同，动态分区裁剪适用于任意存储格式，也适用于广播连接和分区连接。[Trino: Dynamic Partition Pruning](https://trino.io/blog/2020/06/14/dynamic-partition-pruning)

两类技术的共同点是：过滤器不再只出现在 SQL 的 `WHERE` 树里，而是由连接关系、统计信息和运行时数据推导出来。区别在于 diP 在优化阶段用静态统计跳过数据，动态分区裁剪在运行时用实际键值跳过分区。

### 与 AQE、广播过滤的关系

Spark 的自适应查询执行（AQE）在 shuffle 之后用真实统计重新选择连接策略、合并过小的分区、拆分倾斜分区；它处理的是运行时的数据分布问题，和静态的 diP 互补。[Spark SQL Performance Tuning](https://spark.apache.org/docs/latest/sql-performance-tuning.html) 在工程实现上，动态过滤往往需要额外的等待与协调：必须先读到维表过滤结果，事实表扫描才能确定要跳过哪些分区。维表很小、事实表很大时这笔等待通常值得；维表本身也很大或高并发、低延迟要求严格时，需要评估额外延迟。

### 检查清单

1. 连接键与过滤列是否落在相同或可推导的取值域？类型、字符集、时区转换是否一致？
2. 事实表是否按连接键分区、排序或聚簇？row group 的 min/max 是否足够窄？
3. 统计是否来自最新数据？大量更新、合并小文件或跨分区写入后，zone map 与分区元数据是否已刷新？
4. 是否需要在 `EXPLAIN` 里看到分区裁剪或 `dynamic filter` 节点？实际读取的分区数、row group 数是否减少？
5. 收益是否会被额外的调度、等待或小文件开销抵消？
