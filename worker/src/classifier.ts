import type {
  AtomGitComment,
  AtomGitIssue,
  CommentEventKind,
  CommentEventTuple,
  TaskStatus,
} from "./types";

export const BOT = "openeuler-ci-bot";
export const DEFAULT_REPO = "openeuler/opensource-intern";
export const REVIEW_LABELS = new Set([
  "intern-task-rewiew",
  "intern-task-review",
  "intern-task-done",
  "intern-task-completed",
]);

const TZ_ISO_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const POINTS_TEXT_RE =
  /(?:任务分值|任务积分|任务分数|积分值|积分)(?:\s*[/／]\s*points?)?\s*[〗】\]：:]*\s*(?:\*\*)?\s*(\d{1,3})\s*分?/i;
const POINTS_LABEL_RE =
  /^(?:openatom|intern(?:-task)?|points?|score)[-_ ](\d{1,3})$/;
const MIGRATED_BOT_RE = /^\[?@[^\s\],]+(?:\]\([^)]+\))?\s*,/;
const RELEASE_RE =
  /用户已经放弃此任务|任务(?:已|被|已被)?释放|重新开放认领|取消认领成功|成功取消认领/;
const DONE_RE = /已获得\s*\d+\s*积分/;
const ATTEMPT_RE = /^\/intern-assign$/i;

/**
 * Parse an ISO 8601 timestamp with an explicit timezone into epoch milliseconds.
 * Rejects timezone-naive strings to match Python radar.parse().
 */
export function parseIsoTimestamp(
  value: string | null | undefined,
): number | null {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!TZ_ISO_RE.test(trimmed)) return null;
  const normalized = trimmed.includes(" ")
    ? trimmed.replace(" ", "T")
    : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Parse a --since / since filter supporting YYYY-MM-DD (UTC midnight) or timezone-aware ISO 8601.
 */
export function parseSinceTimestamp(
  value: string | null | undefined,
): number | null {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (DATE_ONLY_RE.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T00:00:00Z`);
    if (!Number.isFinite(ms)) {
      throw new Error(`Invalid since date: ${value}`);
    }
    return ms;
  }
  const parsed = parseIsoTimestamp(trimmed);
  if (parsed === null) {
    throw new Error(
      `Invalid since timestamp (use YYYY-MM-DD or ISO 8601 with timezone): ${value}`,
    );
  }
  return parsed;
}

/**
 * Extract normalized lowercase trimmed label names from an AtomGit issue.
 */
export function extractLabels(issue: Pick<AtomGitIssue, "labels">): string[] {
  const seen = new Set<string>();
  const raw = issue.labels ?? [];
  for (const item of raw) {
    const name =
      typeof item === "object" && item !== null ? (item.name ?? "") : item;
    const normalized = String(name ?? "")
      .trim()
      .toLowerCase();
    seen.add(normalized);
  }
  return Array.from(seen).sort();
}

/**
 * Extract task points from body, title, or labels, matching radar.points().
 */
export function extractPoints(
  issue: Pick<AtomGitIssue, "body" | "title" | "labels">,
): number | null {
  for (const source of [issue.body ?? "", issue.title ?? ""]) {
    const match = POINTS_TEXT_RE.exec(source);
    if (match && match[1] !== undefined) {
      return Number.parseInt(match[1], 10);
    }
  }
  for (const label of extractLabels(issue)) {
    const match = POINTS_LABEL_RE.exec(label);
    if (match && match[1] !== undefined) {
      return Number.parseInt(match[1], 10);
    }
  }
  return null;
}

/**
 * Determine whether an issue is an openEuler internship task, matching radar.internship().
 */
export function isInternshipIssue(
  issue: Pick<AtomGitIssue, "labels" | "title">,
): boolean {
  const ls = extractLabels(issue);
  if (ls.includes("intern")) return true;
  if (ls.some((x) => x.startsWith("intern-task-"))) return true;
  return (issue.title ?? "").includes("开源实习");
}

/**
 * Classify an AtomGit internship issue and extract chronological lifecycle events.
 * Ported 1:1 from radar.classify().
 */
export function classifyIssue(
  issue: AtomGitIssue,
  comments: AtomGitComment[],
): { status: TaskStatus; events: CommentEventTuple[] } {
  const sortedComments = [...comments].sort((a, b) => {
    const ta = parseIsoTimestamp(a.created_at) ?? Number.NEGATIVE_INFINITY;
    const tb = parseIsoTimestamp(b.created_at) ?? Number.NEGATIVE_INFINITY;
    return ta - tb;
  });

  const events: CommentEventTuple[] = [];
  const pending = new Set<string>();
  for (const c of sortedComments) {
    const body = (c.body ?? "").trim();
    const user = c.user ?? null;
    const login =
      user && typeof user === "object" && typeof user.login === "string"
        ? user.login
        : "";
    const createdAt = c.created_at ?? null;
    if (!createdAt || parseIsoTimestamp(createdAt) === null) {
      if (ATTEMPT_RE.test(body) || login.toLowerCase() === BOT)
        pending.add("?");
      continue;
    }

    const isNativeBot = login.toLowerCase() === BOT;
    const isMigratedBot = !user && MIGRATED_BOT_RE.test(body);

    if (isNativeBot || isMigratedBot) {
      if (body.includes("感谢您认领此任务")) {
        events.push(["reserved", createdAt]);
      } else if (body.includes("成功领取该任务")) {
        events.push(["approved", createdAt]);
      } else if (DONE_RE.test(body)) {
        events.push(["done", createdAt]);
      } else if (RELEASE_RE.test(body)) {
        if (isNativeBot || issue.state !== "open") {
          pending.clear();
          events.push(["released", createdAt]);
        }
      } else if (isNativeBot && body.includes("还未通过开源实习资格申请")) {
        const name = /^\[?@([\w.-]+)(?=[\]\s,，])/.exec(body)?.[1];
        if (name) pending.delete(name.toLowerCase());
        events.push(["rejected", createdAt]);
      } else if (isNativeBot && body.includes("已被他人认领")) {
        events.push(["occupied", createdAt]);
      }
    } else if (ATTEMPT_RE.test(body)) {
      pending.add(login.toLowerCase() || "?");
      events.push(["attempt", createdAt]);
    }
  }

  const ls = extractLabels(issue);
  const labelSet = new Set(ls);

  let lastNonAttemptOrReject: CommentEventKind | null = null;
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const kind = events[idx]![0];
    if (kind !== "attempt" && kind !== "rejected") {
      lastNonAttemptOrReject = kind;
      break;
    }
  }

  const pendingAttempt = pending.size > 0;

  let status: TaskStatus;
  if (issue.state !== "open") {
    status = "closed";
  } else if (ls.some((l) => REVIEW_LABELS.has(l))) {
    status = "review";
  } else if (labelSet.has("intern-task-assigned")) {
    status = "approved";
  } else if (labelSet.has("intern-task-assign")) {
    status = "reserved";
  } else if (
    lastNonAttemptOrReject === "reserved" ||
    lastNonAttemptOrReject === "approved" ||
    lastNonAttemptOrReject === "done" ||
    lastNonAttemptOrReject === "occupied"
  ) {
    status = "uncertain";
  } else if (ls.some((l) => l.startsWith("intern-task-"))) {
    status = "uncertain";
  } else if (!pendingAttempt) {
    status = "available";
  } else {
    status = "uncertain";
  }

  return { status, events };
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = canonicalizeValue(obj[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministic issue fingerprint matching monitor.py fingerprint().
 */
export function issueFingerprint(issue: AtomGitIssue): string {
  return JSON.stringify(
    canonicalizeValue([
      issue.updated_at ?? null,
      issue.state ?? null,
      extractLabels(issue),
      issue.comments ?? null,
      issue.comments_count ?? null,
      issue.assignee ?? null,
      issue.assignees ?? null,
      issue.title ?? null,
      issue.body ?? null,
    ]),
  );
}
