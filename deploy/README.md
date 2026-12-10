# Long-running read-only monitor (Linux)

This deployment never sends claim requests. It uses the existing task database schema, stores a snapshot for each issue, checks comments only for new/changed issues or hourly reconciliation, and persists retry cooldowns across restarts. The default poll period is 120 seconds, minimum 60 seconds. The actual period includes scan duration. A 429/401/403 waits at least 15 minutes and honors Retry-After; transient failures use bounded exponential backoff. Do not run multiple monitors against the same database. Do not use a restart to bypass API rate limits.

## User systemd service

Clone the repository at ~/intern-radar. On a Linux host with user systemd:

```bash
cd ~/intern-radar
mkdir -p ~/.local/state/intern-radar ~/.config/systemd/user ~/.config/intern-radar
chmod 700 ~/.local/state/intern-radar ~/.config/intern-radar
python3 -m unittest -v
install -m 644 deploy/intern-radar.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now intern-radar.service
systemctl --user status intern-radar.service
journalctl --user -u intern-radar.service -n 30 --no-pager
cat ~/.local/state/intern-radar/health.json
```

An optional read-only AtomGit token can be configured by creating ~/.config/intern-radar/env with mode 600 and a single ATOMGIT_TOKEN=... entry. Never store tokens in Git. User services may stop when the login session ends; use a persistent host with user lingering configured by its administrator where appropriate.

## Hosts without systemd

```bash
cd ~/intern-radar
mkdir -p ~/.local/state/intern-radar
python3 monitor.py --once --db ~/.local/state/intern-radar/tasks.sqlite3 --health ~/.local/state/intern-radar/health.json
```

Then run the fallback supervisor (Linux, standard library only) in a host-supported persistent session:

```bash
python3 supervise.py --interval 120
```

The supervisor locks its state directory and restarts an exited worker after five seconds. Stop the supervisor with SIGTERM or Ctrl+C. Do not run it alongside the systemd service. The supervisor itself still needs a persistent host or an external manager. Do not assume that nohup, tmux, or a cloud agent sandbox survives host suspension or replacement.

## Operator checks

- Inspect service status and health.json. Healthy reports last_success; cooldown reports resume_at. Do not restart solely because of cooldown.
- If the process exits unexpectedly, systemd restarts it after five seconds.
- If the host itself suspends or disappears, a process manager inside it cannot repair it. Verify host persistence and restart behavior first.
- Check logs for DISCOVERED, STATE and cooldown messages. Use radar.py --db PATH stats or list to query the monitor database.
- Keep the monitoring data separate from historical backfill if doing both simultaneously.

Cloud-agent deployment is unverified. No systemd, persistent cloud host, or user lingering is assumed. The script does not send external notifications; use the host's supported notification channel if needed.
