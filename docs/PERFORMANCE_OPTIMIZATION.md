# 遥操数据处理性能优化交接

本文档面向继续开发本平台的另一台主机和 AI 代理。目标不是通过关闭质量门禁来“变快”，而是在保留来源 SHA、全量数值检查、最终验收证据和可重试性的前提下，降低重复 I/O、重复图片解码和后台状态写入成本。

## 1. 当前版本与工作边界

- 产品线：`teleoperation`
- 独立端口：`4174`
- 当前版本：`3.7.0-teleop.3`
- Git 分支：`teleop-platform`
- 生产目录：`D:\具身数据处理平台`
- 源平台：`D:\数据管理`，不得修改或用于验证本分支改动
- 运行时数据：`work/`，不得提交 GitHub
- 内置运行时：`runtime/`，不得提交 GitHub

接手时先执行：

```powershell
git clone https://github.com/DDDB479/embodied-data-intelligence-processing-platform.git
cd embodied-data-intelligence-processing-platform
git checkout teleop-platform
git pull
```

随后把一份受支持的 Node/Python 运行时放入 `runtime/`，或者明确配置 `LEROBOT_PYTHON`、`LEROBOT_OFFICIAL_PYTHON`。不要从源平台复制 `work/platform.sqlite` 作为测试数据库。

### 任务状态

| 任务 | 状态 | 下一步 |
| --- | --- | --- |
| 并行目录哈希 | 已完成 | 用真实 USB/NAS 数据补吞吐基准 |
| 质检分级采样 | 已完成 | 用真实 Episode 校准快速/标准阈值 |
| SHA 文件证据缓存 | 已完成 | 增加缓存大小、清理和统计 API |
| 进度写入合并 | 已完成 | 继续迁移为 jobs 行级表 |
| 预览参数优化 | 已完成 | 对比 480/640 的验证可读性 |
| Episode NVMe 源缓存 | 未开始 | 按任务 A 实现 |
| 转换编码并发 | 部分完成 | 内存副本和输出指纹已优化，编码并发待实验 |
| 任务资源池 | 未开始 | 按任务 C 实现 |
| `/api/state` 分模块分页 | 未开始 | 按任务 E 实现 |

## 2. 已观察到的真实瓶颈

基线来自源平台只读生产数据库，不是模拟数据：

- 72,385 帧 HDF5 质检在 1,800 秒总超时前完成 10,050 帧，约 `5.4 帧/秒`；按该速度完整任务约需 `3.7 小时`。
- 1,806 帧质检耗时约 344 秒，约 `5.3 帧/秒`。
- 1,777 帧四路预览耗时约 280 秒，约 `6.3 帧/秒`。
- 数据源位于 `E:` 可移动 exFAT USB 盘；平台与缓存位于 `D:` NVMe SSD。
- 36 个后台任务曾造成 `jobs` 文档 1,028 次 revision，说明逐帧进度会反复序列化整份任务数组。

主要成本顺序：

1. USB/NAS 小文件随机读取。
2. 每个 HDF5 帧解码 4 路 RGB 和 2 路 Depth。
3. 同一源文件在导入、质检、预览和转换阶段被重复读取。
4. 单后台 worker 缺少任务级 I/O 与 CPU 资源调度。
5. 高频进度更新仍以整份 JSON 文档写入 SQLite。

## 3. 本版本已经完成的优化

### 本机小规模对照基准

使用 120 个真实 HDF5 文件、每个文件 4 路 RGB 和 2 路 Depth 的临时样本，在 D 盘本地测试：

| 场景 | 耗时 | RGB 解码数 |
| --- | ---: | ---: |
| 全量首次质检 | 2.521 秒 | 480 |
| 快速首次质检 | 0.632 秒 | 80 |
| 快速缓存命中 | 0.010 秒 | 0（复用既有证据） |

该样本为本地短路径小文件，仅用于验证逻辑收益。USB/NAS 生产数据的绝对耗时会更高，仍应在真实 Episode 上记录前后基准。

### 3.1 HDF5 目录有界并行 SHA-256

文件：`tools/hdf5-sequence.cjs`、`tools/server-directory-scan-worker.cjs`

- 保留同步接口 `scanHdf5SequenceRoot()` 供兼容测试使用。
- 新增异步接口 `scanHdf5SequenceRootAsync()`。
- 默认使用 2 个并行哈希任务，适合 USB/NAS；可配置为 1-8。
- 排序仍使用自然文件名顺序，不改变 Episode 分组和指纹算法。
- worker 会向前端报告 SHA 计算进度。

禁止把 USB/NAS 并发盲目提高到 8 以上；在小文件随机 I/O 场景中会增加寻道和抖动。NVMe 本地目录可单独提高并发。

### 3.2 HDF5 质检分级采样

文件：`tools/production_check.py`、`serve.js`

质检模板现在同时影响分数阈值和图片证据工作量：

| 模板 | 数值、结构、时间戳 | 图片解码 |
| --- | --- | --- |
| 快速质检 | 每一帧 | 每 Episode 均匀 20 帧 |
| 标准质检 | 每一帧 | 每 Episode 约 10%，最少 20、最多 100 帧 |
| 全量质检 | 每一帧 | 每一帧 |
| 仅同步检测 | 每一帧 | 不解码图片 |

图片采样只用于运行期快速发现问题。批次验收和全量质检仍应保留完整图片证据能力。

质检报告增加：

- `imageSampling.mode`
- `imageSampling.selectedFiles`
- `imageSampling.totalFiles`
- `metrics.rgbSkippedImages`
- `metrics.depthSkippedImages`

### 3.3 文件级质检证据缓存

文件：`tools/production_check.py`、`tools/inspection-manifest-worker.cjs`

- 缓存文件：`work/qc-evidence-cache.sqlite`
- key：源 SHA-256、图片检查范围和影响结果的质检参数
- 命中条件：源文件大小和毫秒级 mtime 均未变化
- 缓存内容：单个 HDF5 帧的结构、数值、时间戳、图片统计和问题报告
- 命中后不再重复解码图片，但仍检查 Episode 的时间顺序、间隔和数据聚合
- 源文件元数据变化时自动 miss，并重新读取、计算 SHA 和生成证据

后续若要支持“同 size、同 mtime 但内容恶意变化”的严格检测，可以在全量质检或最终验收增加 `--verify-content` 强制重算全部 SHA；默认标准质检不应每个重跑都做该全量读取。

### 3.4 后台任务进度写入合并

文件：`tools/task-queue.cjs`

- 默认每 750ms 最多持久化一次进度。
- 可通过 `TASK_PROGRESS_FLUSH_MS` 调整。
- 任务成功、失败和最终结果仍会立即写入。
- 运行中每帧的 `update()` 不再逐条重写整个 `jobs` 文档。

### 3.5 四路预览编码参数

文件：`tools/hdf5_preview.py`、`serve.js`

- 默认宽度从 640 降到 480。
- 缩放算法从 LANCZOS 改为 BICUBIC。
- x264 preset 从 veryfast 改为 superfast。
- 每个编码器从 1 线程调整为 2 线程。
- CRF 从 28 调整为 30。

这些参数面向验证预览，不作为训练视频交付。原始 HDF5、原始图像和 LeRobot 交付分辨率不受影响。

## 4. 下一阶段必须完成的任务

### 任务 A：Episode 级 NVMe 源缓存

优先级：最高

目标：同一 Episode 从 USB/NAS 只顺序读取一次，后续质检、预览和转换都从本地 NVMe 读取。

建议设计：

1. 新目录：`work/source-cache/<bundleId>/<assetId>/`。
2. 使用 `work/source-cache/<bundleId>/<assetId>.partial-*` 写入，完成后原子 rename。
3. 复制文件时同步计算 SHA，并与导入清单逐文件比较。
4. 不重写原业务资产，只生成 `cache-manifest.json`，QC、预览和转换在使用前显式绑定缓存清单。
5. 使用可配置上限 `SOURCE_CACHE_MAX_GB`，默认建议 30 GB。
6. 使用 LRU 淘汰；正在运行任务持有的 Episode 加租约，禁止删除。
7. USB/NAS 默认 2 个文件预取 worker；NVMe 可提高。
8. 删除正在处理的源缓存必须被任务级引用计数阻止。

最低验收标准：

- 缓存复制完成后逐文件 SHA 与导入清单完全一致。
- 复制中断不会留下看似可用的缓存目录。
- QC、预览和转换三次重复处理不再读取 E/NAS 源文件。
- 同一 1,777 帧 Episode 的重复完整处理总耗时至少降低 2 倍。

### 任务 B：转换阶段避免整文件内存副本

优先级：高

文件：`tools/hdf5_sequence_convert.py`

`3.7.0-teleop.3` 已移除每帧 `read_bytes()` 和 `BytesIO` 完整内存副本，改为流式 SHA 后直接打开源文件；交付目录清单、官方 LeRobot 指纹和独立验包指纹也已改为最多 4 路并行哈希。

仍需完成：

建议：

1. 优先使用任务 A 的已校验缓存和缓存清单。
2. 缓存清单若记录 size、mtime、SHA，并且转换时 stat 未变化，可直接 `h5py.File(file_path)`。
3. 最终交付清单保留该 SHA，并在打包前执行一次独立验包。
4. 为 `dataset.save_episode()` 增加受控并行编码实验，先用 2 个 writer thread、批量 8-16 帧测内存和吞吐，再决定默认值。

最低验收标准：

- 1 GiB 源数据转换的 Python 峰值内存不得随单文件大小线性复制一份。
- 输出 `hdf5-source-index.json` 的逐文件 SHA 不变。
- 官方 LeRobot 0.4.4 加载、DataLoader smoke 和独立验包全部通过。

### 任务 C：任务资源池

优先级：高

文件：`tools/task-queue.cjs`、`serve.js`

当前后台执行严格单 worker。建议增加有资源权重的队列，而不是简单设置全局并发数：

- `io`：目录扫描、缓存预取，最多 2 个。
- `quality`：生产质检，最多 2 个；同一源盘任务默认串行。
- `encode`：预览、LeRobot 转换，最多 1 个。
- `verify`：下载前、备份和交付验包，最多 1 个。
- 导入、缓存、质检优先级高于预览。
- `encode` 与 `verify` 同时运行时需要总资源权重限制，避免 16 GB 内存机器交换。

最低验收标准：

- 一个预览任务不会阻塞已经排队的缓存或轻量目录检查。
- 两个质检任务只有在源路径和缓存租约不冲突时才并发。
- 任务队列重启后仍可恢复 queued/paused 状态并明确标记 interrupted。

### 任务 D：任务和审计行级存储

优先级：中高

文件：`tools/platform-store.cjs`、`tools/task-queue.cjs`

当前 `jobs`、`state` 等仍是 SQLite 单行 JSON 文档。建议迁移：

- `jobs(id, kind, status, completed, total, message, user_id, payload_json, result_json, timestamps...)`
- `job_events(job_id, at, completed, total, message)`
- `audit_events(id, at, user_id, action, target, detail)`
- `upload_sessions` 独立行表

迁移时保留 JSON 文档作为短期回滚快照，完成验证后再删除旧读取路径。

最低验收标准：

- 500 次进度上报最多产生约 1 次/秒的 jobs 写入。
- 10,000 个历史任务下，任务列表 API 仍使用索引、分页和摘要查询。
- 账号、任务、上传会话和业务状态备份恢复测试全部通过。

### 任务 E：拆分 `/api/state` 大响应

优先级：中

当前前端一次同步资产、任务、质检批次、审计、标注、交付、成员等多类数据。资产虽支持 `assetLimit`，其他历史集合仍未分页。

建议：

- 首屏只取摘要 KPI。
- 资产使用 `/api/assets/page`。
- 质检批次、审计、标注、导出分别按页或按当前筛选条件取。
- 明确保留 `/api/state` 兼容层，但限制单类数组上限。

## 5. 测试与基准命令

定向测试：

```powershell
.\runtime\node.exe --test tests\hdf5-sequence.test.js tests\production-storage.test.js tests\teleop-platform-regressions.test.js
.\runtime\python\Scripts\python.exe -m unittest discover -s tests -p "test_production_check.py" -v
```

真实 Episode 只读基准（不会修改平台业务状态）：

```powershell
.\runtime\python\Scripts\python.exe tools\benchmark_hdf5_qc.py `
  --manifest .\work\uploads\<episode-manifest>.json `
  --mode standard `
  --repeat 2 `
  --cache .\work\qc-evidence-cache.sqlite
```

先分别跑 `--mode full`、`--mode fast`、`--mode standard`，再对同一缓存连续运行两次。报告会输出秒数、帧/秒、RGB/Depth 解码数和 cache hit/miss。

全量测试：

```powershell
.\runtime\node.exe --check serve.js
.\runtime\node.exe --check assets\extensions.js
.\runtime\node.exe --test tests\*.test.js
.\runtime\python\Scripts\python.exe -m unittest discover -s tests -p "test_*.py" -v
```

服务健康检查：

```powershell
Invoke-RestMethod http://127.0.0.1:4174/health
```

性能记录必须至少包含：

- 数据所在磁盘类型：NVMe、SATA SSD、USB 或 NAS。
- 文件数量、总字节数、Episode 数、帧数。
- 质检模板。
- cache hit/miss 数。
- 开始、完成时间与平均帧/秒。
- Python 峰值内存。
- `work/platform.sqlite` 的 `jobs` revision 增量。

## 6. 不可破坏的约束

- 不修改源平台 `D:\数据管理`。
- 不把 `work/`、`runtime/`、业务数据库、账号、源数据或交付 ZIP 提交 Git。
- 不以跳过 SHA、跳过全量数值检查或伪造验收结果换取速度。
- 快速质检可以使用图片采样，但批次验收必须提供明确的证据等级。
- 所有缓存必须可失效、可清理、可校验，不能成为新的唯一真源。
- 修改完成后至少执行两轮全量 Node/Python 测试。
