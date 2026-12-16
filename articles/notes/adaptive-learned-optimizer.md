## 静态计划错了以后，运行时还能做什么

传统优化器在查询开始前选一个计划，并假设统计信息能代表执行时的数据。真实系统里，统计可能缺失或过期，过滤后的行数可能和估计差几个数量级，数据倾斜也会让某个分区比别的分区慢很多。自适应执行和自适应查询处理试图在运行期用真实数据修正这些判断。

Spark 的 AQE（Adaptive Query Execution）覆盖了五类常见场景：合并过多的小 shuffle 分区、把倾斜的 shuffle 分区拆开、把 sort-merge join 转成 broadcast join、把 sort-merge join 转成 shuffled hash join、对倾斜连接做优化。它还把子计划合并、统计信息和连接策略放在同一套调优框架里；核心逻辑是：静态估计不准时，用 shuffle 后的真实统计重新选择计划。[Spark SQL Performance Tuning](https://spark.apache.org/docs/latest/sql-performance-tuning.html)

这类机制与 TPC-H 的关系要分两面看。TPC-H 的数据分布均匀，固定计划通常不会遇到严重的运行时倾斜；它的价值在于提供一个可重复的基线，观察静态估计和执行模型本身。真实负载中，偏斜、数据变化和参数变化更明显，AQE 这类运行期修正才体现出必要性。反过来，如果 TPC-H 上某套执行方式已经比另一种慢 1–2 个数量级，运行时自适应通常补不回这个差距。

### 学习型优化器：绕过基数估计，还是修补它

另一条路线是用学习模型改进优化器的某些环节。大致有三类：

- **替换或增强基数估计。** 用神经网络、采样或学习型模型估计连接结果行数，目标是缓解相关列和偏斜下的误差；代价是训练数据、推理时间和分布漂移。
- **学习代价模型或计划排名。** 不直接预测绝对延迟，而是学习两个计划谁更好。Lero 用成对比较器 `CmpPlan` 和原生优化器的基数估计“旋钮”生成候选计划，利用空闲资源在后台执行其他候选收集反馈；论文报告相对 PostgreSQL 最多降低 70% 的计划执行时间，相对其他学习型优化器最多降低 37%。[Lero: A Learning-to-Rank Query Optimizer](https://www.vldb.org/pvldb/vol16/p1466-zhu.pdf)
- **在既有优化器上选择 hint。** Bao 不取代 PostgreSQL 的优化器，而是预定义若干 hint 集（例如开关连接、扫描或并行相关特性），把“对每条查询选哪个 hint 集”建模为上下文多臂老虎机，用树卷积神经网络预测计划表现并用 Thompson 采样探索。作为 PostgreSQL 扩展即可集成，论文报告约 1 小时训练可以超过传统优化器，并降低尾延迟；DBA 可以按查询关闭它。[Bao: Making Learned Query Optimization Practical](https://15799.courses.cs.cmu.edu/spring2022/papers/17-queryopt1/marcus-sigmod2021.pdf)

Bao 的设计对应了学习型优化器的几个实际风险：训练时间、分布变化后的适应、尾部灾难（平均更快但少数查询出现巨大回退）、决策不可解释以及集成成本。只在少量 hint 集上做选择，动作空间比端到端生成计划小得多，这是它能够在较短时间收敛的原因之一。

### LLM 改写：需要验证器兜底

大模型可以生成 SQL 改写，但“读起来等价”不等于“语义等价”。CIDR 2026 的工作把改写后的查询交给优化器做验证，利用优化器能证明或反驳等价性的能力来过滤不安全的改写。[Leveraging Query Optimizers to Verify the Soundness of LLM-based Query Rewrites](https://www.vldb.org/cidrdb/2026/leveraging-query-optimizers-to-verify-the-soundness-of-llm-based-query-rewrites-for-real-world-workloads.html) 实践中，改写是否带来更快计划要交给代价模型和执行验证，是否等价要交给测试（如 TLP、DQP）或形式化检查，不能只看生成结果是否“看起来对”。

### 学习型方法的边界

- **TPC-H 不是训练或评估学习型优化器的好终点。** 它分布简单、查询固定；在 JOB 等真实数据上，基数估计误差和尾部回退更突出。一个方法在 TPC-H 上平均变快，不代表在偏斜数据上稳定。
- **反馈数据有偏。** 系统只能观察实际执行过的计划，没被选中的计划没有标签；探索不足会固化错误，探索过度会增加延迟。
- **可解释性与回退。** 线上出现回退时，需要能按查询关闭学习组件、恢复默认优化器，并保留计划与统计用于复盘。
