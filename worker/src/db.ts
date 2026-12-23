import { parseIsoTimestamp, parseSinceTimestamp } from "./classifier";
import type {
  CommentEventTuple,
  MetricSummary,
  MonitorEventKind,
  MonitorEventRecord,
  PointsTierStats,
  RepoRuntimeState,
  ReserveDistribution,
  StatsResponse,
  TaskRecord,
  TaskStatus,
  WeeklyStatsRow,
} from "./types";

export const SCHEMA_VERSION = 2;

export function runMigrations(sql: SqlStorage, nowMs = Date.now()): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);

  const applied = new Set<number>();
  for (const row of sql.exec<{ version: number }>(
    "SELECT version FROM schema_migrations",
  )) {
    applied.add(Number(row.version));
  }

  if (!applied.has(1)) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        repo TEXT NOT NULL,
        number TEXT NOT NULL,
        title TEXT NOT NULL,
        points INTEGER,
        state TEXT NOT NULL,
        status TEXT NOT NULL,
        labels_json TEXT NOT NULL,
        url TEXT NOT NULL,
        created_at TEXT,
        updated_at TEXT,
        first_attempt TEXT,
        first_reserved TEXT,
        first_approved TEXT,
        done_at TEXT,
        events_json TEXT NOT NULL,
        comments_count INTEGER,
        checked_at TEXT NOT NULL,
        PRIMARY KEY (repo, number)
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_status_points ON tasks(status, points);
      CREATE INDEX IF NOT EXISTS idx_tasks_repo_status ON tasks(repo, status);

      CREATE TABLE IF NOT EXISTS monitor_snapshot (
        repo TEXT NOT NULL,
        number TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        last_status TEXT NOT NULL,
        PRIMARY KEY (repo, number)
      );

      CREATE TABLE IF NOT EXISTS monitor_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dedup_key TEXT NOT NULL UNIQUE,
        repo TEXT NOT NULL,
        number TEXT NOT NULL,
        kind TEXT NOT NULL,
        prev_status TEXT,
        status TEXT NOT NULL,
        points INTEGER,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        created_at TEXT,
        seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_repo_id ON monitor_events(repo, id);

      CREATE TABLE IF NOT EXISTS repo_state (
        repo TEXT PRIMARY KEY,
        initialized INTEGER NOT NULL DEFAULT 0,
        last_ok_at INTEGER,
        last_full_calibration_at INTEGER,
        pending_more_work INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS monitor_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    sql.exec(
      "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)",
      1,
      nowMs,
    );
  }
  if (!applied.has(2)) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS claim_mail (
        id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        created INTEGER NOT NULL,
        due INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
    `);
    sql.exec("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (2, ?)", nowMs);
  }
}

export function getMeta(
  sql: SqlStorage,
  key: string,
  fallback = "",
): string {
  const rows = sql
    .exec<{ value: string }>("SELECT value FROM monitor_meta WHERE key = ?", key)
    .toArray();
  return rows.length > 0 ? rows[0]!.value : fallback;
}

export function getMetaNumber(
  sql: SqlStorage,
  key: string,
  fallback = 0,
): number {
  const raw = getMeta(sql, key, "");
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function setMeta(
  sql: SqlStorage,
  key: string,
  value: string | number | boolean,
): void {
  sql.exec(
    "INSERT OR REPLACE INTO monitor_meta (key, value) VALUES (?, ?)",
    key,
    String(value),
  );
}

export function buildEventDedupKey(params: {
  repo: string;
  number: string;
  kind: MonitorEventKind;
  prevStatus: string | null;
  status: TaskStatus;
  fingerprint: string;
}): string {
  if (params.kind === "available-baseline" || params.kind === "new-task") {
    return `${params.repo}#${params.number}:${params.kind}`;
  }
  return `${params.repo}#${params.number}:${params.kind}:${params.prevStatus ?? "none"}->${params.status}:${params.fingerprint}`;
}

export interface CommitTaskParams {
  task: TaskRecord;
  fingerprint: string;
  observedAt: number;
  event: {
    kind: MonitorEventKind;
    prevStatus: string | null;
  } | null;
  failAfterTaskWriteForTest?: boolean;
}

/**
 * Atomically persist task row, snapshot row, and optional deduplicated monitor event
 * within a single SQLite transaction.
 */
export function commitTaskAndEvent(
  storage: DurableObjectStorage,
  params: CommitTaskParams,
): number | null {
  const sql = storage.sql;
  const { task, fingerprint, observedAt, event, failAfterTaskWriteForTest } =
    params;

  return storage.transactionSync(() => {
    sql.exec(
      `INSERT OR REPLACE INTO tasks (
        repo, number, title, points, state, status, labels_json, url,
        created_at, updated_at, first_attempt, first_reserved, first_approved,
        done_at, events_json, comments_count, checked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      task.repo,
      task.number,
      task.title,
      task.points,
      task.state,
      task.status,
      JSON.stringify(task.labels),
      task.url,
      task.created_at,
      task.updated_at,
      task.first_attempt,
      task.first_reserved,
      task.first_approved,
      task.done_at,
      JSON.stringify(task.events),
      task.comments_count,
      task.checked_at,
    );

    if (failAfterTaskWriteForTest) {
      throw new Error("Injected transaction failure after task write");
    }

    sql.exec(
      `INSERT OR REPLACE INTO monitor_snapshot (
        repo, number, fingerprint, observed_at, last_status
      ) VALUES (?, ?, ?, ?, ?)`,
      task.repo,
      task.number,
      fingerprint,
      observedAt,
      task.status,
    );

    if (!event) return null;

    const dedupKey = buildEventDedupKey({
      repo: task.repo,
      number: task.number,
      kind: event.kind,
      prevStatus: event.prevStatus,
      status: task.status,
      fingerprint,
    });

    const existing = sql
      .exec<{ id: number }>(
        "SELECT id FROM monitor_events WHERE dedup_key = ?",
        dedupKey,
      )
      .toArray();
    if (existing.length > 0) {
      return null;
    }

    sql.exec(
      `INSERT INTO monitor_events (
        dedup_key, repo, number, kind, prev_status, status, points,
        title, url, created_at, seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      dedupKey,
      task.repo,
      task.number,
      event.kind,
      event.prevStatus,
      task.status,
      task.points,
      task.title,
      task.url,
      task.created_at,
      observedAt,
    );

    const row = sql
      .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
      .one();
    return Number(row.id);
  });
}

export function getRepoState(
  sql: SqlStorage,
  repo: string,
): RepoRuntimeState {
  const rows = sql
    .exec<{
      repo: string;
      initialized: number;
      last_ok_at: number | null;
      last_full_calibration_at: number | null;
      pending_more_work: number;
    }>("SELECT * FROM repo_state WHERE repo = ?", repo)
    .toArray();
  if (rows.length === 0) {
    return {
      repo,
      initialized: false,
      last_ok_at: null,
      last_full_calibration_at: null,
      pending_more_work: false,
    };
  }
  const r = rows[0]!;
  return {
    repo: r.repo,
    initialized: r.initialized === 1,
    last_ok_at: r.last_ok_at,
    last_full_calibration_at: r.last_full_calibration_at,
    pending_more_work: r.pending_more_work === 1,
  };
}

export function upsertRepoState(
  sql: SqlStorage,
  state: RepoRuntimeState,
): void {
  sql.exec(
    `INSERT OR REPLACE INTO repo_state (
      repo, initialized, last_ok_at, last_full_calibration_at, pending_more_work
    ) VALUES (?, ?, ?, ?, ?)`,
    state.repo,
    state.initialized ? 1 : 0,
    state.last_ok_at,
    state.last_full_calibration_at,
    state.pending_more_work ? 1 : 0,
  );
}

interface RawTaskDbRow {
  [key: string]: SqlStorageValue;
  repo: string;
  number: string;
  title: string;
  points: number | null;
  state: string;
  status: string;
  labels_json: string;
  url: string;
  created_at: string | null;
  updated_at: string | null;
  first_attempt: string | null;
  first_reserved: string | null;
  first_approved: string | null;
  done_at: string | null;
  events_json: string;
  comments_count: number | null;
  checked_at: string;
}

function mapTaskRow(r: RawTaskDbRow): TaskRecord {
  return {
    repo: r.repo,
    number: r.number,
    title: r.title,
    points: r.points === null ? null : Number(r.points),
    state: r.state,
    status: r.status as TaskStatus,
    labels: JSON.parse(r.labels_json) as string[],
    url: r.url,
    created_at: r.created_at,
    updated_at: r.updated_at,
    first_attempt: r.first_attempt,
    first_reserved: r.first_reserved,
    first_approved: r.first_approved,
    done_at: r.done_at,
    events: JSON.parse(r.events_json) as CommentEventTuple[],
    comments_count:
      r.comments_count === null ? null : Number(r.comments_count),
    checked_at: r.checked_at,
  };
}

export function queryTasks(
  sql: SqlStorage,
  options: {
    repo?: string;
    status?: string;
    minPoints?: number;
    limit?: number;
    offset?: number;
  } = {},
): TaskRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (options.repo) {
    clauses.push("repo = ?");
    params.push(options.repo);
  }
  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.minPoints !== undefined && options.minPoints > 0) {
    clauses.push("points >= ?");
    params.push(options.minPoints);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  const offset = Math.max(options.offset ?? 0, 0);

  const query = `SELECT * FROM tasks ${where} ORDER BY COALESCE(points, -1) DESC, COALESCE(created_at, '') DESC, CAST(number AS INTEGER) DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  return sql
    .exec<RawTaskDbRow>(query, ...params)
    .toArray()
    .map(mapTaskRow);
}

export function queryEvents(
  sql: SqlStorage,
  options: { afterId?: number; repo?: string; limit?: number } = {},
): MonitorEventRecord[] {
  const afterId = Math.max(options.afterId ?? 0, 0);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  const clauses = ["id > ?"];
  const params: unknown[] = [afterId];
  if (options.repo) {
    clauses.push("repo = ?");
    params.push(options.repo);
  }
  params.push(limit);

  return sql
    .exec<{
      id: number;
      dedup_key: string;
      repo: string;
      number: string;
      kind: string;
      prev_status: string | null;
      status: string;
      points: number | null;
      title: string;
      url: string;
      created_at: string | null;
      seen_at: number;
    }>(
      `SELECT * FROM monitor_events WHERE ${clauses.join(" AND ")} ORDER BY id ASC LIMIT ?`,
      ...params,
    )
    .toArray()
    .map((r) => ({
      id: Number(r.id),
      dedup_key: r.dedup_key,
      repo: r.repo,
      number: r.number,
      kind: r.kind as MonitorEventKind,
      prev_status: r.prev_status,
      status: r.status as TaskStatus,
      points: r.points === null ? null : Number(r.points),
      title: r.title,
      url: r.url,
      created_at: r.created_at,
      seen_at: Number(r.seen_at),
    }));
}

export function getTaskCounts(sql: SqlStorage): {
  total: number;
  available: number;
  reserved: number;
  approved: number;
  review: number;
  uncertain: number;
  closed: number;
  missing: number;
  non_intern: number;
} {
  const counts = {
    total: 0,
    available: 0,
    reserved: 0,
    approved: 0,
    review: 0,
    uncertain: 0,
    closed: 0,
    missing: 0,
    non_intern: 0,
  };
  for (const row of sql.exec<{ status: string; cnt: number }>(
    "SELECT status, COUNT(*) AS cnt FROM tasks GROUP BY status",
  )) {
    const n = Number(row.cnt);
    counts.total += n;
    if (row.status === "available") counts.available = n;
    else if (row.status === "reserved") counts.reserved = n;
    else if (row.status === "approved") counts.approved = n;
    else if (row.status === "review") counts.review = n;
    else if (row.status === "uncertain") counts.uncertain = n;
    else if (row.status === "closed") counts.closed = n;
    else if (row.status === "missing") counts.missing = n;
    else if (row.status === "non-intern") counts.non_intern = n;
  }
  return counts;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function mean(vals: number[]): number | null {
  if (vals.length === 0) return null;
  let sum = 0;
  for (const v of vals) sum += v;
  return sum / vals.length;
}

function median(sortedVals: number[]): number | null {
  const n = sortedVals.length;
  if (n === 0) return null;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) return sortedVals[mid]!;
  return (sortedVals[mid - 1]! + sortedVals[mid]!) / 2;
}

function pct(sortedVals: number[], q: number): number | null {
  const n = sortedVals.length;
  if (n === 0) return null;
  if (n === 1) return sortedVals[0]!;
  const pos = q * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, n - 1);
  const frac = pos - lo;
  return sortedVals[lo]! + (sortedVals[hi]! - sortedVals[lo]!) * frac;
}

function hourDeltas(
  rows: TaskRecord[],
  field: "first_attempt" | "first_reserved" | "first_approved" | "done_at",
): number[] {
  const vals: number[] = [];
  for (const r of rows) {
    const a = parseIsoTimestamp(r.created_at);
    const b = parseIsoTimestamp(r[field]);
    if (a !== null && b !== null && b >= a) {
      vals.push((b - a) / 3600000);
    }
  }
  vals.sort((x, y) => x - y);
  return vals;
}

function summarizeMetric(vals: number[]): MetricSummary {
  const m = mean(vals);
  const med = median(vals);
  return {
    count: vals.length,
    mean_hours: m === null ? null : round2(m),
    median_hours: med === null ? null : round2(med),
  };
}

function summarizeReserveDist(vals: number[]): ReserveDistribution {
  const n = vals.length;
  if (n === 0) {
    return {
      n: 0,
      le_10m: 0,
      le_1h: 0,
      le_24h: 0,
      gt_24h: 0,
      min_h: null,
      p25_h: null,
      median_h: null,
      p75_h: null,
      max_h: null,
      mean_h: null,
    };
  }
  const m = mean(vals)!;
  const med = median(vals)!;
  const p25 = pct(vals, 0.25)!;
  const p75 = pct(vals, 0.75)!;
  return {
    n,
    le_10m: vals.filter((v) => v <= 10 / 60).length,
    le_1h: vals.filter((v) => v <= 1.0).length,
    le_24h: vals.filter((v) => v <= 24.0).length,
    gt_24h: vals.filter((v) => v > 24.0).length,
    min_h: round2(vals[0]!),
    p25_h: round2(p25),
    median_h: round2(med),
    p75_h: round2(p75),
    max_h: round2(vals[n - 1]!),
    mean_h: round2(m),
  };
}

function isoWeekUtc(ms: number): string {
  const d = new Date(ms);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function computeStats(
  sql: SqlStorage,
  options: { since?: string | null; repo?: string | null } = {},
): StatsResponse {
  const cutoff = options.since ? parseSinceTimestamp(options.since) : null;
  const rows = sql
    .exec<RawTaskDbRow>(
      options.repo
        ? "SELECT * FROM tasks WHERE repo = ?"
        : "SELECT * FROM tasks",
      ...(options.repo ? [options.repo] : []),
    )
    .toArray()
    .map(mapTaskRow)
    .filter((r) => {
      if (r.status === "missing" || r.status === "non-intern") return false;
      if (cutoff === null) return true;
      const createdMs = parseIsoTimestamp(r.created_at);
      return createdMs !== null && createdMs >= cutoff;
    });

  const groups = new Map<number | null, TaskRecord[]>();
  for (const r of rows) {
    const arr = groups.get(r.points) ?? [];
    arr.push(r);
    groups.set(r.points, arr);
  }

  const tierEntries: Array<[string, number | null, TaskRecord[]]> = Array.from(
    groups.entries(),
  )
    .sort((a, b) => {
      if (a[0] === null && b[0] === null) return 0;
      if (a[0] === null) return 1;
      if (b[0] === null) return -1;
      return a[0] - b[0];
    })
    .map(([pts, groupRows]) => [
      pts === null ? "unknown" : String(pts),
      pts,
      groupRows,
    ]);

  const knownRows = rows.filter((r) => r.points !== null);
  if (knownRows.length > 0) {
    tierEntries.push(["ALL", null, knownRows]);
  }

  const tiers: PointsTierStats[] = tierEntries.map(([tier, pts, groupRows]) => {
    const reservedVals = hourDeltas(groupRows, "first_reserved");
    return {
      tier,
      points: pts,
      tasks: groupRows.length,
      available: groupRows.filter((r) => r.status === "available").length,
      claimed: groupRows.filter(
        (r) => Boolean(r.first_reserved) || Boolean(r.first_approved),
      ).length,
      first_reserved: summarizeMetric(reservedVals),
      first_approved: summarizeMetric(hourDeltas(groupRows, "first_approved")),
      first_attempt: summarizeMetric(hourDeltas(groupRows, "first_attempt")),
      done: summarizeMetric(hourDeltas(groupRows, "done_at")),
      reserve_distribution: summarizeReserveDist(reservedVals),
    };
  });

  const weeklyMap = new Map<
    string,
    { week: string; points: number | null; count: number; sum: number }
  >();
  for (const r of rows) {
    const createdMs = parseIsoTimestamp(r.created_at);
    if (createdMs === null) continue;
    const week = isoWeekUtc(createdMs);
    const key = `${week}|${r.points ?? "unknown"}`;
    const cur = weeklyMap.get(key) ?? {
      week,
      points: r.points,
      count: 0,
      sum: 0,
    };
    cur.count += 1;
    cur.sum += r.points ?? 0;
    weeklyMap.set(key, cur);
  }

  const weekly: WeeklyStatsRow[] = Array.from(weeklyMap.values())
    .sort((a, b) => {
      if (a.week !== b.week) return a.week.localeCompare(b.week);
      return (a.points ?? 0) - (b.points ?? 0);
    })
    .map((w) => ({
      week: w.week,
      tier: w.points === null ? "unknown" : String(w.points),
      points: w.points,
      published_count: w.count,
      known_points_sum: w.sum,
    }));

  return {
    since: options.since ?? null,
    repo: options.repo ?? null,
    total_tasks: rows.length,
    tiers,
    weekly,
  };
}
