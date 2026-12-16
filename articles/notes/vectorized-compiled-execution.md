## Q1 的计划很简单，为什么还能量级差

TPC-H Q1 是对 `lineitem` 的单表扫描：按 `l_shipdate` 过滤，对若干列做加减乘，按两个单字符列分组计算 8 个聚合。它几乎没有连接顺序可优化，计划非常短，所有系统面对的是同一道题。正因为如此，Q1 成了比较**执行模型**的显微镜：解释器逐行调用、列式物化、向量化批处理、编译生成机器码，差别都落在表达式求值、哈希聚合和内存访问上。

Boncz 等人在 MonetDB/X100 中用 Q1 做了微基准。一项对传统关系数据库的 gprof 剖析显示，真正的算术和聚合只占执行时间约 10%，其余分散在记录字段访问、哈希表查找、锁与缓冲页等逐元组开销里；MonetDB/MIL 消除了大部分解释开销，但算子之间把整列物化，内存带宽成为瓶颈；手写 C 循环则达到 0.22 秒（AthlonMP）。X100 的向量化执行把操作单位改成一批驻留在缓存里的值，让编译器能够流水化，论文报告在 100GB TPC-H 上原始执行能力比此前技术高 1–2 个数量级。[MonetDB/X100: Hyper-Pipelining Query Execution](https://www.cidrdb.org/cidr2005/papers/P19.pdf)

### 编译执行与向量化不是同一回事

Neumann 提出的编译执行路线把查询计划编译成机器码，数据尽量留在 CPU 寄存器中，避免算子之间反复物化元组；论文还观察到，在 Q1 的初始计划里超过 50% 的时间花在哈希上，而这里只哈希两个简单值，说明算子内部的常数开销同样重要。[Efficiently Compiling Efficient Query Plans for Modern Hardware](https://www.vldb.org/pvldb/vol4/p539-neumann.pdf)

Kersten 等人的论文做了一次更干净的对照：把 HyPer 风格的编译执行（Typer）和 VectorWise 风格的向量化执行（Tectorwise）放在同一系统中，共享连接、聚合算法、哈希表布局和并行框架，只切换执行模型。在 TPC-H 的五条代表查询上：

- 单线程下，Typer 在 Q1 快 74%，Tectorwise 在 Q9 快 32%、Q3 快 4%。
- 指令数上 Tectorwise 最多多 2.4 倍，L1 数据缓存缺失最多多 3.3 倍，因为它把操作拆成步骤并在步骤间物化中间结果。
- 但 Q3、Q9 由哈希表探测主导，向量化探测可以产生更多并行缓存缺失，更好地隐藏内存延迟；数据与哈希表更大时，Tectorwise 的连接优势最多可增加 40%。
- 两者相对 PostgreSQL 的差距是 1–2 个数量级；在 10 核 20 线程上，五条查询的平均加速在 HyPer 中为 11.7 倍，VectorWise 为 7.2 倍。[Everything You Always Wanted to Know About Compiled and Vectorized Queries](https://db.cs.cmu.edu/papers/2018/p2209-kersten.pdf)

这组结果比“向量化一定快”或“编译一定快”更有用：它把差异拆到了指令数、缓存缺失和并行内存访问，也解释了为什么同一个执行模型在 Q1 和 Q9 上排名会反过来。

### 晚物化：列存里的另一个代价决定

列存最终要输出面向客户端的行。什么时候把各列拼成完整元组，是执行计划里的一个真实选择。早物化在读取列后立即组装元组，晚物化则尽量推迟拼接，让选择、连接等操作只处理位置或需要的列。Abadi 等人在论文中比较了多种物化策略，发现某些负载下晚物化可以比早物化快一个数量级，而在另一些负载下早物化更优；他们用 TPC-H scale 10 的 `lineitem` 投影验证了代价模型的预测。[Materialization Strategies in a Column-Oriented DBMS](https://www.cs.umd.edu/~abadi/papers/abadiicde2007.pdf)

### 这些属于优化器问题吗

严格说，向量化、编译执行和晚物化属于执行层，但它们改变代价模型里的常数与操作代价，进而改变计划选择。优化器如果在行存代价模型下挑选计划，再交给列存或向量化引擎执行，可能选到不同的最优顺序。这也是为什么 TPC-H 上“同一个优化器换一个执行引擎”与“同一个引擎换一个优化器”需要分开报告：总耗时把两层的收益混在了一起。
