# Lightweight discovery mode

For full comment-aware monitoring and supervised deployment, see [deploy/README.md](deploy/README.md). This optional mode only discovers issue-list changes and uses fewer requests. Run only one mode on a host unless there is a specific reason to do otherwise.

Python 3.10+, standard library. This entry point is independent of the existing statistics and claim CLI.

```bash
python discovery.py once --full
python discovery.py watch --interval 60
```

The initial full scan establishes a silent baseline. Subsequent new tasks and snapshot changes are emitted as JSON lines and saved in `monitor.sqlite3`. Use the same database across restarts:

```bash
python discovery.py status
python discovery.py events --after-id 0
python discovery.py once
```

Save the last processed event ID after delivering notifications. The monitor itself prints events and does not send a notification to ChatGPT, email, or another service. An external supervisor or dot must read the journal and deliver them. A first-page-only scan usually uses one request per repo; initial and hourly full reconciliation use all pages. If the first page has no overlap with previously seen issues, or creation dates are not descending, the monitor scans all pages. Older issue changes may be detected only during reconciliation. New task detection does not require fetching comments. A state of `check-comments` is a candidate requiring verification, not proof that a task can be claimed.

The interval defaults to 120s, with a 60s minimum; at 60s the normal listing cost is about 60 requests/hour/repository plus reconciliation. Respect the API limits and any repository policy. Optional `ATOMGIT_TOKEN` must be provided through an approved secure environment mechanism; anonymous requests may be rate-limited. A 429 triggers at least five minutes of backoff, honoring longer Retry-After values; failures persist across restarts. No automatic claiming is performed by this monitor.

For a persistent Linux host, use a process supervisor that restarts failed processes. For a temporary cloud environment, run `once` with a persistent database and arrange periodic checks; do not assume a detached process will survive host suspension. Test that the host, SQLite database, and event delivery survive an idle period and a restart before relying on it.

```bash
python -m unittest -v
```

The deployment environment, real API behavior and notification delivery must be verified separately. Do not commit credentials, SQLite files or logs.
