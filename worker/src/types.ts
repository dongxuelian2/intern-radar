import type { MonitorDurableObject } from "./monitor-do";

export interface Env {
  MONITOR_DO: DurableObjectNamespace<MonitorDurableObject>;
  AUTO_START?: string;
  EXPECTED_LOGIN?: string;
  NTFY_TOPIC?: string;
  RESEND_API_KEY?: string;
  CLAIM_EMAIL?: string;
  ADMIN_TOKEN?: string;
  ATOMGIT_TOKEN?: string;
  DEFAULT_REPOS?: string;
  DEFAULT_INTERVAL_SEC?: string;
}

export type AtomGitLabel = string | { name?: string | null };

export interface AtomGitUser {
  login?: string | null;
}

export interface AtomGitIssue {
  id?: number | string;
  number: number | string;
  state?: string;
  title?: string | null;
  body?: string | null;
  html_url?: string | null;
  labels?: AtomGitLabel[] | null;
  created_at?: string | null;
  updated_at?: string | null;
  comments?: number | null;
  comments_count?: number | null;
  pull_request?: unknown;
  assignee?: unknown;
  assignees?: unknown;
}

export interface AtomGitComment {
  id?: number | string;
  body?: string | null;
  user?: AtomGitUser | null;
  created_at?: string | null;
}

export type TaskStatus =
  | "available"
  | "reserved"
  | "approved"
  | "review"
  | "uncertain"
  | "closed"
  | "missing"
  | "non-intern";

export type CommentEventKind =
  | "attempt"
  | "reserved"
  | "approved"
  | "done"
  | "released"
  | "rejected"
  | "occupied";

export type CommentEventTuple = [CommentEventKind, string];

export type MonitorEventKind =
  | "available-baseline"
  | "new-task"
  | "became-available"
  | "state-changed";

export interface MonitorConfig {
  repos: string[];
  interval_sec: number;
  full_calibration_sec: number;
  reconcile_limit: number;
  api_host: string;
  max_subrequests_per_run: number;
}

export interface TaskRecord {
  repo: string;
  number: string;
  title: string;
  points: number | null;
  state: string;
  status: TaskStatus;
  labels: string[];
  url: string;
  created_at: string | null;
  updated_at: string | null;
  first_attempt: string | null;
  first_reserved: string | null;
  first_approved: string | null;
  done_at: string | null;
  events: CommentEventTuple[];
  comments_count: number | null;
  checked_at: string;
}

export interface MonitorEventRecord {
  id: number;
  dedup_key: string;
  repo: string;
  number: string;
  kind: MonitorEventKind;
  prev_status: string | null;
  status: TaskStatus;
  points: number | null;
  title: string;
  url: string;
  created_at: string | null;
  seen_at: number;
}

export interface RepoRuntimeState {
  repo: string;
  initialized: boolean;
  last_ok_at: number | null;
  last_full_calibration_at: number | null;
  pending_more_work: boolean;
}

export interface HealthResponse {
  status: "running" | "stopped" | "cooldown" | "scanning";
  enabled: boolean;
  last_success_at: string | null;
  last_run_at: string | null;
  next_alarm_at: string | null;
  cooldown_until: string | null;
  consecutive_failures: number;
  total_errors: number;
  total_runs: number;
  recovery_count: number;
  last_recovery_at: string | null;
  last_error: string | null;
  last_duration_ms: number | null;
  last_api_latency_ms: number | null;
  last_changed_count: number;
  latest_event_id: number;
  token_configured: boolean;
}

export interface StatusResponse {
  config: MonitorConfig;
  enabled: boolean;
  token_configured: boolean;
  min_interval_sec: number;
  task_counts: {
    total: number;
    available: number;
    reserved: number;
    approved: number;
    review: number;
    uncertain: number;
    closed: number;
    missing: number;
    non_intern: number;
  };
  latest_event_id: number;
  repos: RepoRuntimeState[];
  health: HealthResponse;
}

export interface MetricSummary {
  count: number;
  mean_hours: number | null;
  median_hours: number | null;
}

export interface ReserveDistribution {
  n: number;
  le_10m: number;
  le_1h: number;
  le_24h: number;
  gt_24h: number;
  min_h: number | null;
  p25_h: number | null;
  median_h: number | null;
  p75_h: number | null;
  max_h: number | null;
  mean_h: number | null;
}

export interface PointsTierStats {
  tier: string;
  points: number | null;
  tasks: number;
  available: number;
  claimed: number;
  first_reserved: MetricSummary;
  first_approved: MetricSummary;
  first_attempt: MetricSummary;
  done: MetricSummary;
  reserve_distribution: ReserveDistribution;
}

export interface WeeklyStatsRow {
  week: string;
  tier: string;
  points: number | null;
  published_count: number;
  known_points_sum: number;
}

export interface StatsResponse {
  since: string | null;
  repo: string | null;
  total_tasks: number;
  tiers: PointsTierStats[];
  weekly: WeeklyStatsRow[];
}

export interface ScanOutcome {
  status: "ok" | "skipped_cooldown" | "stopped" | "error";
  changed: number;
  subrequests: number;
  duration_ms: number;
  last_api_latency_ms: number | null;
  next_alarm_at: number | null;
  pending_more_work: boolean;
  error?: string;
}
