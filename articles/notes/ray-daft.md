## Ray、Daft 与现有引擎的分工

### Ray 是什么，为什么需要它

**Ray 是运行分布式 Python 任务和有状态 worker 的开源框架。** 它源于 UC Berkeley 的研究，2018 年 OSDI 论文讨论的是强化学习一类工作负载，仿真、采样、训练和服务之间有动态依赖，工作单元也有不同的时长和资源需求。现在同一模型常用于大规模文档、图片、视频、LLM 等处理。把这些步骤放在一个资源规格相同的进程池里，CPU 解码时 GPU 会等待，模型也可能被反复加载。Ray 分别调度各阶段的任务和常驻模型，在集群中让 CPU、GPU 以及 I/O 阶段并行推进。一个阶段的输出数量和内存开销随数据不同而变化，例如解码后的视频远大于压缩输入。Ray Data 的设计让任务和可运行的算子并发随数据流与可用资源调整，减少按固定分区或固定资源配比运行时的闲置。[Ray OSDI 论文](https://www.usenix.org/conference/osdi18/presentation/moritz) · [Ray Data 异构执行论文](https://arxiv.org/abs/2501.12407v6) · [Ray Data 批推理](https://docs.ray.io/en/latest/data/batch_inference.html)

| 机制 | 怎样做 | 解决的实际问题 |
| --- | --- | --- |
| **Task 与 Actor** | `@ray.remote` 可将函数提交为异步任务，也可将类实例化为有状态 Actor。Actor 的方法在承载其状态的 worker 上执行 | 解码与解析可按批次交给普通任务。模型可在 Actor 启动时加载到设备内，并为后续批次复用，减少加载权重和初始化的次数。[Ray Core 原语](https://docs.ray.io/en/latest/ray-core/key-concepts.html) |
| **ObjectRef 和对象存储** | 上游返回对象引用，作为下游的依赖。较大的中间对象可放节点共享内存，需要跨节点时从持有者所在节点拉取，符合条件的本地读取可以零拷贝 | 大数据块可在 worker 间流动，驱动进程主要传递引用及记录依赖。跨节点传输、序列化和格式转换仍消耗网络与内存。[任务生命周期](https://docs.ray.io/en/latest/core/internals/task-lifecycle.html) · [Ray Data 内部机制](https://docs.ray.io/en/latest/data/internals.html) |
| **分布式调度与资源组** | Head 节点运行 GCS 等控制进程，各节点的 raylet 参与任务调度与数据管理。任务可要求逻辑 CPU、GPU、内存或自定义资源，普通任务可受数据局部性影响。Placement group 一起预留多组资源，可偏向同节点或分散 | 可把 CPU 预处理放到 CPU 池、GPU 推理放到 GPU 池。多个训练或模型并行 worker 可以一起等资源，避免部分启动后长期空等。逻辑资源声明主要用于准入，模型显存仍要按实际峰值核算。[集群构成](https://docs.ray.io/en/latest/cluster/key-concepts.html) · [资源](https://docs.ray.io/en/latest/core/scheduling/resources.html) · [Placement groups](https://docs.ray.io/en/latest/ray-core/scheduling/placement-group.html) |
| **故障和恢复** | Ray 可按策略重试任务或重启 Actor。当对象由任务生成且依赖、所有者等恢复条件满足时，可重放相关任务重建对象。Actor 重启会重跑构造函数，恢复训练或应用状态需可用的 checkpoint | 机器故障后可恢复计算，但已经发生的写表和外部调用需要由目标提交、幂等键或检查点协调。一次调度成功和一次业务结果发布是两件事。[对象容错](https://docs.ray.io/en/latest/core/fault-tolerance/objects.html) · [Actor 容错](https://docs.ray.io/en/latest/ray-core/fault_tolerance/actors.html) |

### Ray Data 怎样串起湖表、文件和 GPU

Ray Data 把数据划成 Arrow 或 pandas **block**，按块调度读取和变换。`Dataset` 先描述惰性计划，由消费或写出触发执行。CPU 读到并处理一块，GPU 阶段便可开始处理，不必等整个输入处理完。`map_batches` 用函数时可分配任务池，用可调用类时可分配 Actor 池，让模型在多批数据间常驻。积压超过调度阈值会对上游施加反压，对象存储压力过大时 Ray 可把对象溢写到磁盘。溢写帮作业继续运行，也会增加 I/O，排序或跨节点重分区还会受 shuffle 影响。[Ray Data 执行及内存模型](https://docs.ray.io/en/latest/data/internals.html) · [批次与 Actor 池](https://docs.ray.io/en/latest/data/api/doc/ray.data.Dataset.map_batches.html)

以给知识库中的 PDF 和视频片段生成向量为例，可以沿下列路径执行。这个例子说明组件分工。

1. **确定输入版本。** Iceberg Catalog 根据表名找到语料表及快照。`ray.data.read_iceberg` 使用 PyIceberg 按快照、过滤条件和列投影规划数据文件，再由读任务并发加载。已有的 Parquet、Lance 或原始对象也可由相应入口读取。[Iceberg 读取](https://docs.ray.io/en/latest/data/loading-data.html) · [Lance 读取](https://docs.ray.io/en/latest/data/api/doc/ray.data.read_lance.html)
2. **分别调度 CPU 和 GPU。** CPU 任务读取对象、解析 PDF 或解码视频并形成批次。GPU Actor 在初始化时装载模型，连续消费批次并输出 embedding、标签和输入 ID。数据块可以边产出边消费，CPU 与 GPU 阶段可以根据各自进度配不同数量的 worker。[批推理](https://docs.ray.io/en/latest/data/batch_inference.html) · [视频批处理示例](https://docs.ray.io/en/latest/ray-overview/examples.html)
3. **发布可追溯的结果。** 输出可用 `write_parquet` 或 `write_lance` 写到对应存储。Iceberg 表可用 Ray Data 2.61 中标为 Alpha 的 `write_iceberg` 按 Catalog 支持范围提交，也可交由已有的 Spark 作业发布。记录输入快照、文档 ID、片段号和模型版本，可以在重跑时定位和去重。结果一旦发布，再由 Trino、DuckDB 或在线检索服务消费。[Ray Data 写入 API](https://docs.ray.io/en/latest/data/api/saving_data.html) · [Iceberg 写入 API](https://docs.ray.io/en/latest/data/api/doc/ray.data.Dataset.write_iceberg.html) · [Lance 写入 API](https://docs.ray.io/en/latest/data/api/doc/ray.data.Dataset.write_lance.html)

这条链路中，**Catalog 管输入表和版本，Iceberg 或 Lance 管文件的提交与快照，Ray 管模型计算和任务资源**。例如，换模型只需按同一个输入快照重跑计算。目标表是否原子发布，以及重试是否产生重复 chunk，取决于写入器和输出表的提交方案。[Iceberg 提交](https://iceberg.apache.org/docs/latest/reliability/) · [Ray Data Iceberg 写入](https://docs.ray.io/en/latest/data/api/doc/ray.data.Dataset.write_iceberg.html)

### Ray 上层库和部署生态

| 项目 | 放在哪一层 | 何时有价值 |
| --- | --- | --- |
| **Ray Core / Data** | Core 调度 Python 函数、Actor 与对象。Data 在其上提供读、变换、批推理和写出 | Core 适用于依赖动态变化的 Python 工作流。Data 适用于有界数据集的多阶段处理，能给 CPU、GPU 算子分别配资源。[Core](https://docs.ray.io/en/latest/ray-core/key-concepts.html) · [Data](https://docs.ray.io/en/latest/data/data.html) |
| **Ray Train / Tune / RLlib** | Train 启动训练进程、设置分布式框架环境并管理训练运行与 checkpoint，Ray 2.51 起默认走 Train V2。Tune 调度多组试验，支持提前结束表现差的配置。RLlib 处理强化学习的采样、环境交互和训练 | GPU 训练的模型算法和算子仍在 PyTorch 等框架内执行。Ray 帮团队组织 worker、试验和多轮采样，也可同时运行多组模型或超参数探索。[Train](https://docs.ray.io/en/latest/train/overview.html) · [Tune](https://docs.ray.io/en/latest/tune/index.html) · [RLlib](https://docs.ray.io/en/latest/rllib/index.html) |
| **Ray Serve / Serve LLM** | Serve 负责部署、副本、请求路由、动态合批及扩缩，Serve LLM 可接 vLLM 等推理实现。vLLM 管模型内部的推理执行、KV 缓存和 token 调度 | 适用于在线请求的模型组合、异构副本或复杂路由。在线成批可提高吞吐，也要把排队时间计入首 token 延迟和尾延迟。[动态合批](https://docs.ray.io/en/latest/serve/advanced-guides/dyn-req-batch.html) · [Ray Serve LLM 与 vLLM](https://www.anyscale.com/blog/high-performance-distributed-inference-ray-serve-llm-vllm-google-kubernetes-gke) |
| **KubeRay / Anyscale** | KubeRay 是 Kubernetes Operator，`RayCluster` 管集群、`RayJob` 管批作业、`RayService` 管长驻服务。Anyscale 提供托管集群、作业和服务 | Kubernetes 负责 Pod 和节点，Ray 负责 Pod 内外的应用级任务、对象与 Actor。托管入口把集群创建、扩缩和运维交给平台。[KubeRay](https://docs.ray.io/en/latest/kuberay/index.html) · [Anyscale 架构](https://docs.anyscale.com/get-started/architecture) |


### Databricks 和火山怎样接入 Ray

| 产品 | 公开接入方式 | 为什么这样接 |
| --- | --- | --- |
| **Databricks** | 经典计算可用 Ray on Spark，在支持的配置下通过 `ray.data.from_spark()` 从 Spark DataFrame 向 Ray 交数据。Ray 结果可经 Unity Catalog Volume 暂存，再由 Spark 写入目录表。AI Runtime 另提供 Ray 作业入口，可从 Unity Catalog Volume 或 SQL warehouse 取数。该入口当前按固定节点数和单一加速器类型执行 | Spark 处理关系型 ETL、过滤和治理接入，Ray 处理 Python 模型与异构任务。同一份平台数据也能服务 Lakebase 应用，Lakehouse//RT 的独立分析计算另有事务快照读取机制。[Spark 与 Ray 互操作](https://docs.databricks.com/aws/en/machine-learning/ray/connect-spark-ray) · [AI Runtime](https://docs.databricks.com/aws/en/machine-learning/ai-runtime/develop-workloads/ray) · [Lakehouse//RT](https://docs.databricks.com/aws/en/oltp/projects/query-lakehouse-rt) |
| **字节／火山引擎** | MLP 自定义任务提供 Ray On MLP，EMR on VKE 通过 KubeRay 部署 Ray。湖仓一体分析服务 LAS 的 Daft 也以 Ray 调度分布式 Swordfish。字节 Seed 发起了强化学习训练项目 verl | MLP、VKE 和 LAS 分别提供训练作业入口、集群入口和多模态执行引擎。AIDAP Lakebase 的公开数据路径是 PostgreSQL 业务表与分析表之间的托管同步。[Ray On MLP](https://docs.volcengine.com/docs/ml-platform/ray-distributed-task-submission?lang=zh) · [Ray on VKE](https://docs.volcengine.com/docs/e-map-reduce/rayon-vke-product-introduction?lang=zh) · [LAS Daft 原理](https://docs.volcengine.com/docs/lake-ai-service/technical-principle?lang=en) · [verl](https://github.com/verl-project/verl) |

### Daft 是什么，能否用 DuckDB 替换

#### Daft 的来历与执行机制

**Daft 是 Eventual 开源的 DataFrame 与 SQL 执行引擎。** Eventual 在 2022 年成立，两位创始人 Sammy Sidhu、Jay Chia 都曾在 Lyft 做过自动驾驶系统或机器学习数据平台。视频和图像通常以文件保存，业务条件和标签以表保存，计算还要调用解码器、模型或外部 API。Daft 用一个惰性计划表示这些操作，让表格筛选、数据搬运与多模态计算一起优化。处理数百万文件时，单次失败率即使只有千分之一，也会有大量样本需要重试，模型工作和输出提交的恢复因此成为设计目标。[Eventual 背景](https://www.ycombinator.com/companies/eventual) · [Eventual 创始人回顾](https://www.eventual.ai/blog/eventual-raises-30m-to-build-the-future-of-data)

Daft 2023 年公开介绍时已经有 **Rust 计算内核、Ray 分布式执行和图像类型**。早期 Python 安装包叫 `getdaft`，2025 年 8 月改为 `daft`。随后 0.6.0 的 Flotilla 改变了分布式任务的执行粒度。多模态数据是改造的原因之一。例如先把一个分区里的视频全部解码，输入路径这一列就会在中间阶段展开为大量帧。局部流水线可以先向下一阶段交付一部分帧，降低同时持有的解码数据量。[Daft 2023 年发布](https://www.eventual.ai/blog/introducing-daft) · [PyPI 包名变更](https://pypi.org/project/getdaft/0.5.0/) · [Flotilla 设计说明](https://www.eventual.ai/blog/introducing-flotilla-simplifying-multimodal-data-processing-at-scale)

| 执行阶段 | Daft 做什么 | 省下的工作及约束 |
| --- | --- | --- |
| **构建与优化计划** | DataFrame 或 SQL 先产生逻辑计划，`collect()`、`show()` 或写出触发执行。优化器向下推可安全执行的过滤与投影，把下载、解码和推理放在可单独调度的节点 | 若日期、车型和历史标签已有元数据，先筛选后取媒体可直接减少 I/O 和推理。若过滤条件依赖本次模型生成的标签，要先计算相应标签。[Daft 计划与优化](https://docs.daft.ai/en/stable/architecture/) |
| **跨节点执行** | Flotilla 根据数据所在位置和负载分派分区任务，Ray Worker 上的 Actor 托管 Swordfish。分组和联接需要让相关记录汇合时，由分布式执行器安排数据交换 | 文件或分区之间的独立工作可并行，同键数据汇合仍有网络和缓冲成本。Ray 对象存储可用于内存间交换。Arrow Flight Shuffle 支持 worker 点对点传输和本地盘溢写，可缓解大规模交换时对象存储和 Head 的压力。具体路径随版本和配置变化。[Daft Flotilla 的交换方式](https://www.eventual.ai/blog/introducing-flotilla-simplifying-multimodal-data-processing-at-scale) · [火山 LAS Daft 实现](https://docs.volcengine.com/docs/lake-ai-service/technical-principle?lang=en) |
| **异构 UDF** | 类 UDF 可声明 `cpus`、`gpus` 及并发限制，批方法声明 `batch_size`。在工作实例初始化时加载模型，后续输入复用已加载权重 | 下载和解码使用 CPU，模型池按 GPU 工作量配置。扩大模型批次可能提高吞吐，也增加显存占用和凑齐一批的等待时间。缩短流水线等待和减少推理样本可以分别度量。[Daft UDF 接口](https://docs.daft.ai/en/stable/api/udf/) |

分区、流水线小批次与模型合批的大小可以不同。分区决定一份工作如何分给 worker，通常受输入文件组织方式影响。算子在分区内可按较小的 morsel 流转，模型再用合适的批大小处理。单个媒体文件过大时，应量解码时间、展开后的帧大小和队列峰值。旧 Ray Runner 的阶段边界通常需要先把中间结果交给对象存储。Flotilla 让同一 worker 上的算子流水线持续处理数据，阶段能够重叠时，较慢的下游可以限制上游积压。跨节点交换仍由计划触发。[Daft 分区与批大小](https://docs.daft.ai/en/stable/optimization/partitioning/) · [Swordfish 执行机制](https://www.eventual.ai/blog/exploring-daft-swordfish-execution-mechanism) · [Flotilla 设计](https://github.com/Eventual-Inc/Daft/discussions/4724)

在多机运行时，Daft 复用 Ray 的节点、资源调度、Actor 生命周期和 Python 作业环境。Flotilla 专注于在这些资源上推进数据计划。用 Ray Data 也能构建批推理流水线，适合已有 `Dataset.map_batches()`、PyTorch 或其他 Ray 库的团队。Daft 的入口更贴近表上的联接、过滤和 SQL，并能从同一个计划里决定媒体算子的执行位置。如果一台机器已经能满足处理窗口，可用 Native Runner 省去集群准备和跨节点通信，同时保留 Daft 的算子和模型接口。两种 Runner 的恢复等能力按各自文档核对。[Daft 分布式架构](https://docs.daft.ai/en/stable/architecture/) · [Ray Data 批推理](https://docs.ray.io/en/latest/data/batch_inference.html)

#### 用 DuckDB 替换哪些阶段

**能替换的是作业里一部分或全部计算逻辑，具体要看作业依赖什么。** Daft 和 DuckDB 都能处理列式数据和关系型查询，因此纯 SQL 是重叠最大的部分。多模态链路的主要成本常在文件解码、模型推理及它们的跨节点调度，移植这类作业还需要相应的运行和恢复机制。[Daft 算子及执行](https://docs.daft.ai/en/stable/architecture/) · [DuckDB 工作负载调优](https://duckdb.org/docs/guides/performance/how-to-tune-workloads)

| 要替换的范围 | 能否用 DuckDB | 需要保留的语义和运行能力 |
| --- | --- | --- |
| **单机可承载的表格处理**。读 Parquet 或受支持的湖表，过滤、联接、分组和输出结果 | **可以重写成 DuckDB SQL 或 Python Relation。** 数据量可以超过内存，DuckDB 可按算子溢写临时盘 | 验证单机 CPU、内存、临时盘和对象存储读速能达到目标，复杂联接与聚合仍要测峰值。按输入快照、删除文件、类型和输出提交语义核对结果。[DuckDB 外存执行](https://duckdb.org/docs/guides/performance/how-to-tune-workloads) · [Iceberg 读写](https://duckdb.org/docs/2.0/core_extensions/iceberg/overview) |
| **多节点上的结构化批任务** | **可用 Ray 调度各分片上的 DuckDB。** 对局部过滤和可分解聚合，可以把一个只读分片交给一个任务，再归并局部结果 | 分片策略、结果汇总、任务重试和输出幂等由应用或上层框架承担。跨分片 Join、全局去重和排序需要规划数据交换。Ray 上自行组装 SQL 任务的成本会随跨分区操作增多而上升。[Ray 任务生命周期](https://docs.ray.io/en/latest/core/internals/task-lifecycle.html) · [Daft 分布式执行](https://docs.daft.ai/en/stable/architecture/) |
| **文档／视频解码、带模型的 GPU 批推理** | **DuckDB 适合承担筛选与结果汇总。** 小规模任务可用 Python 或 Arrow UDF 调模型。大规模的完整迁移还要保留 Daft on Ray、Ray Data 或等价的模型运行层 | CPU/GPU 分池、模型常驻、合批、反压、失败恢复和重复输出是独立的工程问题。SQL 改写可以减掉参与推理的数据量，推理效率还取决于模型和资源调度。[DuckDB Python UDF](https://www.duckdb.org/2023/07/07/python-udf) · [Ray 批推理](https://docs.ray.io/en/latest/data/batch_inference.html) |


**Ray worker 各起 DuckDB 时，需要把局部结果按 SQL 语义归并。** 例如按 `doc_type` 计算 `AVG(pages)`，先把同一个输入快照拆成不重叠的文件清单，每个 DuckDB 任务产出 `SUM(pages) AS sum_pages` 和 `COUNT(pages) AS n`，最后按 `doc_type` 归并 `SUM(sum_pages) / NULLIF(SUM(n), 0)`。一个分片有 1 条值为 0，另一个有 99 条值为 100，全局平均值是 99，直接平均两个局部结果会得到 50。`COUNT(pages)` 会跳过空值。精确去重需要让同一个键汇合，Join 通常要求两侧按同一键对齐或广播合适的小表。对浮点聚合还要考虑归并顺序变化带来的误差。[DuckDB 聚合语义](https://duckdb.org/docs/current/sql/functions/aggregates) · [Daft 跨分区执行](https://docs.daft.ai/en/stable/architecture/)

单机 DuckDB 自身可以多线程扫描。只有并行获得更多 I/O、CPU 或 GPU，且收益能覆盖任务调度和归并时，多机会更快。对 DuckDB 原生库文件，嵌入式读写模式由单一进程打开，多个独立 worker 可以各写一个结果文件，再由协调端统一发布。需要多个进程共用一个写入口时，可通过 Quack 连接到持有该文件的服务器进程，或采用支持相应并发提交语义的湖表。[DuckDB 并发模型](https://duckdb.org/docs/2.0/connect/concurrency) · [Quack 协议](https://duckdb.org/docs/2.0/quack/overview)

#### 怎样验证替换是否划算

| 验证项 | 做法和判断依据 |
| --- | --- |
| **数据和 SQL 结果** | 固定源快照、schema、过滤条件与产物粒度，比较主键集合、行数、空值、重复键、时区和数值精度。湖表还要检查读者是否应用同样的删除文件，避免以直接扫底层 Parquet 代替读表的可见结果。[Daft Iceberg 连接器](https://docs.daft.ai/en/stable/connectors/iceberg/) · [DuckDB Iceberg](https://duckdb.org/docs/2.0/core_extensions/iceberg/overview) |
| **失败恢复和提交** | 模拟 worker 写完文件、Catalog 尚未提交时失败，再模拟刚提交、作业尚未确认时失败。核对重试后已提交版本、行数和键。上游 Daft 的 checkpoint 可按源键跳过已完成输入，并在 Iceberg、Delta Lake 的受支持路径上用幂等键标识提交。当前文档限定 Flotilla、逐行转换流水线和每次逻辑提交单写者。模型 API 调用仍可能重发，支持范围须按安装版本核对。[Daft checkpoint 机制及恢复边界](https://docs.daft.ai/en/stable/use-case/checkpointing/) · [Iceberg 写入](https://docs.daft.ai/en/stable/connectors/iceberg/) |
| **吞吐和费用** | 同一输入与输出下，先用同一组 CPU、GPU、存储做实现对照，再按相同预算比较最合适的规格。把冷启动、热跑、解码、推理、写入提交分别计时，并比较成功样本每秒、P95 作业时长、GPU 活跃度、临时盘和网络峰值、每千成功样本成本。两端模型版本、精度、抽帧规则和批参数要固定或记录。单机 SQL 的优化收益可对照纯 Daft 和 DuckDB 加 Daft，额外测量中间数据的写入和回读量。[DuckDB 性能调优](https://duckdb.org/docs/guides/performance/how-to-tune-workloads) · [Ray 工作负载监控](https://docs.ray.io/en/latest/data/monitoring-your-workload.html) |

对增量打标，通常需要把输入版本、模型版本和输出分区一同纳入逻辑作业身份。同一次试跑及重试使用同一个提交键，升级模型或换输入版本时使用与新产物对应的键及 checkpoint 范围，便于复算和审计。[Daft 幂等写入与恢复](https://docs.daft.ai/en/stable/use-case/checkpointing/)


### 和 Flink、Spark、DuckDB 及 Kubernetes 如何分工

| 最主要的工作 | 常用入口 | 什么情况下接 Ray |
| --- | --- | --- |
| 消费持续产生的事件，按事件时间做窗口、状态计算和 CDC 入湖 | **Flink**，配合 watermark、checkpoint 和可提交的 sink | 先由 Flink 持续生成有确定边界的批次或湖表快照，再提交较重的 GPU 推理。Ray Data 的流式执行用于把批数据分块推进，业务的窗口、迟到事件和消费位点仍由流计算层负责。[Flink 事件时间](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/) · [Ray Data 执行模型](https://docs.ray.io/en/latest/data/internals.html) |
| 大规模关系型 ETL、联接、历史回填和发布湖表 | **Spark**，也可用 Python UDF 跑模型，延续同一条 SQL/治理链路 | 当 CPU 预处理与 GPU 推理要独立伸缩，且模型需要在 worker 常驻时，适合测量拆出 Ray 阶段的收益。Spark 可先缩小输入或完成 Join，模型计算后再由 Spark 提交结果。[Databricks 的 Spark/Ray 分工](https://docs.databricks.com/aws/en/machine-learning/ray/spark-ray-overview) |
| 查询列式文件、计算报表、筛选训练样本 | **DuckDB** 做嵌入式分析，或用 **Trino** 承担分布式 SQL | 查询或规整数据后，可把文本、图像等交给 Ray 并行加工，产物再交回 SQL 或搜索。一次单机 SQL 即可完成的任务通常省去了集群调度和数据交换成本。[DuckDB](https://duckdb.org/why_duckdb) · [Trino](https://trino.io/docs/current/overview/concepts.html) |
| 运行一个已封装好的批处理容器，或把服务部署在集群 | **Kubernetes Job / Deployment**，固定分片也可以由已有作业调度器处理 | 应用内部存在动态任务图、跨节点数据依赖、常驻 Actor 或多阶段资源池时，Ray 的调度才明显减少自写控制逻辑。KubeRay 处理它在 Kubernetes 上的生命周期。[Ray Core](https://docs.ray.io/en/latest/ray-core/key-concepts.html) · [KubeRay](https://docs.ray.io/en/latest/kuberay/index.html) |

### 效果怎么样，怎样看公开数字

| 公开测试 | 测到什么 | 结果说明什么 |
| --- | --- | --- |
| **Ray 项目文档的 1 万份 PDF embedding**，Digital Corpora、`all-MiniLM-L6-v2`，一台 head 和八台 `g6.xlarge` worker。预热后测四轮，Ray Data 2.50 对 Daft 0.6.2 | 平均耗时 **29.4 ± 0.8 秒** 对 **51.3 ± 1.3 秒**。以均值算约 1.74 倍吞吐 | 两者都能在 Ray 上运行，结果反映这个文档流水线、输入和资源配置下数据处理库的差异。[Ray Data 基准数据及代码](https://docs.ray.io/en/latest/data/benchmark.html) |
| **同一基准做图像分类的 CPU 规格分组**，800k ImageNet 图像、ResNet18 | 在 `g6.xlarge` 组，Ray Data **456.2 秒**，Daft **315.0 秒**。在 `g6.8xlarge` 组，Ray Data **111.2 秒**，Daft **195.3 秒** | 同一任务改变 CPU 资源就能改变排序。先查读取、解码、GPU 等待及写出阶段的时间，单个 GPU 数量不足以解释实测吞吐。[图像分类资源分组](https://docs.ray.io/en/latest/data/benchmark.html) |
| **Anyscale 的历史 Spark 对照**，10 GB S3 Parquet 图像、ResNet50、单台 AWS `g4dn.12xlarge`，48 CPU、4 GPU，Spark 3.3.1 | 文章报告此配置下 Ray Data 图像吞吐约为 Spark 的 **2 倍** | 属于厂商在当时软件栈及各自运行环境下的测试，适合复现工作负载和比较资源利用率。[实验条件及代码入口](https://www.anyscale.com/blog/offline-batch-inference-comparing-ray-apache-spark-and-sagemaker) |
| **Anyscale 与 Google GKE 的在线推理比较**，8 张 H100、8 个 Qwen3-0.6B 副本、Ray 2.56 nightly 与 vLLM 0.22.0 | 在并发 256 的 prefill-heavy 测试，平均首 token 延迟 **355 ms** 对 vllm-router 的 **389 ms**，测试中的请求吞吐接近 | 把 token 数据流从 Python 路由环节移到可直接连副本的路径，能降低编排开销。这里量的是在线请求，和处理一整批文件的吞吐口径不同。[在线测试和复现配置](https://www.anyscale.com/blog/high-performance-distributed-inference-ray-serve-llm-vllm-google-kubernetes-gke) |

Daft 开发商 Eventual 也公布了自己的对照。在八台 `g6.xlarge` 上，每台配置 4 vCPU 和 1 张 L4，Daft 0.6.2 在其四类多模态作业上快于 Ray Data 2.49.2。两方结果都提示要把 CPU/GPU 配比、软件版本、列裁剪、批大小和写出条件纳入比对。[Eventual 的基准和配置](https://www.eventual.ai/blog/benchmarks-for-multimodal-ai-workloads) · [Anyscale 的复测分析](https://www.anyscale.com/blog/ray-data-daft-benchmarking-multimodal-ai-workloads)

吞吐的上界由读入、CPU 预处理、GPU 推理和写出中最慢的一段决定。假设 CPU 只能产出每秒 400 个模型输入，而 GPU 理论上可处理每秒 800 个，继续加卡也难以突破每秒 400 个。此时应先看对象存储读速、CPU 算子和批次队列。相反，GPU 已经持续忙、模型已是瓶颈时，Ray 主要提供分布式调度和恢复能力。大量小任务、跨节点传输、对象溢写、过小或过大的 batch、模型加载和输出小文件都可能消耗掉并行收益。[Ray Data 性能](https://docs.ray.io/en/latest/data/internals.html) · [工作负载监控](https://docs.ray.io/en/latest/data/monitoring-your-workload.html)

验证效果时固定输入快照、模型、精度和输出语义，保持对照配置与预算可比。离线作业记录端到端耗时、成功样本或 token 每秒、GPU 活跃度、每千成功样本成本、失败重试和重复或遗漏的输出。在线服务看不同并发下的吞吐、首 token 延迟、每 token 时间和 P95/P99，另外记下冷启动。这样才能确定增加 Ray 集群的收益究竟来自模型常驻、更多可用硬件、阶段重叠，还是测量时跳过了写入和故障成本。
