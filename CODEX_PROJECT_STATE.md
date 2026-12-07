# Codex 项目工作记录

更新日期：2026-12-07。此文件供另一台电脑上的 Codex 读取项目最近状态；以代码和服务器实际配置为最终依据。完成新功能或解决故障后更新本文件并提交推送。

## 用户偏好

- 使用中文交流。
- 每次新功能完成后，附上准确的服务器端更新操作指令。
- 新增文件使用 UTF-8 无 BOM。
- `Summarize/` 是本机说明资料，已被 Git 忽略；需要跨电脑共享的工作状态写在本文件。
- 聊天框的文件操作以拖拽为主；不显示“＋附件”和“输出选项”。

## 项目与部署

- 主站：Next.js，服务器仓库为 `~/ristoolservice`，构建后由 PM2 进程 `ristoolservice`（ID 0）运行。
- AI 中转站：仓库目录 `AI_OneAPI/`，服务器运行目录 `/opt/ristool-ai`，Docker Compose 管理 `postgres`、`one-api`、`history`、`files`、`converter`。
- AI 页面是 `/opt/ristool-ai/web` 下的静态文件；仅改页面时，从仓库的 `AI_OneAPI/web/.` 复制过去，通常不需重建容器。
- 文件服务代码从仓库 `AI_OneAPI/files/` 复制到 `/opt/ristool-ai/files/` 后，需要 `sudo docker compose build files` 和 `sudo docker compose up -d --no-deps files`。
- 部署前先在本机提交并推送；服务器在 `~/ristoolservice` 执行 `git pull --ff-only`。
- 线上 `.env`、`data/` 和 Compose 自定义设置不得被仓库示例覆盖。

## 最近完成的工作

### PostgreSQL 生产切换已完成（2026-12-07）

- 用户在 SSH 执行了备份、配置合并、history/files 镜像及主站构建。PostgreSQL 17 容器已启动，三个库 `ristool_main`、`ristool_ai`、`ristool_oneapi` 均可连接，端口仅绑定 `127.0.0.1:5432`。One API 仍为 v0.6.10，临时无公开端口容器初始化七张表后已停止并移除。
- 使用构建后的 files 镜像执行 `migrate_postgres.py`，通过标准输入传递配置、不输出密码；三个数据库共 14 张表导入成功并通过源库完整性、行数校验。导入时有 2 个账号、1 个渠道、1 个令牌、20 条 One API 日志、5 条会话、471 条统计事件、74 条访客日统计。文件索引源表为 0 行。原文件卷保留。
- 备份目录：`~/ristool-before-pg-20261207-013734`。六个旧 SQLite 数据库位于 `main-data/`、`ai-data/`（包含文件内容备份）；三个导入后的 PostgreSQL 自定义格式备份为 `ristool_main.dump`、`ristool_ai.dump`、`ristool_oneapi.dump`。配置备份也在该私有目录。旧库及旧镜像继续保留，不重复执行首次导入脚本。
- AI 服务已用 `docker compose up -d --no-build --wait --wait-timeout 120 one-api history files converter` 恢复，One API、history、files HTTP 健康检查通过。主站已执行 `pm2 restart ristoolservice --update-env`，带重试的首页检查通过，并已 `pm2 save`。启动初次连接被拒绝后重试成功；PM2 最终显示 online，用户报告的当时服务器内存使用率约 50%。
- 用户明确确认“主站管理员与 AI 站日志功能均正常”。翻译、聊天新增/编辑/删除、文件生成/下载/转换，以及渠道/令牌余额逐项核对，尚未收到全部验收反馈；不要把这些未反馈功能记录为已验证。Python 测试隔离仍需适配。常规服务器测试使用 `pnpm test`，PGlite 集成测试留在开发机/CI。
- 本次业务部署已经完成。交接记录提交推送后，服务器只需 `cd ~/ristoolservice && git pull --ff-only` 同步文档，无需再次构建或重启。日常发布仍按实际代码改动决定构建与服务重启，不能把首次迁移流程当成日常更新重复执行。

以下为迁移前排查记录；其中“待切换/待迁移”的历史描述已由上述部署结果更新。

迁移复核（2026-12-07）：运行时 `src/`、`AI_OneAPI/history/`、`AI_OneAPI/files/` 已使用 PostgreSQL；剩余 SQLite 调用在旧库导入/备份辅助函数和旧测试中。One API v0.6.10 上游 `model/main.go` 已核对，`SQL_DSN` 必须以 `postgres://` 开头才能选择 PostgreSQL。五个相关 Python 文件语法检查通过；本次尚无 Docker/原生 PostgreSQL 17 环境，不能把静态检查、32 项常规测试和 1 项 PGlite 集成测试通过当作整站生产迁移验收。用户提供的服务器 Compose 列表只有 converter/files/history/one-api 四个旧容器，没有 postgres，One API 镜像为 v0.6.10；PM2 进程名称尚未提供。正式切换需先提交本地低内存测试修复，再停写备份、保留旧镜像与文件卷、合并私有 Compose 配置，分开构建 history/files 和主站以控制 2 GiB 服务器内存峰值，初始化空 PostgreSQL/One API schema 后导入并验收。服务器仓库可能已拉取迁移提交，因此回退不能把当前 Git HEAD 当成 SQLite 版本；最后一个迁移前提交为 `43d8e9f`，还需恢复旧 Compose 和镜像。Python 测试隔离仍待适配。

最新跟进（2026-12-07，测试 OOM）：用户服务器为 1.9 GiB RAM、无 Swap；内核日志确认两次因全局 OOM 杀掉约 1.0–1.1 GiB 的 Node 测试进程。原 PGlite 统计测试在本机峰值约 1120 MiB，降低缓冲参数未明显改善。现将完整 SQL 测试保留到 `tests/integration/visitor-analytics.test.cjs`，通过 `pnpm test:postgres` 在开发机/CI 单独执行；常规 `tests/visitor-analytics.test.cjs` 使用明确的异步测试替身验证安全门禁、响应转换、事务控制及连接释放，峰值约 80 MiB，不启动数据库。新增 `pnpm test` 顺序运行常规测试，32 项通过、0 失败、0 跳过；独立 PostgreSQL 集成测试 1 项通过；ESLint、TypeScript、Next.js 生产构建均通过。此次修复尚待提交推送及服务器验证。服务器更新命令为 `cd ~/ristoolservice`、`git pull --ff-only`、`pnpm install --frozen-lockfile`、`pnpm test`，不要在该服务器运行 `pnpm test:postgres`。通过后仍需完成迁移文档中的备份、导入及服务验收；Python 测试隔离与真实 PostgreSQL 17/One API 迁移演练仍待完成。

以下为上一轮修复记录，测试运行方式以本段最新跟进为准。

本次跟进（2026-12-07）：服务器复现 Node 测试 30 通过、2 失败，原因是测试仍使用旧 SQLite 接口和未适配新增 PostgreSQL 导入。本地已修复 `security-entrypoints.test.cjs`、`visitor-analytics.test.cjs`；新增锁定的开发依赖 `@electric-sql/pglite`，使用内存 PostgreSQL 执行实际 schema 与统计 SQL，不连接生产数据库。保留原断言，并补充异步管理员限流拒绝、每日工具统计和事务回滚验证。完整 Node 套件现为 32 通过、0 失败、0 跳过；ESLint、TypeScript、Next.js 生产构建均通过。修复尚待提交推送及服务器拉取；SSH 先运行 `cd ~/ristoolservice`、`git pull --ff-only`、`pnpm install --frozen-lockfile`、`pnpm lint`、`pnpm exec tsc --noEmit`、`node --test tests/*.test.cjs AI_OneAPI/tests/*.test.cjs`。通过后继续迁移文档中的停写备份、导入、构建和重启流程。Python 测试隔离仍未适配，Docker/真实 PostgreSQL 17 迁移演练仍待完成，Node 测试通过不代表迁移验收完成。

以下为迁移初次提交及此前功能的记录，其中初次提交的两项 Node 测试失败已由本次跟进修复。

0. 主站、聊天记录和文件索引已在临时 PostgreSQL 17.12 实例复验。用合成记录演练了三个库共 14 张表的导入，包括模拟 One API 表、序列和布尔值。主站统计、并发额度预留与退款、管理员限流通过。Python 使用逐例清表的临时运行器，32 项通过，3 项平台相关用例跳过。ESLint、TypeScript、锁文件、Compose 配置和生产构建通过。仓库原有 Node 套件 30 项通过、2 项失败（旧 SQLite 统计接口及测试加载器）。测试文件没有改动。已将日常 One API 库检查和备份切换到 PostgreSQL。Docker 守护进程未运行，尚未实测 One API 镜像、容器备份与生产快照迁移。线上仍待切换。详见 [迁移指南](POSTGRES_MIGRATION.md)。
   部署顺序：本机提交推送；服务器 `git pull --ff-only`；停止 PM2 主站及 AI 写入服务；导出各处 SQLite 数据并保留生成文件卷；合并 Compose 配置、填写私有 DSN；启动 PostgreSQL；用无端口 One API 容器初始化空 PG schema；运行 `AI_OneAPI/scripts/migrate_postgres.py`；验证条数；构建启动 AI 服务及主站。完整命令和回退步骤在迁移文档。

1. 聊天框已移除“＋附件”和“输出选项”。用户可拖入或粘贴文件，输入指令。前端从文字判断图片生成、图片编辑、文件输出及明确要求的直接格式转换。相关 Node 前端测试 10 项通过。
2. 生图模型由 `IMAGE_MODEL` 配置。图片生成成功，生成结果可在聊天内容中下载，服务器保存 24 小时。
3. 图片编辑曾返回 HTTP 503。服务器日志显示 One API 收到 `/v1/images/edits`，但模型名为空；进一步核对 One API v0.6.10 源码发现该路由为 `RelayNotImplemented`。
4. 文件服务新增 `IMAGE_EDIT_BASE_URL` 与 `IMAGE_EDIT_API_KEY`，编辑图片直接请求单独的上游；图片生成仍走 One API。编辑请求仍经本站账号、令牌和会话验证，但独立上游费用不经 One API 渠道计费。服务器上曾因 Compose 配置缺失和 `volumes:` 缩进错误导致变量未传入，修正后容器检查显示 `URL: True`、`KEY: True`。用户随后确认图片编辑成功。
5. One API 和文件服务的密钥实际值仅在服务器 `.env` 中。对话里曾出现会话密钥，已提醒用户更换；尚未收到更换完成的确认。不要在本文件或聊天中记录密钥值。
6. 聊天页模型选择原先只写死 `gpt-5.6-sol` 和 `gpt-6-astra`。现已修改为按所选令牌的 `/v1/models` 返回值展示模型，并放开历史记录及文件处理服务的安全模型 ID 格式校验。图片模型选中后走图片处理流程；管理员配置的 `IMAGE_MODEL` 仍决定实际图片模型。此项改动的前端测试 16 项通过，本机没有可用 Python 解释器，Python 测试需在服务器运行。此项尚待服务器部署与用户验收。

## 后续注意

- 不要把 Codex 原始聊天数据库或逐字聊天记录提交到 Git；其中可能包含密钥、个人数据和临时信息。本文件只记录可公开给项目协作者的工作状态。
- 若用户要求跨电脑继续，先读取本文件、`AGENTS.md`、`git status` 和相关代码，再核对服务器实际部署状态。
- 图片编辑若再次失败，优先查看页面完整错误和 `/opt/ristool-ai` 中 `sudo docker compose logs --since=5m --tail=50 files`。不要打印 `.env` 或完整的 `docker compose config`。
