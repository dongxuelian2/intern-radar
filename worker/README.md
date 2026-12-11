# Intern Radar Cloudflare Worker (Free Plan)

全天候、低成本、只读、可自动恢复的 AtomGit 开源实习任务监控服务，运行在 **Cloudflare Workers 免费套餐** 与 **SQLite-backed Durable Objects** 之上。

> 本目录独立于仓库根目录的 Python CLI（`radar.py`、`monitor.py`、`discovery.py`、`supervise.py`），不破坏任何现有历史统计、测试或 Linux 部署功能。

---

## 架构设计

- **Worker 入口 (`src/index.ts`)**：
  - 所有管理 API 均强制校验 `ADMIN_TOKEN`（支持 `Authorization: Bearer <token>` 或 `X-Admin-Token`，常量时间比对）。
  - `scheduled()` 接收每 15 分钟一次的低频 Cron Trigger（`*/15 * * * *`），调用 Durable Object 的 `watchdog()` 检查 Alarm 是否丢失或长时间未调度，仅在必要时恢复调度。
- **SQLite-backed Durable Object (`src/monitor-do.ts`, `src/db.ts`)**：
  - 使用 `new_sqlite_classes` 声明（Cloudflare Free Plan 支持 SQLite DO，无需付费套餐）。
  - 内嵌 SQLite 存储：任务快照 (`tasks`)、变更指纹 (`monitor_snapshot`)、去重事件日志 (`monitor_events`)、仓库校准状态 (`repo_state`)、运行元数据 (`monitor_meta`) 与版本迁移记录 (`schema_migrations`)。
  - **单实例并发控制**：`scanInFlight` single-flight 保护防止并发重入。
  - **事务原子性**：任务快照、指纹与事件日志通过 `ctx.storage.transactionSync()` 写入同一事务；`dedup_key` 唯一索引防止重复事件。
  - **Durable Objects Alarm API**：每次扫描完成后在 `finally` 中可靠调度下一次 `setAlarm()`；遇 HTTP 429 持久化 `cooldown_until` 并遵守 `Retry-After`（至少 900 秒），绝不通过重启或换 IP 绕过限流。
- **只读 AtomGit 客户端 (`src/atomgit.ts`)**：
  - 仅允许 `GET` 请求，带 15 秒超时、JSON 结构校验、重复分页检测与单次运行子请求预算控制（默认 35 次/轮，安全低于 Workers Free Plan 50 次外部 subrequest 上限；超预算时标记 `pending_more_work` 并在 15 秒后由下一轮 Alarm 接力完成）。
- **分类规则 (`src/classifier.ts`)**：
  - 与 `radar.py` 1:1 对齐：复用 `points()`、`internship()`、`classify()` 及 `monitor.py` `fingerprint()` 规则，区分导师预分配（`assignee`/`assignees` 保持 `available`）、认领申请 (`/intern-assign`)、资格拒绝（`还未通过开源实习资格申请` 保持 `available`）、机器人占位（`已被他人认领` 标记 `uncertain`）、导师批准 (`intern-task-assigned`)、任务释放、积分到账及 2022–2024 迁移评论。

---

## 环境要求与安装（Linux / macOS Bash）

- **Node.js** >= 22.12（推荐 Node 22 LTS）与 **npm**
- **Cloudflare 免费账户**

```bash
cd worker
npm ci
```

---

## 登录、密钥与部署

### 1. Cloudflare OAuth 登录

```bash
npx wrangler login
npx wrangler whoami
```

### 2. 配置 Wrangler Secrets（严禁写入 Git 仓库或日志）

生成高强度 `ADMIN_TOKEN` 并写入 Cloudflare Secrets：

```bash
openssl rand -hex 32 | npx wrangler secret put ADMIN_TOKEN
```

可选：配置只读 `ATOMGIT_TOKEN`（未配置时匿名访问最低间隔为 60 秒；配置后可调至 30 秒，默认 120 秒）：

```bash
printf '%s' "$ATOMGIT_TOKEN" | npx wrangler secret put ATOMGIT_TOKEN
```

### 3. 本地测试

```bash
npm run typecheck
npm test
```

与 Python 版分类规则做交叉一致性校验（在仓库根目录执行）：

```bash
python3 - <<'PY'
import json, radar
cases = json.load(open("worker/test/fixtures/python-parity-cases.json", encoding="utf-8"))
for c in cases:
    assert radar.points(c["issue"]) == c["expected"]["points"], c["name"]
    assert radar.internship(c["issue"]) == c["expected"]["internship"], c["name"]
    st, ev = radar.classify(c["issue"], c["comments"])
    assert st == c["expected"]["status"], c["name"]
    assert [list(x) for x in ev] == c["expected"]["events"], c["name"]
print(f"Verified {len(cases)} parity cases")
PY
```

### 4. 部署到 Cloudflare Workers（免费套餐）

```bash
npx wrangler deploy
```

> `wrangler.jsonc` 未配置任何付费专属参数（未使用 Paid 专有 `limits.cpu_ms` 或 legacy KV DO），仅使用免费套餐可用的 `new_sqlite_classes`、Alarm 与 1 个 Cron Trigger。

---

## 管理接口（全部需要鉴权）

所有接口必须在请求头中携带 `Authorization: Bearer <ADMIN_TOKEN>` 或 `X-Admin-Token: <ADMIN_TOKEN>`。未授权请求返回 `401 Unauthorized`。

```bash
export WORKER_URL="https://intern-radar-worker.<your-subdomain>.workers.dev"
export ADMIN_TOKEN="<your-admin-token>"
```

### 启动与停止监控

```bash
# 启动并立即执行首轮扫描
curl -fsS -X POST "$WORKER_URL/start?run_now=1" \
  -H "Authorization: Bearer $ADMIN_TOKEN"

# 仅恢复定时调度（不立即阻塞等待扫描）
curl -fsS -X POST "$WORKER_URL/start" \
  -H "Authorization: Bearer $ADMIN_TOKEN"

# 停止监控并删除待执行 Alarm（Cron watchdog 不会重新拉起）
curl -fsS -X POST "$WORKER_URL/stop" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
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
    "repos": ["openeuler/opensource-intern"],
    "interval_sec": 120,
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
   - 遇 HTTP 429 遵守 `Retry-After` 且至少冷却 900 秒；遇 401/403 至少冷却 900 秒；网络超时/5xx 采用指数退避（上限 3600 秒）。
   - `cooldown_until` 持久化在 SQLite 中，`/start` 与 Cron `watchdog()` 均严格遵守冷却时间，不会跳过限流。
3. **部署更新与自愈**：
   - 每次 `wrangler deploy` 更新代码后，Durable Object 内的 SQLite 数据与已注册的 Alarm 保留；构造函数通过 `blockConcurrencyWhile` 执行幂等 `runMigrations()`。
   - 若 Alarm 因异常丢失，15 分钟 Cron Trigger 会自动重设 Alarm。
4. **查看实时日志**：
   ```bash
   npx wrangler tail
   ```

---

## Cloudflare Free Plan 每日额度消耗估算

按监控 1 个仓库（当前约 31 个 open 任务），默认 `120s` 轮询与 `15m` Cron 看门狗估算：

| 资源维度 | Free Plan 每日限额 | 120s 轮询估算消耗 | 60s 轮询估算消耗 | 占比 |
| --- | --- | --- | --- | --- |
| Workers / DO 请求（含 Alarm + Cron） | 100,000 / 天 | ~720 Alarm + 96 Cron ≈ **816** | ~1,440 Alarm + 96 Cron ≈ **1,536** | < 1.6% |
| 单次调用外部 Subrequests | 50 / 次 | 常规 1 次；校准 <= 6 次；受预算保护 <= 35 次 | 同左 | 安全冗余 |
| DO SQLite Rows Read | 5,000,000 / 天 | ~30,000 / 天 | ~60,000 / 天 | < 1.2% |
| DO SQLite Rows Written | 100,000 / 天 | ~1,600 / 天（含 `setAlarm`） | ~3,200 / 天 | < 3.2% |
| DO 计算时长 | 13,000 GB-s / 天 | < 50 GB-s / 天 | < 100 GB-s / 天 | < 0.8% |
| DO SQLite 存储 | 5 GB 总计 | < 5 MB | < 5 MB | < 0.1% |
| Cron Triggers | 5 个 / 账户 | 1 个 (`*/15 * * * *`) | 1 个 (`*/15 * * * *`) | 20% |

> 若同时监控多个大型仓库或频繁通过 API 导出，请结合 `reconcile_limit` 与 `interval_sec` 控制每日读写行数。
