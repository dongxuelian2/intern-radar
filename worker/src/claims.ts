import {
  AtomGitClient,
  AtomGitError,
  parseRetryAfter,
  repoIssuesPath,
} from "./atomgit";
import {
  classifyIssue,
  extractLabels,
  extractPoints,
  isInternshipIssue,
  parseIsoTimestamp,
} from "./classifier";
import { getMeta, getMetaNumber, setMeta } from "./db";
import { enqueueClaimMail, flushMail, mailEnabled } from "./mail";
import type { AtomGitComment, AtomGitIssue, Env } from "./types";

export const HOST = "https://api.atomgit.com";
export const REPOS = ["openeuler/llvm-project", "openeuler/opensource-intern"];
type Target = { repo: string; number: string };
type Rule = {
  keyword: string;
  min: number;
  since: number;
  cursor: number;
  login: string;
};
type Claim = Target & {
  id: string;
  title?: string;
  points?: number | null;
  login: string;
  sent: number;
  state:
    | "unknown"
    | "posted"
    | "reserved"
    | "approved"
    | "lost"
    | "rejected"
    | "failed";
  commentId?: string;
  detail?: string;
  before: string[];
};

export function taskUrl(t: Target) {
  return "https://atomgit.com/" + t.repo + "/issues/" + t.number;
}

export function isTaskIssue(i: AtomGitIssue) {
  return (
    !i.pull_request &&
    isInternshipIssue(i) &&
    !/测试任务说明|实习测试任务指南|任务列表|实习报名|开源共建任务池|操作系统安装指导手册/.test(
      i.title ?? "",
    )
  );
}

export function eligible(i: AtomGitIssue) {
  return i.state === "open" && isTaskIssue(i) && (extractPoints(i) ?? 0) > 0;
}

function titleMatches(title: string, keyword: string) {
  return keyword === "*" || title.toLowerCase().includes(keyword.toLowerCase());
}

export function matched(i: AtomGitIssue, rule: Rule) {
  return (
    eligible(i) &&
    extractLabels(i).includes("intern") &&
    !i.assignee &&
    (!i.assignees || (Array.isArray(i.assignees) && !i.assignees.length)) &&
    (extractPoints(i) ?? 0) >= rule.min &&
    titleMatches(i.title ?? "", rule.keyword)
  );
}

const loginOf = (c: AtomGitComment) => c.user?.login?.toLowerCase();
const isAttempt = (c: AtomGitComment) =>
  /^\/intern-assign$/i.test(c.body?.trim() ?? "");

function updateFromComments(c: Claim, comments: AtomGitComment[]) {
  const ordered = [...comments].sort(
    (a, b) =>
      (parseIsoTimestamp(a.created_at) ?? 0) -
      (parseIsoTimestamp(b.created_at) ?? 0) ||
      Number(isAttempt(b)) - Number(isAttempt(a)),
  );
  let found = false;
  for (const item of ordered) {
    if (c.before.includes(String(item.id))) continue;
    const time = parseIsoTimestamp(item.created_at);
    if (!time || time < c.sent - 60_000) continue;
    if (
      loginOf(item) === c.login &&
      isAttempt(item) &&
      item.id != null &&
      (!c.commentId || String(item.id) === c.commentId)
    ) {
      found = true;
      c.commentId = String(item.id);
      if (c.state === "unknown") c.state = "posted";
    }
    if (!found || loginOf(item) !== "openeuler-ci-bot") continue;
    const body = item.body?.trim() ?? "";
    if (
      /^\[?@([\w.-]+)(?=[\]\s,，])/.exec(body)?.[1]?.toLowerCase() !== c.login
    )
      continue;
    if (body.includes("成功领取该任务")) c.state = "approved";
    else if (body.includes("感谢您认领此任务")) c.state = "reserved";
    else if (c.state === "posted" && body.includes("已被他人认领"))
      c.state = "lost";
    else if (c.state === "posted" && body.includes("还未通过开源实习资格申请"))
      c.state = "rejected";
  }
}

export class Claims {
  private busy = false;
  constructor(
    private sql: SqlStorage,
    private env: Env,
  ) {}
  private read<T>(key: string): T | null {
    return JSON.parse(getMeta(this.sql, key, "null"));
  }
  private write(key: string, value: unknown) {
    setMeta(this.sql, key, JSON.stringify(value));
  }
  get claim() {
    return this.read<Claim>("claim");
  }
  get rule() {
    return this.read<Rule>("armed");
  }
  get expected() {
    return this.env.EXPECTED_LOGIN?.trim().toLowerCase();
  }
  get ready() {
    return Boolean(this.expected && this.env.ATOMGIT_TOKEN);
  }
  info() {
    const claim = this.claim;
    return {
      ready: this.ready,
      expected: this.expected,
      rule: this.rule,
      busy: this.busy,
      claim: claim && { ...claim, before: undefined, url: taskUrl(claim) },
      last: this.read<Claim>("lastClaim")?.state ?? null,
    };
  }
  private allowed() {
    return (
      this.ready &&
      getMeta(this.sql, "enabled") === "1" &&
      getMetaNumber(this.sql, "cooldown_until", 0) <= Date.now()
    );
  }
  disarm() {
    this.write("armed", null);
  }
  clear(id: string) {
    if (this.busy || !this.claim || this.claim.id !== id)
      throw Error("Invalid claim acknowledgement");
    this.disarm();
    this.write("lastClaim", this.claim);
    this.write("claim", null);
  }
  async identity(client: AtomGitClient) {
    if (!this.ready)
      throw Error(
        "Invalid configuration: set ATOMGIT_TOKEN and EXPECTED_LOGIN",
      );
    const user = await client.getJson<{ login?: string }>("/user");
    if (user?.login?.toLowerCase() !== this.expected)
      throw Error("Invalid AtomGit account: login mismatch");
    return this.expected!;
  }
  arm(keyword: string, min: number) {
    if (
      !this.allowed() ||
      this.claim ||
      this.busy ||
      !keyword.trim() ||
      keyword.length > 100 ||
      !Number.isInteger(min) ||
      min < 1 ||
      min > 100
    )
      throw Error("Invalid rule or unavailable monitor");
    const cursor = this.sql
      .exec<{ id: number }>(
        "SELECT COALESCE(MAX(id),0) AS id FROM monitor_events",
      )
      .one().id;
    this.write("armed", {
      keyword: keyword.trim(),
      min,
      since: Date.now(),
      cursor,
      login: this.expected,
    });
  }
  // A single durable intent covers both repositories. No exception after this write may trigger another POST.
  async attempt(
    client: AtomGitClient,
    t: Target,
    repos: string[],
    rule?: Rule,
  ) {
    if (
      !REPOS.includes(t.repo) ||
      !repos.includes(t.repo) ||
      !/^\d+$/.test(t.number)
    )
      throw Error("Invalid claim target");
    if (this.busy || this.claim || !this.allowed()) return "blocked";
    this.busy = true;
    try {
      const login = await this.identity(client);
      const issue = await client.getIssue(t.repo, t.number);
      if (
        String(issue.number) !== t.number ||
        !eligible(issue) ||
        (rule && !matched(issue, rule))
      )
        return "skip";
      const comments = await client.listAllComments(t.repo, t.number);
      if (
        classifyIssue(issue, comments).status !== "available" ||
        comments.some((c) => loginOf(c) === login && isAttempt(c)) ||
        (issue.comments ?? issue.comments_count ?? 0) > comments.length
      )
        return "skip";
      if (
        !this.allowed() ||
        this.claim ||
        (rule && this.rule?.since !== rule.since)
      )
        return "blocked";
      const c: Claim = {
        repo: t.repo,
        number: t.number,
        login,
        id: crypto.randomUUID(),
        title: issue.title?.slice(0, 160),
        points: extractPoints(issue),
        sent: Date.now(),
        state: "unknown",
        before: comments.map((x) => String(x.id)),
      };
      this.write("claim", c);
      if (!rule) this.disarm();
      try {
        const res = await fetch(
          HOST +
            "/api/v5" +
            repoIssuesPath(t.repo) +
            "/" +
            t.number +
            "/comments",
          {
            method: "POST",
            redirect: "manual",
            signal: AbortSignal.timeout(12000),
            headers: {
              Authorization: "Bearer " + this.env.ATOMGIT_TOKEN,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ body: "/intern-assign" }),
          },
        );
        if (!res.ok) {
          c.detail = "HTTP " + res.status;
          if ([400, 401, 403, 404, 422, 429].includes(res.status))
            c.state = "failed";
          this.write("claim", c);
          throw new AtomGitError(
            "Claim HTTP " + res.status,
            "http",
            res.status,
            parseRetryAfter(res.headers.get("Retry-After")),
          );
        }
        const posted = await res.json<{ id?: string | number }>();
        if (posted?.id != null) {
          c.commentId = String(posted.id);
          c.state = "posted";
          this.write("claim", c);
        }
      } catch (err) {
        if (err instanceof AtomGitError) throw err;
        // Timeout or truncated success response. Reconcile via GET, never resend.
      }
      if (client.hasBudget()) await this.recheck(client);
      // The first read can beat the bot. Only re-read comments, never retry a POST.
      const waiting = this.read<Claim>("claim");
      if (mailEnabled(this.env) && waiting && waiting.id === c.id &&
          (waiting.state === "posted" || waiting.state === "unknown") &&
          client.hasBudget() && this.allowed()) {
        await scheduler.wait(2000);
        if (this.allowed() && this.read<Claim>("claim")?.id === c.id) await this.recheck(client);
      }
      return "submitted";
    } finally {
      this.busy = false;
    }
  }
  private async recheck(client: AtomGitClient) {
    const c = this.claim;
    if (
      !c ||
      !["unknown", "posted", "reserved"].includes(c.state) ||
      c.login !== this.expected
    )
      return;
    let comments: AtomGitComment[];
    try {
      comments = await client.listAllComments(c.repo, c.number);
    } catch (e) {
      if (!(e instanceof AtomGitError) || e.status !== 404) throw e;
      if (this.claim?.id === c.id) {
        c.detail = "HTTP 404";
        c.state = "failed";
        this.write("claim", c);
        this.disarm();
      }
      return;
    }
    if (this.claim?.id !== c.id) return;
    const old = c.state;
    updateFromComments(c, comments);
    const justConfirmed = old !== "reserved" &&
      (c.state === "reserved" || c.state === "approved") && mailEnabled(this.env);
    if (justConfirmed) {
      enqueueClaimMail(this.sql, {
        ...c, url: taskUrl(c), approved: c.state === "approved",
      });
    }
    if (c.state !== old) this.write("claim", c);
    if (c.state === "lost" && this.rule) {
      this.write("lastClaim", c);
      this.write("claim", null);
    } else if (["approved", "reserved", "rejected"].includes(c.state))
      this.disarm();
    if (justConfirmed) await flushMail(this.sql, this.env);
  }
  async tick(client: AtomGitClient, repos: string[]) {
    if (!this.allowed() || this.busy) return;
    if (this.claim && client.hasBudget()) await this.recheck(client);
    const rule = this.rule;
    if (!rule || this.claim || rule.login !== this.expected || !this.allowed())
      return;
    const rows = this.sql
      .exec<{
        id: number;
        repo: string;
        number: string;
        kind: string;
        title: string;
        points: number;
        created_at: string;
      }>(
        "SELECT id,repo,number,kind,title,points,created_at FROM monitor_events WHERE id>? AND status='available' AND kind IN ('new-task','became-available') ORDER BY id LIMIT 50",
        rule.cursor,
      )
      .toArray();
    for (const t of rows) {
      if (this.rule?.since !== rule.since || !client.hasBudget(4)) break;
      if (
        REPOS.includes(t.repo) &&
        repos.includes(t.repo) &&
        t.points >= rule.min &&
        titleMatches(t.title, rule.keyword) &&
        (t.kind === "became-available" ||
          (parseIsoTimestamp(t.created_at) ?? 0) >= rule.since)
      ) {
        let result;
        try {
          result = await this.attempt(client, t, repos, rule);
        } catch (e) {
          if (!(e instanceof AtomGitError) || e.status !== 404 || this.claim)
            throw e;
          result = "skip";
        }
        if (result === "blocked" || this.rule?.since !== rule.since) break;
        if (result === "submitted") {
          this.write("armed", { ...rule, cursor: t.id });
          break;
        }
      }
      this.write("armed", { ...rule, cursor: t.id });
    }
  }
}
