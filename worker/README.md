# Intern Radar · Cloudflare Worker

双仓监控、中文面板、可选通知和一次性定向认领。Worker 使用 SQLite Durable Object、Alarm 和每 15 分钟一次的 Cron 看门狗。无需本地常驻进程。

## 快速部署

需要 Node.js 22.12 或更高版本、Cloudflare 账户和 [AtomGit 个人访问令牌](https://atomgit-api-doc.atomgit.com/guide/2.auth.html)。在实习账号的个人设置中打开「访问令牌」，允许读取自己的资料、仓库 Issue 和评论，以及创建 Issue 评论。邮箱密码、Gitee 令牌均不适用。

- Windows 解压整个仓库，双击 `worker/deploy.cmd`，按提示输入实习账号 ID 和令牌。也可在 PowerShell 运行 `.\worker\deploy.cmd 你的账号ID`。
- macOS 或 Linux 进入 `worker`，执行 `npm ci && npm run typecheck && npm test && npm run setup`。
- 需要独立于浏览器的手机提醒时，使用 `.\worker\deploy.cmd 你的账号ID --notify` 或 `npm run setup -- 你的账号ID --notify`。这会向 ntfy.sh 发送候选的公开标题、积分和链接。在 ntfy 客户端订阅本机 `~/.intern-radar/ntfy-topic.txt` 内的随机主题。不要公开主题。删除云端 NTFY_TOPIC 可关闭推送。
- 脚本先核对 AtomGit 登录名，再打开 Cloudflare 登录授权，更新当前账户中名为 `intern-radar-worker` 的 Worker。它会设置密钥、启动监控并轮询两个仓库的初始化结果。既有部署保留历史数据和其他监控仓库，轮询调到 30 秒，定向规则关闭，未决认领锁保留。部署前如有旧的自动规则先在旧面板关闭。
- 访问脚本输出的 workers.dev 网址。面板密钥在 Windows 的 `%USERPROFILE%\.intern-radar\admin-key.txt` 或其他系统的 `~/.intern-radar/admin-key.txt`，保存在用户目录，注意文件权限。不同机器重新部署会更换管理密钥。令牌在终端隐藏输入，部署时通过私有临时 JSON 传入，脚本退出时清理。不要提交密钥文件或向他人分享。
- 看见「双仓扫描通过」或面板显示两个仓库均已建基线，且最近扫描成功，表示监控已运行。身份预检不会实际发评论，无法验证写权限或实习资格。

## 面板

首次扫描只记录现状，可选任务列表含历史候选。首次使用建议打开任务原文，再按「申请认领」确认。服务会核对账号、任务分值、标签及最新评论，向指定 Issue 提交一次 `/intern-assign`。仅支持上述两个 openEuler 仓库。后续请看机器人回复并向导师发送简历和具体方案。

在允许自动认领的场景，可以设置标题包含的一个关键词和最低分，开启定向认领。只处理开启后新发布或重新开放的候选。仅自动尝试带 intern 标签、无指派、分值明确的任务。其他候选可手动确认。复查时被抢先则检查下一项。机器人明确回复本账号已被他人抢先时继续等待其他匹配项。确认占位后停止定向认领。停止监控也会关闭规则。

标题关键词填单个 `*` 表示不限标题。最低积分填 1 时，所有符合其他条件的正积分任务都可触发申请。每轮优先核查未决申请，发现新候选后立即复核，无需等待另一个仓库扫完。首次扫描的历史任务仍需手动确认，安装指导手册等说明帖不参与认领。

两个仓库共用持久化锁。发送前写入意图，评论响应异常会回读该 Issue，结果未知时不重发，也不尝试第二项。确认评论不等于导师批准。如果显示「结果未知」或发送失败，先在原 Issue 核实，再决定是否解除锁定。请勿同时运行其他自动认领客户端。

面板每 15 秒刷新。桌面提醒依赖面板保持打开及浏览器通知权限。ntfy 为可选推送，失败后至少等待 5 分钟重试，重复通知有可能发生。仅对新增或重新开放的候选发送提醒。

## 手动部署和运维

使用 Cloudflare Workers Builds 连接 GitHub 仓库时，在 Worker 的「设置 → 构建 → 生产」中配置以下选项。

| 选项 | 值 |
| --- | --- |
| 生产分支 | `main` |
| 根目录 | `/worker` |
| 构建命令 | `npm run typecheck && npm test` |
| 部署命令 | `npx wrangler deploy` |

推送到 `main` 后，在 GitHub 提交页查看 Cloudflare 构建检查。类型检查和测试均通过后才会执行部署。部署完成后，在面板确认两个仓库的最近扫描时间继续更新，认领规则和未决申请仍符合预期。日常更新无需重新执行 `npm run setup`，该命令会关闭已有的定向规则。

在 Worker 运行时设置以下 Secrets。不要把这些值放在构建变量、wrangler.jsonc 或公开构建日志里。

| 名称 | 用途 |
| --- | --- |
| ADMIN_TOKEN | 管理密钥，使用随机 32 字节以上 |
| ATOMGIT_TOKEN | API 令牌，缺省时匿名监控 |
| EXPECTED_LOGIN | 实习账号 ID，缺省时禁用认领 |
| NTFY_TOPIC | 可选，24–64 个字母、数字、下划线或短横线，建议随机生成 |
| RESEND_API_KEY | 可选，[Resend](https://resend.com/api-keys) 的 Sending access 密钥，仅限发信 |
| CLAIM_EMAIL | 认领提醒的固定收件邮箱。使用默认发件人 onboarding@resend.dev 时填 Resend 本人注册邮箱 |

### 认领邮件

同时配置上述两个邮件密钥后，Worker 在机器人首次确认本账号占位或直接批准时发送一封提醒。邮件包含任务名称、积分、原帖和联系导师的提示。仅有候选或申请评论时不发信。发送申请后先立即回读，仍在等待机器人时约 2 秒后再查一次，之后随扫描核对。占位后再获批准不会重复提醒。邮件和桌面提醒互相独立，无需保持浏览器打开。

发送失败会保留待发邮件，后续扫描和看门狗会按退避时间重试。重试沿用同一个 [Resend 幂等键](https://resend.com/docs/dashboard/emails/idempotency-keys)，23 小时后停止，避免过期重发。面板显示排队、错误或服务商接受时间。接受时间不保证实际到达，请核对收件箱和垃圾邮件。

管理员可以发送一封明确标为测试的邮件。接口只使用已配置的收件人，每分钟最多一次，不会触发认领或更改定向规则。

```bash
curl -fsS -X POST "$WORKER_URL/mail-test" -H "Authorization: Bearer $ADMIN_TOKEN"
```

首次初始化已配置 ADMIN_TOKEN 时，Cron 可自动拉起监控。手动部署旧实例会保留原来的停止状态和配置，可在面板点「启动」。也可调用下面的接口。对于旧的单仓配置，按下文修改仓库列表。匿名最低 60 秒，有令牌最低 30 秒。只有当前扫描完成后才开始下一轮计时。初始化分批续扫时会短暂使用 15 秒间隔。

管理接口使用 `Authorization: Bearer <ADMIN_TOKEN>`。以下命令假定已在本机设置 WORKER_URL 和 ADMIN_TOKEN。根路径仅返回静态登录页。

```bash
curl -fsS -X POST "$WORKER_URL/check" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -fsS -X POST "$WORKER_URL/start" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -fsS "$WORKER_URL/panel" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -fsS -X POST "$WORKER_URL/stop" -H "Authorization: Bearer $ADMIN_TOKEN"
```

### 健康检查与状态

```bash
# /health: 运行状态、最近成功时间、下次调度时间、累计错误次数
curl -fsS "$WORKER_URL/health" -H "Authorization: Bearer $ADMIN_TOKEN"

# /status: 当前监控配置、各类状态任务数量、可领取数量、最新事件游标
curl -fsS "$WORKER_URL/status" -H "Authorization: Bearer $ADMIN_TOKEN"
```

### 任务列表、游标事件与统计导出

```bash
# /tasks: 查询任务（支持 ?status=available&min_points=10&repo=openeuler/opensource-intern&limit=100&offset=0）
curl -fsS "$WORKER_URL/tasks?status=available" -H "Authorization: Bearer $ADMIN_TOKEN"

# /events: 基于事件 ID 游标的增量查询（消费后保存返回的 next_cursor）
curl -fsS "$WORKER_URL/events?after_id=0&limit=100" -H "Authorization: Bearer $ADMIN_TOKEN"

# /stats: 按积分档统计均值/中位数/耗时分布与 UTC 自然周汇总（支持 ?since=2026-01-01&repo=...）
curl -fsS "$WORKER_URL/stats" -H "Authorization: Bearer $ADMIN_TOKEN"

# /export: 导出完整 JSON 快照（状态 + 任务 + 事件 + 统计）
curl -fsS "$WORKER_URL/export" -H "Authorization: Bearer $ADMIN_TOKEN" > intern-radar-export.json
```

### 动态修改配置

```bash
# 查看当前配置
curl -fsS "$WORKER_URL/config" -H "Authorization: Bearer $ADMIN_TOKEN"

# 调整监控仓库或间隔（匿名最低 60s，配置 ATOMGIT_TOKEN 后最低 30s）
curl -fsS -X POST "$WORKER_URL/config" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "repos": ["openeuler/llvm-project", "openeuler/opensource-intern"],
    "interval_sec": 30,
    "full_calibration_sec": 3600,
    "reconcile_limit": 5
  }'
```

---

## 运维与故障恢复说明

1. **增量查询与定期校准**：
   - 常规周期仅查询开放 Issue 第一页（`state=open&sort=updated&direction=desc&per_page=100`）；仅当新增任务、快照指纹变化，或超过 `full_calibration_sec`（默认 3600 秒）需要校准（每次最多 `reconcile_limit=5` 个旧任务）时才请求 `/comments`。
   - 当第一页无交集、首次初始化或达到 `full_calibration_sec` 周期时执行全量开放分页校准，并对消失的已跟踪任务做单 Issue 核验（404 标为 `missing`，移除实习标签标为 `non-intern`）。
2. **HTTP 429 与退避冷却**：
   - 遇 HTTP 429 遵守 `Retry-After` 且至少冷却 900 秒；遇 401/403/418 至少冷却 900 秒；网络超时/5xx 采用指数退避（上限 3600 秒）。
   - `cooldown_until` 持久化在 SQLite 中，`/start` 与 Cron `watchdog()` 均严格遵守冷却时间，不会跳过限流。
3. **部署更新与自愈**：
   - 每次 `wrangler deploy` 更新代码后，Durable Object 内的 SQLite 数据与已注册的 Alarm 保留；构造函数通过 `blockConcurrencyWhile` 执行幂等 `runMigrations()`。
   - 若 Alarm 因异常丢失，15 分钟 Cron Trigger 会自动重设 Alarm。
4. **查看实时日志**：
   ```bash
   npx wrangler tail
   ```

---

## 排查

- HTTP 401/403 检查令牌有效期、账号和权限。418/429 检查网络和上游访问限制，等待冷却。服务从收到响应时开始计时。
- 识别账号失败时，检查个人空间 URL 中的 ID 和令牌所属账号。修改密码不会生成 API 令牌。
- 扫描限制为每轮 35 个上游读请求，双仓轮换优先级。历史任务较多时等待多轮。上游故障或分批初始化时，监控有延迟。
- `npm run typecheck`、`npm test` 和 `npx wrangler deploy --dry-run` 可离线验证本地逻辑和打包。测试使用模拟接口，不产生真实认领。
