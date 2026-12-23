import { Claims, HOST, REPOS, isTaskIssue } from "./claims";
import { notify } from "./notify";
import { flushMail, mailStatus, testMail } from "./mail";
import { DurableObject } from "cloudflare:workers";
import { AtomGitClient, AtomGitError } from "./atomgit";
import {
  classifyIssue,
  DEFAULT_REPO,
  extractLabels,
  extractPoints,
  issueFingerprint,
} from "./classifier";
import {
  commitTaskAndEvent,
  computeStats,
  getMeta,
  getMetaNumber,
  getRepoState,
  getTaskCounts,
  queryEvents,
  queryTasks,
  runMigrations,
  setMeta,
  upsertRepoState,
} from "./db";
import type {
  AtomGitIssue,
  Env,
  HealthResponse,
  MonitorConfig,
  MonitorEventKind,
  ScanOutcome,
  StatusResponse,
  TaskRecord,
} from "./types";

const REPO_NAME_RE = /^[a-zA-Z0-9_-][\w.-]*\/[a-zA-Z0-9_-][\w.-]*$/;

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

export function validateConfigPatch(
  current: MonitorConfig,
  body: unknown,
  minIntervalSec: number,
  tokenConfigured: boolean,
): MonitorConfig {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ConfigValidationError("Config body must be a JSON object");
  }
  const patch = body as Record<string, unknown>;
  const next: MonitorConfig = { ...current };

  if (patch.repos !== undefined) {
    if (!Array.isArray(patch.repos) || patch.repos.length === 0) {
      throw new ConfigValidationError(
        "repos must be a non-empty array of owner/repo strings",
      );
    }
    const cleaned: string[] = [];
    for (const r of patch.repos) {
      if (typeof r !== "string" || !REPO_NAME_RE.test(r.trim())) {
        throw new ConfigValidationError(
          `Invalid repository format: ${String(r)}`,
        );
      }
      const trimmed = r.trim();
      if (!cleaned.includes(trimmed)) cleaned.push(trimmed);
    }
    if (cleaned.length > 20) {
      throw new ConfigValidationError(
        "At most 20 repositories can be monitored",
      );
    }
    next.repos = cleaned;
  }

  if (patch.interval_sec !== undefined) {
    const val = Number(patch.interval_sec);
    if (!Number.isInteger(val) || val < minIntervalSec || val > 86400) {
      throw new ConfigValidationError(
        `interval_sec must be an integer between ${minIntervalSec} and 86400` +
          (!tokenConfigured
            ? " (configure ATOMGIT_TOKEN secret to allow 30s)"
            : ""),
      );
    }
    next.interval_sec = val;
  }

  if (patch.full_calibration_sec !== undefined) {
    const val = Number(patch.full_calibration_sec);
    if (!Number.isInteger(val) || val < 300 || val > 86400) {
      throw new ConfigValidationError(
        "full_calibration_sec must be an integer between 300 and 86400",
      );
    }
    next.full_calibration_sec = val;
  }

  if (patch.reconcile_limit !== undefined) {
    const val = Number(patch.reconcile_limit);
    if (!Number.isInteger(val) || val < 1 || val > 50) {
      throw new ConfigValidationError(
        "reconcile_limit must be an integer between 1 and 50",
      );
    }
    next.reconcile_limit = val;
  }

  if (patch.max_subrequests_per_run !== undefined) {
    const val = Number(patch.max_subrequests_per_run);
    if (!Number.isInteger(val) || val < 5 || val > 40) {
      throw new ConfigValidationError(
        "max_subrequests_per_run must be an integer between 5 and 40",
      );
    }
    next.max_subrequests_per_run = val;
  }

  if (patch.api_host !== undefined) {
    if (typeof patch.api_host !== "string") {
      throw new ConfigValidationError("api_host must be a string URL");
    }
    if (patch.api_host.replace(/\/+$/, "") !== HOST) {
      throw new ConfigValidationError(
        "api_host must be https://api.atomgit.com",
      );
    }
    next.api_host = HOST;
  }

  return next;
}

function toIsoOrNull(ms: number): string | null {
  return ms > 0 ? new Date(ms).toISOString() : null;
}

function sanitizeErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .slice(0, 400);
}

export class MonitorDurableObject extends DurableObject<Env> {
  private claims: Claims;
  private scanInFlight: Promise<ScanOutcome> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.claims = new Claims(ctx.storage.sql, env);
    ctx.blockConcurrencyWhile(async () => {
      runMigrations(this.ctx.storage.sql);
      this.ensureDefaultConfig();
      const sql = ctx.storage.sql;
      if (!getMeta(sql, "pushCursor"))
        setMeta(sql, "pushCursor", this.getHealthResponse().latest_event_id);
      if (getMeta(sql, "scanning") === "1") setMeta(sql, "scanning", "0");
    });
  }

  private get minIntervalSec(): number {
    return this.env.ATOMGIT_TOKEN ? 30 : 60;
  }

  private defaultConfig(): MonitorConfig {
    const rawRepos = (this.env.DEFAULT_REPOS || DEFAULT_REPO)
      .split(",")
      .map((s) => s.trim())
      .filter((s) => REPO_NAME_RE.test(s));
    const repos =
      rawRepos.length > 0 ? Array.from(new Set(rawRepos)) : [DEFAULT_REPO];

    const parsedInterval = Number.parseInt(
      this.env.DEFAULT_INTERVAL_SEC || "120",
      10,
    );
    const intervalSec = Number.isFinite(parsedInterval)
      ? Math.max(this.minIntervalSec, Math.min(86400, parsedInterval))
      : 120;

    return {
      repos,
      interval_sec: intervalSec,
      full_calibration_sec: 3600,
      reconcile_limit: 5,
      api_host: HOST,
      max_subrequests_per_run: 35,
    };
  }

  private ensureDefaultConfig(): void {
    const sql = this.ctx.storage.sql;
    if (!getMeta(sql, "config")) {
      setMeta(sql, "config", JSON.stringify(this.defaultConfig()));
    }
    if (!getMeta(sql, "enabled")) {
      setMeta(
        sql,
        "enabled",
        this.env.AUTO_START === "1" && this.env.ADMIN_TOKEN?.trim() ? "1" : "0",
      );
    }
  }

  private loadConfig(): MonitorConfig {
    const raw = getMeta(this.ctx.storage.sql, "config");
    if (!raw) return this.defaultConfig();
    try {
      const parsed = JSON.parse(raw) as Partial<MonitorConfig>;
      const fallback = this.defaultConfig();
      return {
        repos:
          Array.isArray(parsed.repos) && parsed.repos.length > 0
            ? parsed.repos
            : fallback.repos,
        interval_sec:
          typeof parsed.interval_sec === "number"
            ? Math.max(this.minIntervalSec, parsed.interval_sec)
            : fallback.interval_sec,
        full_calibration_sec:
          typeof parsed.full_calibration_sec === "number"
            ? parsed.full_calibration_sec
            : fallback.full_calibration_sec,
        reconcile_limit:
          typeof parsed.reconcile_limit === "number"
            ? parsed.reconcile_limit
            : fallback.reconcile_limit,
        api_host: HOST,
        max_subrequests_per_run:
          typeof parsed.max_subrequests_per_run === "number"
            ? Math.min(40, Math.max(5, parsed.max_subrequests_per_run))
            : fallback.max_subrequests_per_run,
      };
    } catch {
      return this.defaultConfig();
    }
  }

  private isEnabled(): boolean {
    return getMeta(this.ctx.storage.sql, "enabled", "0") === "1";
  }

  async alarm(_alarmInfo?: AlarmInvocationInfo): Promise<void> {
    if (!this.isEnabled()) {
      setMeta(this.ctx.storage.sql, "next_alarm_at", 0);
      return;
    }
    await this.executeScan(Date.now());
  }

  async watchdog(nowMs = Date.now()): Promise<{
    action: "noop_stopped" | "healthy" | "recovered";
    next_alarm_at: number | null;
  }> {
    // A previously confirmed claim still needs its email during an upstream cooldown.
    await flushMail(this.ctx.storage.sql, this.env);
    if (!this.isEnabled()) {
      return { action: "noop_stopped", next_alarm_at: null };
    }

    const sql = this.ctx.storage.sql;
    const config = this.loadConfig();
    const cooldownUntil = getMetaNumber(sql, "cooldown_until", 0);
    const lastRunAt = getMetaNumber(sql, "last_run_at", 0);
    const currentAlarm = await this.ctx.storage.getAlarm();
    const staleThresholdMs = Math.max(config.interval_sec * 3, 300) * 1000;

    const alarmMissing = currentAlarm === null;
    const alarmPastDue =
      currentAlarm !== null && currentAlarm < nowMs - staleThresholdMs;
    const expectedActiveDeadline =
      Math.max(lastRunAt, cooldownUntil) + staleThresholdMs;
    const stalled =
      lastRunAt > 0 && nowMs > expectedActiveDeadline && currentAlarm === null;

    if (alarmMissing || alarmPastDue || stalled) {
      const target = Math.max(nowMs + 2000, cooldownUntil);
      await this.ctx.storage.setAlarm(target);
      setMeta(sql, "next_alarm_at", target);
      setMeta(sql, "last_recovery_at", nowMs);
      setMeta(
        sql,
        "recovery_count",
        getMetaNumber(sql, "recovery_count", 0) + 1,
      );
      return { action: "recovered", next_alarm_at: target };
    }

    setMeta(sql, "next_alarm_at", currentAlarm);
    return { action: "healthy", next_alarm_at: currentAlarm };
  }

  async executeScan(nowMs = Date.now()): Promise<ScanOutcome> {
    if (this.scanInFlight) {
      return this.scanInFlight;
    }
    const promise = this.runScanInternal(nowMs);
    this.scanInFlight = promise;
    try {
      return await promise;
    } finally {
      this.scanInFlight = null;
    }
  }

  private async runScanInternal(nowMs: number): Promise<ScanOutcome> {
    const sql = this.ctx.storage.sql;
    const config = this.loadConfig();
    const startWall = Date.now();
    await flushMail(sql, this.env);
    const cooldownUntil = getMetaNumber(sql, "cooldown_until", 0);

    if (cooldownUntil > nowMs) {
      if (this.isEnabled()) {
        await this.ctx.storage.setAlarm(cooldownUntil);
        setMeta(sql, "next_alarm_at", cooldownUntil);
      }
      return {
        status: "skipped_cooldown",
        changed: 0,
        subrequests: 0,
        duration_ms: Date.now() - startWall,
        last_api_latency_ms: null,
        next_alarm_at: this.isEnabled() ? cooldownUntil : null,
        pending_more_work: false,
      };
    }

    setMeta(sql, "scanning", "1");
    const client = new AtomGitClient({
      host: config.api_host,
      token: this.env.ATOMGIT_TOKEN,
      timeoutMs: 15000,
      maxSubrequests: config.max_subrequests_per_run,
    });

    let totalChanged = 0;
    let anyPendingMoreWork = false;
    let outcome: ScanOutcome | null = null;

    try {
      // Rotate priority even on failure or large backfills.
      const start = getMetaNumber(sql, "repoCursor", 0) % config.repos.length;
      if (config.repos.length > 1)
        setMeta(sql, "repoCursor", (start + 1) % config.repos.length);
      const order = [
        ...config.repos.slice(start),
        ...config.repos.slice(0, start),
      ];
      let partialError: unknown;
      // Unfinished claim checks must not be starved by backfills.
      if (this.claims.ready) await this.claims.tick(client, config.repos);
      for (const repo of order) {
        try {
          const repoRes = await this.scanRepo(client, repo, config, nowMs);
          totalChanged += repoRes.changed;
          if (repoRes.pendingMoreWork) anyPendingMoreWork = true;
        } catch (e) {
          if (
            !(e instanceof AtomGitError) ||
            [401, 403, 418, 429].includes(e.status ?? 0)
          )
            throw e;
          partialError = e;
        }
      }
      await notify(sql, this.env.NTFY_TOPIC);
      if (partialError) throw partialError;

      const durationMs = Date.now() - startWall;
      setMeta(sql, "consecutive_failures", 0);
      if (getMetaNumber(sql, "cooldown_until", 0) <= nowMs)
        setMeta(sql, "cooldown_until", 0);
      setMeta(sql, "last_error", "");
      setMeta(sql, "last_success_at", nowMs);
      setMeta(sql, "last_run_at", nowMs);
      setMeta(sql, "total_runs", getMetaNumber(sql, "total_runs", 0) + 1);
      setMeta(sql, "last_duration_ms", durationMs);
      if (client.lastLatencyMs !== null) {
        setMeta(sql, "last_api_latency_ms", client.lastLatencyMs);
      }
      setMeta(sql, "last_changed_count", totalChanged);

      outcome = {
        status: "ok",
        changed: totalChanged,
        subrequests: client.usedSubrequests,
        duration_ms: durationMs,
        last_api_latency_ms: client.lastLatencyMs,
        next_alarm_at: null,
        pending_more_work: anyPendingMoreWork,
      };
    } catch (err) {
      const failures = getMetaNumber(sql, "consecutive_failures", 0) + 1;
      const totalErrors = getMetaNumber(sql, "total_errors", 0) + 1;
      const baseBackoff = Math.min(
        3600,
        config.interval_sec * Math.pow(2, Math.min(failures, 6)),
      );

      let cooldownSec = baseBackoff;
      if (err instanceof AtomGitError) {
        if (err.status === 429 || err.status === 418) {
          cooldownSec = Math.max(900, baseBackoff, err.retryAfterSec);
        } else if (err.status === 401 || err.status === 403) {
          cooldownSec = Math.max(900, baseBackoff, err.retryAfterSec);
        } else {
          cooldownSec = Math.max(baseBackoff, err.retryAfterSec);
        }
      }

      const nextCooldownUntil = Math.max(
        getMetaNumber(sql, "cooldown_until", 0),
        Math.max(nowMs, Date.now()) + cooldownSec * 1000,
      );
      const sanitized = sanitizeErrorMessage(err);
      const durationMs = Date.now() - startWall;

      setMeta(sql, "consecutive_failures", failures);
      setMeta(sql, "total_errors", totalErrors);
      setMeta(sql, "cooldown_until", nextCooldownUntil);
      setMeta(sql, "last_error", sanitized);
      setMeta(sql, "last_run_at", nowMs);
      setMeta(sql, "total_runs", getMetaNumber(sql, "total_runs", 0) + 1);
      setMeta(sql, "last_duration_ms", durationMs);
      if (client.lastLatencyMs !== null) {
        setMeta(sql, "last_api_latency_ms", client.lastLatencyMs);
      }

      outcome = {
        status: "error",
        changed: totalChanged,
        subrequests: client.usedSubrequests,
        duration_ms: durationMs,
        last_api_latency_ms: client.lastLatencyMs,
        next_alarm_at: null,
        pending_more_work: anyPendingMoreWork,
        error: sanitized,
      };
    } finally {
      setMeta(sql, "scanning", "0");
      const effectiveCooldown = getMetaNumber(sql, "cooldown_until", 0);
      if (this.isEnabled()) {
        const finished = Math.max(nowMs, Date.now());
        let nextAt: number;
        if (effectiveCooldown > nowMs) {
          nextAt = effectiveCooldown;
        } else if (anyPendingMoreWork) {
          nextAt = finished + Math.min(config.interval_sec, 15) * 1000;
        } else {
          nextAt = finished + config.interval_sec * 1000;
        }
        await this.ctx.storage.setAlarm(nextAt);
        setMeta(sql, "next_alarm_at", nextAt);
        if (outcome) {
          outcome.next_alarm_at = nextAt;
        }
      } else {
        setMeta(sql, "next_alarm_at", 0);
      }
    }

    return outcome!;
  }

  private async scanRepo(
    client: AtomGitClient,
    repo: string,
    config: MonitorConfig,
    nowMs: number,
  ): Promise<{ changed: number; pendingMoreWork: boolean }> {
    const sql = this.ctx.storage.sql;
    const repoState = getRepoState(sql, repo);
    const calibrationDue =
      repoState.last_full_calibration_at === null ||
      nowMs - repoState.last_full_calibration_at >=
        config.full_calibration_sec * 1000;
    let needFullCalibration =
      !repoState.initialized || repoState.pending_more_work || calibrationDue;

    const knownRows = sql
      .exec<{
        number: string;
        fingerprint: string;
        observed_at: number;
        last_status: string;
      }>(
        "SELECT number, fingerprint, observed_at, last_status FROM monitor_snapshot WHERE repo = ?",
        repo,
      )
      .toArray();
    const knownMap = new Map<
      string,
      { fingerprint: string; observed_at: number; last_status: string }
    >();
    for (const r of knownRows) {
      knownMap.set(r.number, {
        fingerprint: r.fingerprint,
        observed_at: Number(r.observed_at),
        last_status: r.last_status,
      });
    }

    const openIssues: AtomGitIssue[] = [];
    const seenOpenNumbers = new Set<string>();
    const seenPageSignatures = new Set<string>();
    let allOpenPagesEnumerated = false;
    let pendingMoreWork = false;

    if (!client.hasBudget(1)) {
      return { changed: 0, pendingMoreWork: true };
    }

    const firstPage = await client.listIssuesPage(repo, 1, {
      state: "open",
      sort: "updated",
      direction: "desc",
      perPage: 100,
    });

    if (firstPage.length === 0) {
      allOpenPagesEnumerated = true;
    } else {
      const sig1 = firstPage.map((i) => String(i.number)).join(",");
      seenPageSignatures.add(sig1);
      for (const issue of firstPage) {
        const num = String(issue.number);
        seenOpenNumbers.add(num);
        openIssues.push(issue);
      }

      if (firstPage.length < 100) {
        allOpenPagesEnumerated = true;
      } else {
        const hasOverlap = firstPage.some((i) =>
          knownMap.has(String(i.number)),
        );
        if (!hasOverlap) {
          needFullCalibration = true;
        }
      }
    }

    if (needFullCalibration && !allOpenPagesEnumerated) {
      for (let page = 2; page <= 1000; page += 1) {
        if (!client.hasBudget(1)) {
          pendingMoreWork = true;
          break;
        }
        const items = await client.listIssuesPage(repo, page, {
          state: "open",
          sort: "updated",
          direction: "desc",
          perPage: 100,
        });
        if (items.length === 0) {
          allOpenPagesEnumerated = true;
          break;
        }
        const sig = items.map((i) => String(i.number)).join(",");
        if (seenPageSignatures.has(sig)) {
          throw new AtomGitError(
            `Repeated issue page ${page} for ${repo}`,
            "pagination",
          );
        }
        seenPageSignatures.add(sig);
        for (const issue of items) {
          const num = String(issue.number);
          if (seenOpenNumbers.has(num)) {
            throw new AtomGitError(
              `Duplicate issue #${num} across pages for ${repo}`,
              "pagination",
            );
          }
          seenOpenNumbers.add(num);
          openIssues.push(issue);
        }
        if (items.length < 100) {
          allOpenPagesEnumerated = true;
          break;
        }
      }
    }

    let changed = 0;
    let reconcileRemaining = config.reconcile_limit;

    for (const issue of openIssues) {
      if (!/^[A-Za-z0-9_-]+$/.test(String(issue.number))) continue;
      if (!isTaskIssue(issue)) {
        if (
          knownMap.has(String(issue.number)) &&
          knownMap.get(String(issue.number))?.last_status !== "non-intern"
        )
          this.markTerminalStatus(
            repo,
            String(issue.number),
            "non-intern",
            nowMs,
          );
        continue;
      }
      const n = String(issue.number);
      const fp = issueFingerprint(issue);
      const snap = knownMap.get(n);

      if (snap && snap.fingerprint === fp) {
        if (nowMs - snap.observed_at < config.full_calibration_sec * 1000) {
          continue;
        }
        if (reconcileRemaining <= 0) {
          continue;
        }
        reconcileRemaining -= 1;
      }

      if (!client.hasBudget(1)) {
        pendingMoreWork = true;
        break;
      }

      try {
        const refreshed = await this.refreshIssue(
          client,
          repo,
          issue,
          nowMs,
          !repoState.initialized,
          snap?.last_status ?? null,
        );
        if (refreshed) changed += 1;
      } catch (err) {
        if (err instanceof AtomGitError && err.kind === "budget_exceeded") {
          pendingMoreWork = true;
          break;
        }
        throw err;
      }
    }

    // Reconcile tracked open/active issues that disappeared from open pages (closed, missing 404, or relabeled).
    if (allOpenPagesEnumerated && !pendingMoreWork) {
      const activeRows = sql
        .exec<{ number: string; status: string }>(
          "SELECT number, status FROM tasks WHERE repo = ? AND status NOT IN ('closed', 'missing', 'non-intern')",
          repo,
        )
        .toArray();

      for (const row of activeRows) {
        if (seenOpenNumbers.has(row.number)) continue;
        if (!client.hasBudget(1)) {
          pendingMoreWork = true;
          break;
        }

        let fetchedIssue: AtomGitIssue;
        try {
          fetchedIssue = await client.getIssue(repo, row.number);
        } catch (err) {
          if (err instanceof AtomGitError && err.status === 404) {
            this.markTerminalStatus(repo, row.number, "missing", nowMs);
            continue;
          }
          if (err instanceof AtomGitError && err.kind === "budget_exceeded") {
            pendingMoreWork = true;
            break;
          }
          throw err;
        }

        if (!isTaskIssue(fetchedIssue)) {
          this.markTerminalStatus(repo, row.number, "non-intern", nowMs);
          continue;
        }

        if (!client.hasBudget(1)) {
          pendingMoreWork = true;
          break;
        }

        try {
          const snap = knownMap.get(row.number);
          const refreshed = await this.refreshIssue(
            client,
            repo,
            fetchedIssue,
            nowMs,
            !repoState.initialized,
            snap?.last_status ?? row.status,
          );
          if (refreshed) changed += 1;
        } catch (err) {
          if (err instanceof AtomGitError && err.kind === "budget_exceeded") {
            pendingMoreWork = true;
            break;
          }
          throw err;
        }
      }
    }

    const updatedState = {
      repo,
      initialized: repoState.initialized || !pendingMoreWork,
      last_ok_at: nowMs,
      last_full_calibration_at:
        needFullCalibration && !pendingMoreWork
          ? nowMs
          : repoState.last_full_calibration_at,
      pending_more_work: pendingMoreWork,
    };
    upsertRepoState(sql, updatedState);

    return { changed, pendingMoreWork };
  }

  private markTerminalStatus(
    repo: string,
    issueNumber: string,
    terminalStatus: "missing" | "non-intern",
    nowMs: number,
  ): void {
    const sql = this.ctx.storage.sql;
    const checkedIso = new Date(nowMs).toISOString();
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        "UPDATE tasks SET status = ?, checked_at = ? WHERE repo = ? AND number = ?",
        terminalStatus,
        checkedIso,
        repo,
        issueNumber,
      );
      sql.exec(
        "UPDATE monitor_snapshot SET last_status = ?, observed_at = ? WHERE repo = ? AND number = ?",
        terminalStatus,
        nowMs,
        repo,
        issueNumber,
      );
    });
  }

  private async refreshIssue(
    client: AtomGitClient,
    repo: string,
    issue: AtomGitIssue,
    nowMs: number,
    baseline: boolean,
    prevKnownStatus: string | null,
  ): Promise<boolean> {
    const n = String(issue.number);
    const comments = await client.listAllComments(repo, n);
    const classified = classifyIssue(issue, comments);
    const { events } = classified;
    const status =
      classified.status === "available" &&
      (issue.comments ?? issue.comments_count ?? 0) > comments.length
        ? "uncertain"
        : classified.status;
    const pts = extractPoints(issue);
    const labels = extractLabels(issue);
    const fp = issueFingerprint(issue);
    const title = issue.title ?? "";
    const url = `https://atomgit.com/${repo}/issues/${n}`;

    const firstOf = (kind: string): string | null => {
      const hit = events.find(([k]) => k === kind);
      return hit ? hit[1] : null;
    };

    const task: TaskRecord = {
      repo,
      number: n,
      title,
      points: pts,
      state: issue.state ?? "open",
      status,
      labels,
      url,
      created_at: issue.created_at ?? null,
      updated_at: issue.updated_at ?? null,
      first_attempt: firstOf("attempt"),
      first_reserved: firstOf("reserved"),
      first_approved: firstOf("approved"),
      done_at: firstOf("done"),
      events,
      comments_count:
        typeof issue.comments === "number"
          ? issue.comments
          : typeof issue.comments_count === "number"
            ? issue.comments_count
            : comments.length,
      checked_at: new Date(nowMs).toISOString(),
    };

    const prevStatusRow = this.ctx.storage.sql
      .exec<{ status: string }>(
        "SELECT status FROM tasks WHERE repo = ? AND number = ?",
        repo,
        n,
      )
      .toArray();
    const prevStatus =
      prevKnownStatus ??
      (prevStatusRow.length > 0 ? prevStatusRow[0]!.status : null);

    let eventKind: MonitorEventKind | null = null;
    if (prevStatus === null) {
      if (baseline) {
        if (status === "available" && pts !== null) {
          eventKind = "available-baseline";
        }
      } else {
        eventKind = "new-task";
      }
    } else if (prevStatus !== status) {
      eventKind = status === "available" ? "became-available" : "state-changed";
    }

    const eventId = commitTaskAndEvent(this.ctx.storage, {
      task,
      fingerprint: fp,
      observedAt: nowMs,
      event: eventKind ? { kind: eventKind, prevStatus } : null,
    });

    // Revalidate immediately before the rest of this page or the next repo.
    if (
      eventId !== null &&
      status === "available" &&
      (eventKind === "new-task" || eventKind === "became-available") &&
      this.claims.ready && this.claims.rule && !this.claims.claim &&
      client.hasBudget(4)
    ) {
      await this.claims.tick(client, this.loadConfig().repos);
    }
    return true;
  }

  getHealthResponse(nowMs = Date.now()): HealthResponse {
    const sql = this.ctx.storage.sql;
    const enabled = this.isEnabled();
    const scanning = getMeta(sql, "scanning", "0") === "1";
    const cooldownUntil = getMetaNumber(sql, "cooldown_until", 0);
    const lastSuccessAt = getMetaNumber(sql, "last_success_at", 0);
    const lastRunAt = getMetaNumber(sql, "last_run_at", 0);
    const nextAlarmAt = getMetaNumber(sql, "next_alarm_at", 0);
    const lastRecoveryAt = getMetaNumber(sql, "last_recovery_at", 0);
    const lastError = getMeta(sql, "last_error", "");
    const lastDurationRaw = getMeta(sql, "last_duration_ms", "");
    const lastApiLatencyRaw = getMeta(sql, "last_api_latency_ms", "");
    const latestEventRow = sql
      .exec<{ max_id: number }>(
        "SELECT COALESCE(MAX(id), 0) AS max_id FROM monitor_events",
      )
      .one();

    let status: HealthResponse["status"];
    if (!enabled) status = "stopped";
    else if (scanning) status = "scanning";
    else if (cooldownUntil > nowMs) status = "cooldown";
    else status = "running";

    return {
      status,
      enabled,
      last_success_at: toIsoOrNull(lastSuccessAt),
      last_run_at: toIsoOrNull(lastRunAt),
      next_alarm_at: toIsoOrNull(nextAlarmAt),
      cooldown_until: cooldownUntil > nowMs ? toIsoOrNull(cooldownUntil) : null,
      consecutive_failures: getMetaNumber(sql, "consecutive_failures", 0),
      total_errors: getMetaNumber(sql, "total_errors", 0),
      total_runs: getMetaNumber(sql, "total_runs", 0),
      recovery_count: getMetaNumber(sql, "recovery_count", 0),
      last_recovery_at: toIsoOrNull(lastRecoveryAt),
      last_error: lastError || null,
      last_duration_ms: lastDurationRaw ? Number(lastDurationRaw) : null,
      last_api_latency_ms: lastApiLatencyRaw ? Number(lastApiLatencyRaw) : null,
      last_changed_count: getMetaNumber(sql, "last_changed_count", 0),
      latest_event_id: Number(latestEventRow.max_id),
      token_configured: Boolean(this.env.ATOMGIT_TOKEN),
    };
  }

  getStatusResponse(nowMs = Date.now()): StatusResponse {
    const sql = this.ctx.storage.sql;
    const config = this.loadConfig();
    const health = this.getHealthResponse(nowMs);
    return {
      config,
      enabled: health.enabled,
      token_configured: Boolean(this.env.ATOMGIT_TOKEN),
      min_interval_sec: this.minIntervalSec,
      task_counts: getTaskCounts(sql),
      latest_event_id: health.latest_event_id,
      repos: config.repos.map((r) => getRepoState(sql, r)),
      health,
    };
  }

  private async updateConfig(body: unknown): Promise<MonitorConfig> {
    const current = this.loadConfig();
    const next = validateConfigPatch(
      current,
      body,
      this.minIntervalSec,
      Boolean(this.env.ATOMGIT_TOKEN),
    );

    setMeta(this.ctx.storage.sql, "config", JSON.stringify(next));

    if (this.isEnabled()) {
      const nowMs = Date.now();
      const cooldownUntil = getMetaNumber(
        this.ctx.storage.sql,
        "cooldown_until",
        0,
      );
      if (cooldownUntil <= nowMs) {
        const currentAlarm = await this.ctx.storage.getAlarm();
        const desiredLatest = nowMs + next.interval_sec * 1000;
        if (currentAlarm === null || currentAlarm > desiredLatest) {
          await this.ctx.storage.setAlarm(desiredLatest);
          setMeta(this.ctx.storage.sql, "next_alarm_at", desiredLatest);
        }
      }
    }

    return next;
  }

  private jsonResponse(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data, null, 2), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method.toUpperCase();

    try {
      if (path === "/mail-test" && method === "POST") {
        const result = await testMail(this.ctx.storage.sql, this.env);
        return this.jsonResponse(result, result.ok ? 200 : result.error === "wait_one_minute" ? 429 : 502);
      }
      if (path === "/panel" && method === "GET") {
        const sql = this.ctx.storage.sql;
        const cfg = this.loadConfig();
        return this.jsonResponse({
          ...this.getStatusResponse(),
          ...this.claims.info(),
          mail: mailStatus(sql, this.env),
          push: !this.env.NTFY_TOPIC
            ? "off"
            : !/^[\w-]{24,64}$/.test(this.env.NTFY_TOPIC)
              ? "invalid"
              : getMetaNumber(sql, "pushAfter", 0)
                ? "retry"
                : "on",
          tasks: queryTasks(sql, { status: "available", limit: 500 }).filter(
            (t) => cfg.repos.includes(t.repo) && REPOS.includes(t.repo),
          ),
          recent: sql
            .exec(
              "SELECT id,repo,number,title,points,kind,status,seen_at FROM monitor_events WHERE kind IN ('new-task','became-available') AND status='available' ORDER BY id DESC LIMIT 15",
            )
            .toArray(),
        });
      }
      if (
        method === "POST" &&
        ["/check", "/claim", "/arm", "/disarm", "/ack"].includes(path)
      ) {
        const sql = this.ctx.storage.sql;
        const client = new AtomGitClient({
          host: HOST,
          token: this.env.ATOMGIT_TOKEN,
        });
        if (path === "/disarm") this.claims.disarm();
        else if (path === "/ack")
          this.claims.clear((await request.json<{ id: string }>()).id);
        else {
          if (getMetaNumber(sql, "cooldown_until", 0) > Date.now())
            return this.jsonResponse({ error: "cooldown" }, 429);
          if (path === "/check")
            return this.jsonResponse({
              login: await this.claims.identity(client),
            });
          const input = await request.json<Record<string, unknown>>();
          if (path === "/arm") {
            if (typeof input.keyword !== "string")
              throw new ConfigValidationError("Invalid keyword");
            await this.claims.identity(client);
            this.claims.arm(input.keyword, Number(input.min));
          } else {
            const result = await this.claims.attempt(
              client,
              { repo: String(input.repo), number: String(input.number) },
              this.loadConfig().repos,
            );
            return this.jsonResponse(
              { result, ...this.claims.info() },
              result === "submitted" ? 200 : 409,
            );
          }
        }
        return this.jsonResponse(this.claims.info());
      }

      if (path === "/health" && method === "GET") {
        return this.jsonResponse(this.getHealthResponse());
      }

      if (path === "/status" && method === "GET") {
        return this.jsonResponse(this.getStatusResponse());
      }

      if (path === "/tasks" && method === "GET") {
        const repo = url.searchParams.get("repo") ?? undefined;
        const status = url.searchParams.get("status") ?? undefined;
        const minPtsRaw = url.searchParams.get("min_points");
        const limitRaw = url.searchParams.get("limit");
        const offsetRaw = url.searchParams.get("offset");
        const tasks = queryTasks(this.ctx.storage.sql, {
          repo,
          status,
          minPoints: minPtsRaw ? Number.parseInt(minPtsRaw, 10) : undefined,
          limit: limitRaw ? Number.parseInt(limitRaw, 10) : undefined,
          offset: offsetRaw ? Number.parseInt(offsetRaw, 10) : undefined,
        });
        return this.jsonResponse({ count: tasks.length, tasks });
      }

      if (path === "/events" && method === "GET") {
        const afterRaw = url.searchParams.get("after_id");
        const limitRaw = url.searchParams.get("limit");
        const repo = url.searchParams.get("repo") ?? undefined;
        const afterId = afterRaw ? Number.parseInt(afterRaw, 10) : 0;
        if (!Number.isFinite(afterId) || afterId < 0) {
          return this.jsonResponse({ error: "Invalid after_id" }, 400);
        }
        const events = queryEvents(this.ctx.storage.sql, {
          afterId,
          repo,
          limit: limitRaw ? Number.parseInt(limitRaw, 10) : undefined,
        });
        const nextCursor =
          events.length > 0 ? events[events.length - 1]!.id : afterId;
        return this.jsonResponse({
          after_id: afterId,
          next_cursor: nextCursor,
          count: events.length,
          events,
        });
      }

      if (path === "/stats" && method === "GET") {
        const since = url.searchParams.get("since");
        const repo = url.searchParams.get("repo");
        const stats = computeStats(this.ctx.storage.sql, { since, repo });
        return this.jsonResponse(stats);
      }

      if (path === "/export" && method === "GET") {
        const repo = url.searchParams.get("repo") ?? undefined;
        const afterRaw = url.searchParams.get("after_id");
        const afterId = afterRaw ? Number.parseInt(afterRaw, 10) : 0;
        const tasks = queryTasks(this.ctx.storage.sql, {
          repo,
          limit: 1000,
        });
        const events = queryEvents(this.ctx.storage.sql, {
          repo,
          afterId: Number.isFinite(afterId) && afterId >= 0 ? afterId : 0,
          limit: 1000,
        });
        const stats = computeStats(this.ctx.storage.sql, { repo });
        return this.jsonResponse({
          exported_at: new Date().toISOString(),
          status: this.getStatusResponse(),
          tasks,
          events,
          stats,
        });
      }

      if (path === "/config") {
        if (method === "GET") {
          return this.jsonResponse({
            config: this.loadConfig(),
            min_interval_sec: this.minIntervalSec,
            token_configured: Boolean(this.env.ATOMGIT_TOKEN),
          });
        }
        if (method === "POST" || method === "PUT" || method === "PATCH") {
          const body = await request.json();
          const updated = await this.updateConfig(body);
          return this.jsonResponse({
            ok: true,
            config: updated,
            min_interval_sec: this.minIntervalSec,
          });
        }
      }

      if (path === "/start" && method === "POST") {
        const nowMs = Date.now();
        setMeta(this.ctx.storage.sql, "enabled", "1");
        let runNow = url.searchParams.get("run_now") === "1";
        if (!runNow && request.headers.get("Content-Type")?.includes("json")) {
          try {
            const body = (await request.json()) as { run_now?: boolean };
            runNow = Boolean(body?.run_now);
          } catch {
            // Optional empty body
          }
        }
        if (runNow) {
          const scan = await this.executeScan(nowMs);
          return this.jsonResponse({
            ok: true,
            scan,
            health: this.getHealthResponse(Date.now()),
          });
        }
        const cooldownUntil = getMetaNumber(
          this.ctx.storage.sql,
          "cooldown_until",
          0,
        );
        const nextAt = Math.max(nowMs + 1000, cooldownUntil);
        await this.ctx.storage.setAlarm(nextAt);
        setMeta(this.ctx.storage.sql, "next_alarm_at", nextAt);
        return this.jsonResponse({
          ok: true,
          health: this.getHealthResponse(nowMs),
        });
      }

      if (path === "/stop" && method === "POST") {
        this.claims.disarm();
        setMeta(this.ctx.storage.sql, "enabled", "0");
        setMeta(this.ctx.storage.sql, "next_alarm_at", 0);
        await this.ctx.storage.deleteAlarm();
        return this.jsonResponse({
          ok: true,
          health: this.getHealthResponse(Date.now()),
        });
      }

      return this.jsonResponse({ error: "Not found" }, 404);
    } catch (err) {
      if (
        err instanceof AtomGitError &&
        ([401, 403, 418, 429].includes(err.status ?? 0) || err.retryAfterSec)
      ) {
        const sql = this.ctx.storage.sql;
        const until = Math.max(
          getMetaNumber(sql, "cooldown_until", 0),
          Date.now() + Math.max(900, err.retryAfterSec) * 1000,
        );
        setMeta(sql, "cooldown_until", until);
        setMeta(sql, "last_error", sanitizeErrorMessage(err));
        if (this.isEnabled()) {
          await this.ctx.storage.setAlarm(until);
          setMeta(sql, "next_alarm_at", until);
        }
      }
      const message = sanitizeErrorMessage(err);
      const isValidation =
        err instanceof ConfigValidationError ||
        err instanceof SyntaxError ||
        (err instanceof Error && message.includes("Invalid"));
      return this.jsonResponse({ error: message }, isValidation ? 400 : 500);
    }
  }
}
