# 遥操处理线路迁移说明

## 来源与范围

- 来源平台：`D:\数据管理`
- 来源版本：`v3.7.0`
- 当前独立版本：`3.7.0-teleop.5`
- 来源提交：`52754cd`
- 当前目录：`D:\具身数据处理平台`
- 迁移方式：复制源码与运行时，源平台保持不变
- 独立端口：`4174`
- 独立服务标识：`embodied-teleoperation`
- 产品入口：仅暴露 `遥操`
- 共享服务端：保留 UMI/EGO 兼容代码，避免破坏通用数据模型和后续合并

迁移内容覆盖：

- HDF5 逐帧目录扫描和 Episode 聚合
- 逐文件 SHA-256 清单
- 遥操质检、问题证据和复检
- 四路 H.264 预览
- state/action 数值曲线和动作分段
- 标注、验收、LeRobot v3.0 / MCAP / Zarr 交付
- 本地账号、权限、审计、任务和备份

## 启动

```powershell
cd D:\具身数据处理平台
.\runtime\node.exe .\serve.js
```

或双击 `启动平台.bat`。本机访问：

```text
http://127.0.0.1:4174/
```

新平台使用自己的 `work/` 数据库和任务队列，不与来源平台共享生产数据。

## 数据迁移

本次没有复制 `D:\数据管理\work\`，来源账号、资产、问题、标注和任务不会自动进入新平台。

需要迁移历史业务数据时，应在来源平台停止写入后完成：

1. 备份来源 `work/platform.sqlite` 和原始文件。
2. 在新平台首次启动前设置相同的 `DATA_WORK_DIR` 进行只读演练，或使用平台备份恢复流程。
3. 核对资产数、批次、Episode、问题、标注、验收状态和文件 SHA。
4. 不要用新平台的空数据库覆盖来源数据库。

NAS/HDF5 源目录建议使用 UNC 路径，例如：

```text
\\NAS-IP\embodied-data\matching_cable
```

平台只保存清单和引用；NAS 原始文件仍需单独配置快照与备份。

## 当前独立边界

- 与来源平台使用不同端口、工作目录和登录账号。
- 不从来源 `work/` 读取业务数据。
- 不共享运行中的 SQLite 数据库。
- 运行时已复制到 `runtime/`，但 Python venv 仍引用本机 CPython 安装目录。
- 若迁移到另一台电脑，应重新创建 Python 和官方 LeRobot 0.4.4 环境。
- 新目录没有配置 GitHub 上游，原 `更新平台.bat` 不应用于新项目；应先为独立仓库配置自己的 `origin`。

## 验证

```powershell
cd D:\具身数据处理平台
.\runtime\node.exe --check serve.js
.\runtime\node.exe --check assets\extensions.js
.\runtime\node.exe --test tests\*.test.js
.\runtime\python\Scripts\python.exe -X utf8 -m unittest discover -s tests -p "test_*.py" -v
```
