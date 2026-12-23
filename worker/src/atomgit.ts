import type { AtomGitComment, AtomGitIssue } from "./types";

export type AtomGitErrorKind =
  | "http"
  | "network"
  | "timeout"
  | "invalid_json"
  | "pagination"
  | "read_only_violation"
  | "budget_exceeded";

export class AtomGitError extends Error {
  readonly kind: AtomGitErrorKind;
  readonly status: number | null;
  readonly retryAfterSec: number;

  constructor(
    message: string,
    kind: AtomGitErrorKind,
    status: number | null = null,
    retryAfterSec = 0,
  ) {
    super(message);
    this.name = "AtomGitError";
    this.kind = kind;
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

export function parseRetryAfter(
  value: string | null | undefined,
  nowMs = Date.now(),
): number {
  if (!value) return 0;
  const trimmed = value.trim();
  if (!trimmed) return 0;
  if (/^\d+$/.test(trimmed)) {
    return Math.max(0, Number.parseInt(trimmed, 10));
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return 0;
  return Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
}

export function repoIssuesPath(repo: string): string {
  const idx = repo.lastIndexOf("/");
  if (idx <= 0 || idx === repo.length - 1) {
    throw new Error(`Invalid repository format (expected owner/repo): ${repo}`);
  }
  const owner = repo.slice(0, idx);
  const name = repo.slice(idx + 1);
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues`;
}

export interface AtomGitClientOptions {
  host: string;
  token?: string;
  timeoutMs?: number;
  maxSubrequests?: number;
  fetchFn?: typeof fetch;
}

export class AtomGitClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly timeoutMs: number;
  private readonly maxSubrequests: number;
  private readonly fetchFn: typeof fetch;
  private subrequestCount = 0;
  private latestLatencyMs: number | null = null;

  constructor(options: AtomGitClientOptions) {
    if (options.host.replace(/\/+$/, "") !== "https://api.atomgit.com") {
      throw new Error("Invalid AtomGit API host");
    }
    this.baseUrl = "https://api.atomgit.com/api/v5";
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.maxSubrequests = options.maxSubrequests ?? 35;
    this.fetchFn =
      options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  get usedSubrequests(): number {
    return this.subrequestCount;
  }

  get remainingSubrequests(): number {
    return Math.max(0, this.maxSubrequests - this.subrequestCount);
  }

  get lastLatencyMs(): number | null {
    return this.latestLatencyMs;
  }

  hasBudget(needed = 1): boolean {
    return this.subrequestCount + needed <= this.maxSubrequests;
  }

  async getJson<T>(
    path: string,
    params?: Record<string, string | number>,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    if (method.toUpperCase() !== "GET" || body !== undefined) {
      throw new AtomGitError(
        "Read-only monitor cannot perform mutating HTTP requests",
        "read_only_violation",
      );
    }
    if (!this.hasBudget(1)) {
      throw new AtomGitError(
        `Subrequest budget exhausted (${this.maxSubrequests})`,
        "budget_exceeded",
      );
    }

    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [key, val] of Object.entries(params)) {
        url.searchParams.set(key, String(val));
      }
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "intern-radar-worker/0.1",
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort("timeout"), this.timeoutMs);
    const start = Date.now();
    this.subrequestCount += 1;

    try {
      const response = await this.fetchFn(url.toString(), {
        method: "GET",
        redirect: "manual",
        headers,
        signal: controller.signal,
      });
      this.latestLatencyMs = Date.now() - start;

      if (!response.ok) {
        const retrySec = parseRetryAfter(
          response.headers.get("Retry-After"),
          Date.now(),
        );
        throw new AtomGitError(
          `AtomGit HTTP ${response.status} on ${path}`,
          "http",
          response.status,
          retrySec,
        );
      }

      const text = await response.text();
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new AtomGitError(
          `Malformed JSON response from AtomGit on ${path}`,
          "invalid_json",
          response.status,
        );
      }
    } catch (err) {
      if (err instanceof AtomGitError) {
        throw err;
      }
      if (
        controller.signal.aborted ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        throw new AtomGitError(
          `AtomGit request timeout after ${this.timeoutMs}ms on ${path}`,
          "timeout",
        );
      }
      const message = "request failed";
      throw new AtomGitError(
        `AtomGit network error on ${path}: ${message}`,
        "network",
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async listIssuesPage(
    repo: string,
    page: number,
    options: {
      state?: "open" | "all" | "closed";
      sort?: "updated" | "created";
      direction?: "asc" | "desc";
      perPage?: number;
    } = {},
  ): Promise<AtomGitIssue[]> {
    const items = await this.getJson<unknown>(repoIssuesPath(repo), {
      state: options.state ?? "open",
      sort: options.sort ?? "updated",
      direction: options.direction ?? "desc",
      page,
      per_page: options.perPage ?? 100,
    });
    if (!Array.isArray(items)) {
      throw new AtomGitError(
        "Unexpected AtomGit issue list response (expected array)",
        "invalid_json",
      );
    }
    for (const item of items) {
      if (
        !item ||
        typeof item !== "object" ||
        (item as { number?: unknown }).number === undefined ||
        (item as { number?: unknown }).number === null
      ) {
        throw new AtomGitError(
          "Unexpected AtomGit issue item (missing number)",
          "invalid_json",
        );
      }
    }
    return items as AtomGitIssue[];
  }

  async getIssue(repo: string, issueNumber: string): Promise<AtomGitIssue> {
    const item = await this.getJson<unknown>(
      `${repoIssuesPath(repo)}/${encodeURIComponent(issueNumber)}`,
    );
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      (item as { number?: unknown }).number === undefined
    ) {
      throw new AtomGitError(
        `Unexpected AtomGit single-issue response for ${repo}#${issueNumber}`,
        "invalid_json",
      );
    }
    return item as AtomGitIssue;
  }

  async listAllComments(
    repo: string,
    issueNumber: string,
    maxPages = 20,
  ): Promise<AtomGitComment[]> {
    const commentsPath = `${repoIssuesPath(repo)}/${encodeURIComponent(issueNumber)}/comments`;
    const all: AtomGitComment[] = [];
    const seenPages = new Set<string>();

    for (let page = 1; page <= maxPages; page += 1) {
      const items = await this.getJson<unknown>(commentsPath, {
        page,
        per_page: 100,
      });
      if (!Array.isArray(items)) {
        throw new AtomGitError(
          `Unexpected AtomGit comments response for ${repo}#${issueNumber} (expected array)`,
          "invalid_json",
        );
      }
      if (items.length === 0) {
        return all;
      }
      const pageSig = items
        .map((c) => {
          const obj = c as {
            id?: unknown;
            created_at?: unknown;
            body?: unknown;
          };
          return String(obj.id ?? `${obj.created_at ?? ""}:${obj.body ?? ""}`);
        })
        .join("|");
      if (seenPages.has(pageSig)) {
        throw new AtomGitError(
          `AtomGit repeated comments page ${page} for ${repo}#${issueNumber}`,
          "pagination",
        );
      }
      seenPages.add(pageSig);
      if (items.some((c) => !c || typeof c.body !== "string")) {
        throw new AtomGitError("Invalid comment data", "invalid_json");
      }
      all.push(...(items as AtomGitComment[]));
      if (items.length < 100) {
        return all;
      }
    }

    throw new AtomGitError(
      `Comments pagination limit (${maxPages}) exceeded for ${repo}#${issueNumber}`,
      "pagination",
    );
  }
}
