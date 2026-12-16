## 顺序决定中间结果，代价决定顺序

TPC-H 的 Q3、Q5、Q7、Q8、Q9 把 3 到 6 张表连接起来。同一个连接图可以生成大量顺序：先连哪两张、是否生成 bushy 树、把哪一侧放在探测端、何时做聚合，都会改变中间结果的大小。若先把两个大表按低选择率条件连起来，会产生比最终结果大得多的中间集合；反过来，先用维表过滤事实表，再连接其他维表，往往能把行数压下来。优化器搜索连接顺序，本质上是在代价模型和基数估计的指引下，找中间结果总代价较小的计划。

### 从 System R 到 Cascades

Selinger 等人在 System R 中把访问路径选择和连接排序放进同一个基于代价的动态规划：按参与连接的关系集合从小到大枚举计划，只保留每个子集当前的最优计划，再向上组合。它假设左深树、只考虑内连接和简单的二元谓词，但奠定了“枚举 + 代价比较”的基本框架。[Access Path Selection in a Relational Database Management System](https://courses.cs.duke.edu/compsci516/cps216/spring03/papers/selinger-etal-1979.pdf)

Cascades 把优化器改造成更易扩展的结构：所有候选计划放在 Memo 中，用规则把逻辑表达式改写为等价表达式或物理实现，按组和代价引导搜索。规则不需要预先排好固定顺序，物化视图、外连接、并行算法等都可以作为规则接入。[The Cascades Framework for Query Optimization](https://15721.courses.cs.cmu.edu/spring2016/papers/graefe-ieee1995.pdf)

超图搜索进一步处理复杂谓词和非内连接。DPhyp 把查询图推广为超图，用连通子图枚举把涉及三个以上关系的谓词纳入搜索，并把左/全外连接、反连接等改写为超边，让主算法不必分别为它们改写。论文报告在包含 8 与 16 个关系的环查询上，DPhyp 相对 DPsize、DPsub 有明显优势；在复杂谓词和非内连接场景下，它也比既有算法快若干数量级。[Dynamic Programming Strikes Back](https://15721.courses.cs.cmu.edu/spring2020/papers/20-optimizer2/p539-moerkotte.pdf)

SQLite 的查询规划器提供了另一种工程折中：它用 N3 算法做连接顺序搜索，配合种入测试和基于成本的精化，兼顾小查询的规划开销与计划稳定性。[The Next-Generation Query Planner](https://www.sqlite.org/queryplanner-ng.html)

### 连接顺序为什么会被估计带偏

搜索算法只能比较“代价模型认为”的计划。如果两个表连接后的实际行数远高于或低于估计，代价模型会把错误的一侧判成更便宜。TPC-H 生成的数据较均匀，外键连接的选择率容易估准；JOB 使用的 IMDB 数据有真实偏斜与跨列相关，Leis 等人发现基数估计误差是坏计划的主因。[How Good Are Query Optimizers, Really?](https://www.vldb.org/pvldb/vol9/p204-leis.pdf)

可以把连接排序拆成三个可分别验证的问题：

1. **搜索空间够不够。** 只枚举左深树，可能错过好的 bushy 计划；只考虑二元连接谓词，会漏掉复杂谓词带来的约束；忽略反连接和外连接，会让搜索与现实查询脱节。
2. **代价模型是否反映硬件。** 顺序 I/O、随机 I/O、内存与磁盘、哈希表大小、并行度都会改变代价；同一个计划在不同配置上可能不是最优。
3. **估计是否可靠。** 直方图、MCV、多列统计、外键统计和采样都在补这一层；补得准，连接顺序搜索才有意义。

TPC-H 的 Q3、Q5、Q9 适合用来观察第一层和第二层；真实业务里的多列相关和偏斜则更考验第三层。
