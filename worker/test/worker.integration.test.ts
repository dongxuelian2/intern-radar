import {
  createExecutionContext,
  createScheduledController,
  env,
  evictDurableObject,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { setupNetwork } from "@msw/cloudflare";
import { http, HttpResponse } from "msw";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import worker from "../src/index";
import { commitTaskAndEvent } from "../src/db";
import { validateConfigPatch } from "../src/monitor-do";
import type {
  HealthResponse,
  MonitorConfig,
  MonitorEventRecord,
  StatsResponse,
  StatusResponse,
  TaskRecord,
} from "../src/types";

const ADMIN_TOKEN = "test-admin-secret-token";
const network = setupNetwork();

function makeIssue(
  number: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 1000 + number,
    number: String(number),
    state: "open",
    title: `【开源实习】测试任务 ${number}`,
    body: "【任务分值】 20分",
    html_url: `https://atomgit.com/openeuler/opensource-intern/issues/${number}`,
    labels: [{ name: "intern" }],
    created_at: "2026-12-01T00:00:00+08:00",
    updated_at: "2026-12-10T00:00:00+08:00",
    comments: 0,
    ...overrides,
  };
}

async function apiJson<T>(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; data: T }> {
  const headers = new Headers(init.headers);
  if (!headers.has("Authorization") && !headers.has("X-Admin-Token")) {
    headers.set("Authorization", `Bearer ${ADMIN_TOKEN}`);
  }
  const resp = await SELF.fetch(`https://worker.test${path}`, {
    ...init,
    headers,
  });
  const data = (await resp.json()) as T;
  return { status: resp.status, data };
}

function getSingletonStub() {
  return env.MONITOR_DO.get(env.MONITOR_DO.idFromName("intern-radar-singleton"));
}

describe("Intern Radar Worker integration", () => {
  beforeAll(() => {
    network.enable();
  });

  beforeEach(async () => {
    await reset();
  });

  afterEach(() => {
    network.resetHandlers();
  });

  afterAll(() => {
    network.disable();
  });

  it("enforces authentication on all management routes and never leaks secrets", async () => {
    for (const path of [
      "/health",
      "/status",
      "/tasks",
      "/events",
      "/stats",
      "/config",
      "/export",
    ]) {
      const noAuth = await SELF.fetch(`https://worker.test${path}`);
      expect(noAuth.status).toBe(401);
      const bodyText = await noAuth.text();
      expect(bodyText).not.toContain(ADMIN_TOKEN);

      const badAuth = await SELF.fetch(`https://worker.test${path}`, {
        headers: { Authorization: "Bearer wrong-token" },
      });
      expect(badAuth.status).toBe(401);
    }

    const xHeaderResp = await SELF.fetch("https://worker.test/health", {
      headers: { "X-Admin-Token": ADMIN_TOKEN },
    });
    expect(xHeaderResp.status).toBe(200);
    const health = (await xHeaderResp.json()) as HealthResponse;
    expect(health.status).toBe("stopped");
    expect(health.token_configured).toBe(false);
  });

  it("validates config interval, repos, and api_host strictly", async () => {
    const tooLow = await apiJson<{ error: string }>("/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ interval_sec: 30 }),
    });
    expect(tooLow.status).toBe(400);
    expect(tooLow.data.error).toContain("60");

    const badRepo = await apiJson<{ error: string }>("/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repos: ["not-a-repo"] }),
    });
    expect(badRepo.status).toBe(400);

    const badHost = await apiJson<{ error: string }>("/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_host: "http://api.atomgit.com" }),
    });
    expect(badHost.status).toBe(400);

    const okConfig = await apiJson<{
      ok: boolean;
      config: MonitorConfig;
    }>("/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repos: ["openeuler/opensource-intern", "src-openeuler/test-repo"],
        interval_sec: 60,
      }),
    });
    expect(okConfig.status).toBe(200);
    expect(okConfig.data.config.repos).toEqual([
      "openeuler/opensource-intern",
      "src-openeuler/test-repo",
    ]);
    expect(okConfig.data.config.interval_sec).toBe(60);

    // 30s interval allowed when ATOMGIT_TOKEN is configured
    const withToken = validateConfigPatch(
      okConfig.data.config,
      { interval_sec: 30 },
      30,
      true,
    );
    expect(withToken.interval_sec).toBe(30);
  });

  it("performs baseline scan, skips unchanged fingerprints, detects state changes, 404, relabeled non-intern, and exports JSON", async () => {
    let commentCalls = 0;
    let issuesPayload: Record<string, unknown>[] = [
      makeIssue(1),
      makeIssue(2, {
        labels: [{ name: "intern" }, { name: "intern-task-assign" }],
      }),
      makeIssue(3, { title: "Ordinary bug", labels: [{ name: "bug" }] }),
    ];
    let issue1Status = 200;
    let issue1SinglePayload: Record<string, unknown> = makeIssue(1);

    network.use(
      http.get(
        "https://api.atomgit.com/api/v5/repos/openeuler/opensource-intern/issues",
        () => HttpResponse.json(issuesPayload),
      ),
      http.get(
        "https://api.atomgit.com/api/v5/repos/openeuler/opensource-intern/issues/:num/comments",
        () => {
          commentCalls += 1;
          return HttpResponse.json([]);
        },
      ),
      http.get(
        "https://api.atomgit.com/api/v5/repos/openeuler/opensource-intern/issues/:num",
        ({ params }) => {
          if (params.num === "1") {
            return issue1Status === 404
              ? new HttpResponse("not found", { status: 404 })
              : HttpResponse.json(issue1SinglePayload);
          }
          return HttpResponse.json(makeIssue(Number(params.num)));
        },
      ),
    );

    // 1. Initial baseline
    const startRes = await apiJson<{
      ok: boolean;
      scan: { status: string; changed: number };
    }>("/start?run_now=1", { method: "POST" });
    expect(startRes.status).toBe(200);
    expect(startRes.data.scan.status).toBe("ok");
    expect(startRes.data.scan.changed).toBe(2);
    expect(commentCalls).toBe(2);

    const statusRes = await apiJson<StatusResponse>("/status");
    expect(statusRes.status).toBe(200);
    expect(statusRes.data.task_counts.total).toBe(2);
    expect(statusRes.data.task_counts.available).toBe(1);
    expect(statusRes.data.task_counts.reserved).toBe(1);

    const events1 = await apiJson<{
      events: MonitorEventRecord[];
      next_cursor: number;
    }>("/events?after_id=0");
    expect(events1.data.events.map((e) => [e.number, e.kind])).toEqual([
      ["1", "available-baseline"],
    ]);
    const cursor1 = events1.data.next_cursor;

    // 2. Second alarm run: issues unchanged -> 0 new comment requests!
    issuesPayload = [
      makeIssue(1),
      makeIssue(2, {
        labels: [{ name: "intern" }, { name: "intern-task-assign" }],
      }),
    ];
    const stub = getSingletonStub();
    const alarmRan = await runDurableObjectAlarm(stub);
    expect(alarmRan).toBe(true);
    expect(commentCalls).toBe(2);

    const events2 = await apiJson<{ events: MonitorEventRecord[] }>(
      `/events?after_id=${cursor1}`,
    );
    expect(events2.data.events).toHaveLength(0);

    // 3. Third run: issue 2 becomes available, issue 4 is new, issue 1 disappears and returns 404
    issuesPayload = [
      makeIssue(2, {
        labels: [{ name: "intern" }],
        updated_at: "2026-12-10T01:00:00+08:00",
      }),
      makeIssue(4, {
        title: "【开源实习】新任务",
        body: "【任务分值】 30分",
      }),
      makeIssue(5, {
        title: "【开源实习】将被移除标签",
        body: "【任务分值】 10分",
      }),
    ];
    issue1Status = 404;

    const alarmRan2 = await runDurableObjectAlarm(stub);
    expect(alarmRan2).toBe(true);

    // 4. Fourth run: issue 5 is relabeled non-intern and drops out of open intern filter
    issuesPayload = [
      makeIssue(2, {
        labels: [{ name: "intern" }],
        updated_at: "2026-12-10T01:00:00+08:00",
      }),
      makeIssue(4, {
        title: "【开源实习】新任务",
        body: "【任务分值】 30分",
      }),
    ];
    network.use(
      http.get(
        "https://api.atomgit.com/api/v5/repos/openeuler/opensource-intern/issues/5",
        () =>
          HttpResponse.json({
            number: "5",
            state: "open",
            title: "Ordinary issue",
            body: "none",
            labels: [],
            updated_at: "2026-12-10T02:00:00+08:00",
          }),
      ),
    );
    await runDurableObjectAlarm(stub);

    const events3 = await apiJson<{ events: MonitorEventRecord[] }>(
      `/events?after_id=${cursor1}`,
    );
    expect(events3.data.events.map((e) => [e.number, e.kind])).toEqual([
      ["2", "became-available"],
      ["4", "new-task"],
      ["5", "new-task"],
    ]);

    const tasksRes = await apiJson<{ tasks: TaskRecord[] }>("/tasks");
    const statusByNumber = Object.fromEntries(
      tasksRes.data.tasks.map((t) => [t.number, t.status]),
    );
    expect(statusByNumber).toEqual({
      "1": "missing",
      "2": "available",
      "4": "available",
      "5": "non-intern",
    });

    const statsRes = await apiJson<StatsResponse>("/stats");
    expect(statsRes.status).toBe(200);
    expect(statsRes.data.total_tasks).toBe(2);

    const exportRes = await apiJson<{
      tasks: TaskRecord[];
      events: MonitorEventRecord[];
    }>("/export");
    expect(exportRes.status).toBe(200);
    expect(exportRes.data.tasks).toHaveLength(4);
    expect(exportRes.data.events).toHaveLength(4);
  });

  it("throttles periodic reconciliation via reconcile_limit and chunks subrequest-limited scans across alarms", async () => {
    let commentCalls = 0;
    const sevenIssues = Array.from({ length: 7 }, (_, idx) =>
      makeIssue(idx + 1),
    );

    network.use(
      http.get(
        "https://api.atomgit.com/api/v5/repos/openeuler/opensource-intern/issues",
        () => HttpResponse.json(sevenIssues),
      ),
      http.get(
        "https://api.atomgit.com/api/v5/repos/openeuler/opensource-intern/issues/:num/comments",
        () => {
          commentCalls += 1;
          return HttpResponse.json([]);
        },
      ),
    );

    // Cap subrequests to 5 per run: 1 list + 4 comments = 5 -> hits budget and sets pending_more_work
    await apiJson("/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        max_subrequests_per_run: 5,
        reconcile_limit: 3,
      }),
    });

    const run1 = await apiJson<{
      scan: { status: string; changed: number; pending_more_work: boolean };
    }>("/start?run_now=1", { method: "POST" });
    expect(run1.data.scan.status).toBe("ok");
    expect(run1.data.scan.changed).toBe(4);
    expect(run1.data.scan.pending_more_work).toBe(true);

    // Next alarm finishes the remaining 3 issues
    const stub = getSingletonStub();
    const ran2 = await runDurableObjectAlarm(stub);
    expect(ran2).toBe(true);
    expect(commentCalls).toBe(7);

    // Raise subrequest budget and force stale observed_at (> 3600s) to verify reconcile_limit=3
    await apiJson("/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ max_subrequests_per_run: 35 }),
    });
    const staleRes = await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE monitor_snapshot SET observed_at = ?",
        Date.now() - 4000 * 1000,
      );
      return instance.executeScan(Date.now());
    });
    expect(staleRes.changed).toBe(3);
    expect(commentCalls).toBe(10);
  });

  it("prevents concurrent duplicate scans via single-flight and persists across DO eviction", async () => {
    let listCalls = 0;
    network.use(
      http.get(
        "https://api.atomgit.com/api/v5/repos/openeuler/opensource-intern/issues",
        async () => {
          listCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          return HttpResponse.json([makeIssue(10)]);
        },
      ),
      http.get(
        "https://api.atomgit.com/api/v5/repos/openeuler/opensource-intern/issues/10/comments",
        () => HttpResponse.json([]),
      ),
    );

    const stub = getSingletonStub();
    const [scanA, scanB] = await runInDurableObject(stub, async (instance) => {
      return Promise.all([
        instance.executeScan(Date.now()),
        instance.executeScan(Date.now()),
      ]);
    });
    expect(listCalls).toBe(1);
    expect(scanA).toEqual(scanB);

    // Evict DO in-memory instance to simulate deploy/restart
    await apiJson("/start", { method: "POST" });
    await evictDurableObject(stub);

    const afterEvictStatus = await apiJson<StatusResponse>("/status");
    expect(afterEvictStatus.data.enabled).toBe(true);
    expect(afterEvictStatus.data.task_counts.total).toBe(1);
    expect(afterEvictStatus.data.latest_event_id).toBe(1);

    await runDurableObjectAlarm(stub);
    const events = await apiJson<{ events: MonitorEventRecord[] }>(
      "/events?after_id=0",
    );
    expect(events.data.events).toHaveLength(1);
  });

  it("recovers missing or stale alarms via scheduled Cron watchdog and stops cleanly on /stop", async () => {
    network.use(
      http.get(
        "https://api.atomgit.com/api/v5/repos/openeuler/opensource-intern/issues",
        () => HttpResponse.json([]),
      ),
    );

    await apiJson("/start?run_now=1", { method: "POST" });
    const stub = getSingletonStub();

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAlarm();
    });

    const schedCtx = createExecutionContext();
    await worker.scheduled(
      createScheduledController({ cron: "*/15 * * * *" }),
      env,
      schedCtx,
    );
    await waitOnExecutionContext(schedCtx);

    const healthAfterRecovery = await apiJson<HealthResponse>("/health");
    expect(healthAfterRecovery.data.recovery_count).toBe(1);
    expect(healthAfterRecovery.data.next_alarm_at).not.toBeNull();

    const armed = await runInDurableObject(stub, async (_instance, state) => {
      return state.storage.getAlarm();
    });
    expect(armed).not.toBeNull();

    await apiJson("/stop", { method: "POST" });
    const healthStopped = await apiJson<HealthResponse>("/health");
    expect(healthStopped.data.status).toBe("stopped");
    expect(healthStopped.data.enabled).toBe(false);

    const schedCtx2 = createExecutionContext();
    await worker.scheduled(
      createScheduledController({ cron: "*/15 * * * *" }),
      env,
      schedCtx2,
    );
    await waitOnExecutionContext(schedCtx2);

    const armedAfterStop = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm(),
    );
    expect(armedAfterStop).toBeNull();
  });

  it("rolls back tasks, snapshots, and events atomically on transaction failure", async () => {
    const stub = getSingletonStub();
    await runInDurableObject(stub, async (_instance, state) => {
      expect(() =>
        commitTaskAndEvent(state.storage, {
          task: {
            repo: "openeuler/opensource-intern",
            number: "999",
            title: "rollback test",
            points: 10,
            state: "open",
            status: "available",
            labels: ["intern"],
            url: "https://atomgit.com/openeuler/opensource-intern/issues/999",
            created_at: "2026-12-10T00:00:00Z",
            updated_at: "2026-12-10T00:00:00Z",
            first_attempt: null,
            first_reserved: null,
            first_approved: null,
            done_at: null,
            events: [],
            comments_count: 0,
            checked_at: "2026-12-10T00:00:00Z",
          },
          fingerprint: "fp-999",
          observedAt: 1000,
          event: { kind: "new-task", prevStatus: null },
          failAfterTaskWriteForTest: true,
        }),
      ).toThrow("Injected transaction failure");

      const taskCount = state.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM tasks")
        .one().cnt;
      const snapCount = state.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM monitor_snapshot")
        .one().cnt;
      const evCount = state.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM monitor_events")
        .one().cnt;

      expect(taskCount).toBe(0);
      expect(snapCount).toBe(0);
      expect(evCount).toBe(0);
    });
  });

  it("persists HTTP 429 cooldown respecting Retry-After and skips upstream calls until cooldown expires", async () => {
    let upstreamHits = 0;
    network.use(
      http.get(
        "https://api.atomgit.com/api/v5/repos/openeuler/opensource-intern/issues",
        () => {
          upstreamHits += 1;
          return new HttpResponse("Too Many Requests", {
            status: 429,
            headers: { "Retry-After": "1800" },
          });
        },
      ),
    );

    const startRes = await apiJson<{
      ok: boolean;
      scan: { status: string };
      health: HealthResponse;
    }>("/start?run_now=1", { method: "POST" });
    expect(startRes.data.scan.status).toBe("error");
    expect(startRes.data.health.status).toBe("cooldown");
    expect(startRes.data.health.consecutive_failures).toBe(1);
    expect(startRes.data.health.cooldown_until).not.toBeNull();
    expect(upstreamHits).toBe(1);

    const cooldownMs = Date.parse(startRes.data.health.cooldown_until!);
    expect(cooldownMs - Date.now()).toBeGreaterThan(1700 * 1000);

    // Calling /start?run_now=1 again during cooldown must NOT call AtomGit
    const retryDuringCooldown = await apiJson<{ scan: { status: string } }>(
      "/start?run_now=1",
      { method: "POST" },
    );
    expect(retryDuringCooldown.data.scan.status).toBe("skipped_cooldown");
    expect(upstreamHits).toBe(1);

    // Watchdog during cooldown must keep cooldown alarm, not bypass it
    const stub = getSingletonStub();
    const watchdogRes = await runInDurableObject(stub, async (instance) => {
      return instance.watchdog(Date.now());
    });
    expect(watchdogRes.action).toBe("healthy");
    expect(watchdogRes.next_alarm_at).toBeGreaterThanOrEqual(cooldownMs - 1000);
  });
});
