# 从 VPS 切换到 Cloudflare

本分支可以在 Docker 和 Wrangler 上独立运行。线上需要 Workers Paid、可用的 Containers、D1 和私有 R2。仓库没有绑定真实资源，PR 和合并均不会部署 Cloudflare。**现有 VPS 自动部署新增显式开关**，保留 SSH 自动发布需同时设置仓库变量 `DEPLOY_TARGET=vps` 和 `DEPLOY_ENVIRONMENT`。切换时禁用前者，另行关停旧调度。自部署仍可按 [DEPLOY.md](../DEPLOY.md) 运行。

## 先本地演练

需要 Node 22 的最新补丁版本、pnpm 10.34.4 和支持 linux/amd64 的 Docker。在仓库根目录执行。

```sh
pnpm install --frozen-lockfile
pnpm cf:check
pnpm cf:smoke
WRANGLER_SEND_METRICS=false pnpm exec wrangler deploy --dry-run --outdir data/cf-dry
```

[演练脚本](../scripts/cloudflare-smoke.sh) 构建 SPA 和原生依赖镜像，在新的 `data/cf-smoke.*` 下模拟 D1/R2，启动两次真实本地 Workers 入口。它会自行停止服务。过程需要下载公开依赖和基础镜像，不需要云账号。Wrangler 的本地容器代理会向 Docker 申请 SYS_ADMIN 和 /dev/fuse，限在可信代码与隔离运行环境使用。普通 PR 的 CI 只做类型、单元、集成和构建检查，不自动执行这个特权演练。运行后单独清理本次生成的目录，里面有临时口令和数据库。不要把目录加入 Git 或上传日志。见[测量方法、哈希与结果](cloudflare-evidence.md)。

## 数据和请求怎么走

- [Worker](../cloudflare/worker.ts) 提供静态资源和同源 API，限制请求体 2 MiB，过滤代理和内部请求头，拒绝跨域写，API 禁止缓存。只有 `/api/*` 转交固定名称 `primary` 的 Durable Object。容器对外只有网关访问的 8080 端口。内部服务监听回环地址，每次启动生成内部密钥。认证、管理员、资源归属、额度仍由应用服务检查。首次恢复要求管理员已经存在。
- [容器进程](../apps/worker/src/cloud/main.ts) 在恢复两库并校验散列后启动，共用一个 SQLite 连接和一个 DuckDB 所有者。回测、扫描、结算和 ETL 通过持久化 jobs 排队，容器一次认领一个，模拟池大小为 1。普通查询、AI 工具和流式对话仍使用原接口。冷启动只探测只读健康端点，未就绪会发带标记的 503，网页仅对该类 GET 等待重试，最多 18 次。写请求不会自动重放。15 分钟无活动后容器可休眠，首次访问需要完整恢复。
- [D1](../cloudflare/schema.sql) 持久化应用 SQLite 的内容寻址块（32 KiB）、当前版本指针、发布时间、唤醒时间和定时投递表。用户、鉴权、回测和账本的业务 SQL 由容器内 SQLite 运行。**无法在 D1 控制台直接按用户查询业务表**。这样保留 Better Auth、同步事务、二进制结果和原有账本的语义，也免去依赖 VPS 文件。若后续要对这些表直接运行 D1 SQL，需要另外移植同步查询和事务。
- R2 存 DuckDB 的 8 MiB 块和配对清单。DuckDB 保留列式扫描、点时窗口、复权和因子计算。容器盘只做工作副本，不能当备份。每次应用变更要序列化和哈希整个应用库，行情变更要 checkpoint 并读完整仓库，按位置比较哈希，只上传变化块。遵循 [R2 同一键每秒一次的写入限制](https://developers.cloudflare.com/r2/platform/limits/)，同一批快照的重复块只传一次。读写至多四路。存储入口只绑定到容器的 `storage.ivan`，没有公开的存储 API，不传 Cloudflare 账号令牌给容器。
- [发布链](../apps/worker/src/cloud/persistence.ts) 按序写块、清单，再使用 D1 的旧版本条件换指针。读者只选择完整提交的一对库。分块校验失败、冲突或持久化失败时停止当前写进程，从已提交状态恢复。暂时性存储错误最多尝试 3 次，单次超时 30 秒。行情任务先持久化，再排后续任务、结算和公布完成状态。普通 HTTP 写入、AI 任务 ID、终态进度及发邀请之前也等待提交。断线后先查实际状态。外部模型、邮件、连接中断和本地状态之间没有分布式事务。
- [调度](../cloudflare/worker.ts) 每 5 分钟检查 D1，回看 15 分钟且不早于首次激活。上海时间周一至五 17:30 / 18:00 更新 A / HK，19:00 做简报，周日 03:00 抽检。无到期任务不唤醒容器。每个时段使用唯一的 `cron_<UTC毫秒>`，重复投递不会重复排队。投递成功代表已落盘入队。行情源限流有 30 分钟等待预算，可重试 ETL 间隔 45 分钟、最多再试 2 次。重启保留已入队任务，中断执行的任务标失败，需要核对后处理，尤其不要盲重放结算。
- 继续使用行情和财报供应商、可配置模型以及可选 Resend。Cloudflare 负责托管、存储、调度和计算，没有提供本项目依赖的数据许可、历史修订口径或保证相同工具调用行为的模型。容器需有互联网出站，需验证所在区域的供应商可达性、访问条款及限流。不开模型时简报可用模板，问 AI 需单独配置模型。

## 容量与费用

以下为 2026-12-26 核对的公开按量标准，美元，实际以账号和区域为准。付费计划每月起价 5 美元。价格链接和限制分列，以便切换前复查。

|服务|边界与选型|计价要点|
|---|---|---|
|[Workers 与静态资源](https://developers.cloudflare.com/workers/platform/limits/)|128 MB 内存，付费 CPU 最高可配 5 分钟，静态单文件 25 MiB。网关只路由和校验，回测已实测超过该内存|[付费](https://developers.cloudflare.com/workers/platform/pricing/)含 1,000 万请求及 3,000 万 CPU 毫秒，超额每百万 0.30 / 0.02 美元|
|[D1](https://developers.cloudflare.com/d1/platform/limits/)|付费单库 10 GB，单行 2,000,000 B，语句 100,000 B，单查询 30 秒，Time Travel 30 日。行情不走 D1 大表连接|[每月](https://developers.cloudflare.com/d1/platform/pricing/)含读 250 亿行、写 5,000 万行、5 GB。超额每百万行读 0.001、写 1，存储 0.75 / GB 月|
|[R2 Standard](https://developers.cloudflare.com/r2/pricing/)|私有、不可变块，历史版本和孤块占空间。切勿对仍引用的块设置按年龄删除|含 10 GB 月、A 类 100 万次、B 类 1,000 万次。超额每百万次 4.50 / 0.36。存储 0.015 / GB 月，2027-01-01 起新订阅、03-15 起既有订阅调整为 0.0185|
|[Containers](https://developers.cloudflare.com/containers/platform/limits/)|standard-3，2 vCPU、8 GiB、16 GB 临时盘，给 5–6 GB 级仓库、WAL 和溢写留余量。使用 [durable_object 调度](https://developers.cloudflare.com/containers/configuration/scheduling-policy/)，该模式仍是公测|[每月](https://developers.cloudflare.com/containers/platform/pricing/)含 25 GiB 时、375 vCPU 分、200 GB 时，超额每秒内存 0.0000025 / GiB、活跃 CPU 0.000020 / 核、磁盘 0.00000007 / GB。容器发往 R2 的出站也计量|
|[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)|固定主实例，控制容器生命周期。单写者换取顺序一致性，吞吐受限|含每月 100 万请求、40 万 GB 秒。超额 0.15 / 百万请求、12.50 / 百万 GB 秒|
|[Queues](https://developers.cloudflare.com/queues/platform/limits/) 和 [Workflows](https://developers.cloudflare.com/workflows/reference/limits/)|消费者最长 15 分钟，工作流步骤活跃 CPU 最高可配 5 分钟。等待风控和历史补算可能跨越该窗口。当前 Cron 只唤醒和投递，长任务留在容器，沿用事务内 jobs，避免第二套队列|未启用。[Queues](https://developers.cloudflare.com/queues/platform/pricing/) 每月含 100 万操作，超额 0.40 / 百万。[Workflows](https://developers.cloudflare.com/workflows/reference/pricing/) 含 50 万步，超额 0.80 / 十万步，另算计算和存储|

示例假设月内该实例运行 60 小时、运行时平均占 0.25 核、账户无其他用量，按分配的内存和磁盘、实际 CPU 估算，基础费和容器约 9.92 美元。若持续运行 720 小时，同样平均 CPU 下约 71.98 美元。另计超额读写、日志、网络、镜像、模型和邮件。监测持续轮询导致的长驻和频繁冷加载。

**本实现的限制更小**。迁入前应用库须低于 224 MiB，达到该线拒绝新业务 POST，SQLite 页数硬限 256 MiB。行情快照最大 11,000,000,000 B。迁入前实测工作盘峰值，考虑镜像、WAL、checkpoint 和临时文件。剩余空间不足、应用库超线或恢复时间不可接受时保持原站。D1 中的历史块会逐渐增长，与当前应用文件大小分别监控。GC 只能回收旧代，不能减小当前应用库。CLI 按块调用 Wrangler，大库可能需要很长停机窗口，先对等规模副本计时。

## 切换操作手册

以下是管理员在**另行批准**资源、费用、私有数据迁移、部署和域名变更后执行的步骤。仓库示例没有路由，`workers_dev` 和预览 URL 默认关闭。所有远程命令均须明确指定 `--remote` 或执行部署命令。本次验证只运行本地命令和 dry-run。

1. 在独立账号环境准备私有 R2 桶和空 D1。禁止公开桶、共享测试绑定和将密钥写入仓库。分别限制部署权限和备份读权限。将根目录 `wrangler.jsonc` 复制成同目录、已忽略的 `wrangler.prod.local.jsonc`。保持绑定名 `DB`、`STORE`，填入实际 database_id、database_name、bucket_name。使用顶层 JSONC 配置，不使用命名环境。把 `PUBLIC_URL` 改成准确的 HTTPS origin，不带尾斜杠。先用访问受控的验证域名，检查后再配置正式域名和匹配 origin。只在最终接管时启用 Cron，演练时将 crons 置空。
2. 用 Cloudflare 的密钥管理预置 `BETTER_AUTH_SECRET`（至少 32 字符，保留原密钥才能延续会话），按需设置 `LLM_API_KEY`、`RESEND_API_KEY`。可选变量为 `LLM_PROVIDER`、`LLM_BASE_URL`、`LLM_MODEL`、`LLM_MODEL_BRIEF`、`TRIAL_REQUESTS_ENABLED`、`TRIAL_NOTIFY_TO`、`MAIL_FROM`。不要复制整份 VPS 环境。模型端点必须由管理员控制。
3. 先对独立副本完成回滚演练。正式切换时关闭新写入，停旧 Cron、阻止自动发布，等所有作业（包括延期作业）排空，正常关闭 server、worker，确认两库没有待恢复 WAL。做带权限保护的成对备份，保留旧程序和密钥。若是全新实例，先用仅回环可达的自部署方式创建第一个管理员、回填 A 和 HK，再停机。重迁移先在副本上运行 `pnpm ivan migrate`。没有有效的两市已提交行情、因子和管理员时不能上线。
4. 以下假设实际 D1 名为 `ivan`，目标目录均须尚不存在。分别检查迁移前后输出的用户、策略、回测、跟踪、简报、账本和行情计数、两市版本和日期。工具做 SQLite 完整性及外键检查、逐用户验链、行情版本/日期与回测和计划引用核对，并校验所有分块。离线目录必须在安全介质上，禁止公开或提交。

```sh
umask 077
export IVAN_CF_CONFIG="$PWD/wrangler.prod.local.jsonc"
pnpm cf:transfer pack "$OFFLINE_COPY" "$SECURE/paired"
pnpm cf:transfer restore "$SECURE/paired" "$SECURE/rehearsal"
cmp "$OFFLINE_COPY/app.sqlite" "$SECURE/rehearsal/app.sqlite"
cmp "$OFFLINE_COPY/market.duckdb" "$SECURE/rehearsal/market.duckdb"

# 以下为获批后的远程操作
pnpm exec wrangler d1 execute ivan --remote --config "$IVAN_CF_CONFIG" --file cloudflare/schema.sql
pnpm cf:transfer publish "$SECURE/paired" ivan --remote
pnpm cf:transfer pull ivan "$SECURE/readback" --remote
cmp "$OFFLINE_COPY/app.sqlite" "$SECURE/readback/app.sqlite"
cmp "$OFFLINE_COPY/market.duckdb" "$SECURE/readback/market.duckdb"
pnpm --filter @ivan/web build
pnpm exec wrangler deploy --config "$IVAN_CF_CONFIG" --dry-run
```

5. 发布中断时可重跑同一归档，已有不同活动版本时拒绝覆盖。核实 `DB`、`STORE`、`IVAN`、`ASSETS` 及镜像后，获批环境才去掉最后命令的 `--dry-run`。先在隔离环境执行恢复、登录、归属、两市证据、旧回测复核、跟踪和出站检查。验证期间旧库一直冻结，禁止双写。核对停机期间的调度时段，再切域名、启用唯一 Cron、开放写入。不要通过公开域名跑基准。
6. 需要回到 VPS 时先封写和停云端调度、排空任务、停容器。尚无新写时可直接恢复冻结的原库和原代码。产生过新写时，先用 `pull` 拉取最新配对库，在新目录验链并用兼容版本启动自部署，核实新写、跟踪及简报后才切回流量和唯一调度。不要用切换前数据库覆盖新数据。新版本若已改表，先验证旧代码兼容性或在隔离副本做逆迁移。云端回退同理，恢复成对备份到新的 D1/桶并替换绑定。代码回退本身不恢复数据。

## 日常维护与事故恢复

- 观察 Worker 请求失败率、容器日志 `ready`、`committed`、`job_end` 的耗时和峰值、`persistence_failed`、`capacity`、`wake_failed`，以及管理页作业和两个市场的最新提交日。建议就反复恢复、投递耗尽、D1 超 7 GB、磁盘不足和账本不一致告警。日志按私有数据管理，导出时去掉用户信息、请求正文、Cookie、供应商地址参数和凭据。未配置任何线上告警接收端。
- 在 D1 检查 `SELECT slot,task,attempts FROM schedules WHERE delivered IS NULL AND attempts>=4`。修复存储或启动问题后，用管理页和受控备份中的 jobs 表按 `cron_<slot>` 核对。未入队或已经入队但丢失回执时，可以在 D1 对**该一个时段**执行 `UPDATE schedules SET attempts=0 WHERE slot=<毫秒值> AND delivered IS NULL AND attempts>=4`，下一次 Cron 以原 ID 幂等投递。已入队但任务失败时，先核对数据版本和结算再从管理页补跑。超过 15 分钟的漏触发还需对照交易日历逐一核查。
- 定期用 `pnpm cf:transfer pull ivan "$SECURE/new-backup" --remote` 保存带清单的配对库，同时保留 D1 导出和对应 R2 历史。备份须加密、限权、测试恢复。只恢复 D1 时若 R2 引用已丢失，容器无法启动。用新空库恢复已核验备份时先重新 pack，再 publish。
- **旧块清理必须完全停写**。先停 Cron 和自动发布、封流量、排空作业、停容器，确认没有任何分块写入或迁移在途，再做独立备份。执行 `pnpm cf:transfer gc-plan "$SECURE/new-backup" "$SECURE/gc.sql"` 仅生成计划。它校验文件和当前代块集合，删除历史 D1 块和旧 releases 会使旧版本无法直接回滚。检查 SQL 和备份后才可由管理员用 D1 execute 执行。版本条件无法保护上传中尚未发布的块。若大库触及 30 秒语句限制，改用新空 D1 恢复并切绑定。清理后再 pull 和 cmp，成功后重开入口。R2 历史块保留，需回收时用新桶重建并核验，按备份保留策略退役整个旧桶。
