# Intern Radar

openEuler 实习任务统计、监控和认领 CLI。Python 3.10+，仅标准库，支持 Windows/Linux/macOS。

## 统计阶段（无需 Token）

```bash
python radar.py backfill
python radar.py stats
python radar.py stats --since 2026-01-01
python radar.py list --min-points 10
python radar.py export tasks.csv
python radar.py watch --interval 120
```

默认扫描 `openeuler/opensource-intern`。增加其他已确认的任务仓库：

```bash
python radar.py --repo openeuler/opensource-intern --repo OWNER/REPO backfill
```

SQLite 保存 Issue、评论原始 JSON、分值、当前状态及首次申请、机器人接受、导师批准、积分确认时间。统计按积分档和 UTC 自然周输出；缺失事件不按零处理。历史数据以现存评论为准，删除或修改的历史尚未通过操作日志恢复。

## 认领

正式实习资格审核通过后，按社区允许的方式使用。使用 [AtomGit 个人访问令牌](https://atomgit.com)，通过环境变量 `ATOMGIT_TOKEN` 设置，不写入代码。

```bash
export ATOMGIT_TOKEN='你的Token'
python radar.py claim 'openeuler/opensource-intern#123'
python radar.py claim 'openeuler/opensource-intern#123' --execute
```

若社区允许自动认领，可启动一次性定向监控；匹配关键词及最低积分且状态明确可领取时提交一次申请，随后退出：

```bash
python radar.py watch --interval 120 --keyword Qingzhou --keyword 轻舟 --min-points 10 --auto-claim
```

不启用自动认领时 watch 仅查询和输出。实际发出命令不代表机器人接受或导师批准。单次 POST 不自动重试；若请求结果不明，先检查 Issue。SQLite 中的本地认领记录阻止重复提交。当前版本不会自动释放或批量认领任务。

API 文档：https://atomgit-api-doc.atomgit.com/  
真实 Issue 流程样本：https://atomgit.com/openeuler/opensource-intern/issues/160

## 验证与限制

```bash
python -m unittest -q
```

本地模拟单元测试覆盖 `radar.py`、`monitor.py` 与 `discovery.py`（通过 `python -m unittest -v` 运行）。未识别的机器人状态或标签保守标记为 uncertain；分值不明确记为 unknown。统计包含均值、中位数及耗时分布，未校正右删失，不能直接视为整体认领时间分布。监控默认间隔 120 秒（匿名最低 60 秒；配置只读 `ATOMGIT_TOKEN` 后可降至 30 秒），每次请求至少间隔 0.5 秒，读请求遇限流或临时故障退避；`monitor.py` 额外持久化 `monitor_events` 事件表，可通过 `--events-after <id>` 与 `--status` 供外部守护/通知程序消费。

## Long-running monitoring

See [deployment guide](deploy/README.md) for incremental read-only monitoring, persistent rate-limit cooldowns, health checks, and Linux process supervision.

## Cloudflare Workers 全天候部署（免费套餐）

如果希望免常驻服务器部署只读监控，可使用 [`worker/`](worker/README.md) 中的 TypeScript + SQLite-backed Durable Objects + Alarm + 低频 Cron 看门狗实现（保留上述 Python 全部统计、测试与 Linux 部署能力）：

```bash
cd worker
npm ci
npm run typecheck && npm test
npx wrangler login
openssl rand -hex 32 | npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy
```

详细配置、管理接口（`/health`、`/status`、`/tasks`、`/events`、`/stats`、`/config`、`/start`、`/stop`、`/export`）与免费额度估算见 [worker/README.md](worker/README.md)。
