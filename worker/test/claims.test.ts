import { env, reset, runInDurableObject, SELF } from "cloudflare:test";
import { setupNetwork } from "@msw/cloudflare";
import { http, HttpResponse } from "msw";
import { beforeAll, afterAll, beforeEach, afterEach, expect, it } from "vitest";
import { Claims, HOST, REPOS } from "../src/claims";
import { AtomGitClient } from "../src/atomgit";
import { classifyIssue, extractPoints } from "../src/classifier";
import { setMeta } from "../src/db";
import { notify } from "../src/notify";
import { flushMail, mailStatus, testMail } from "../src/mail";
import type { AtomGitComment, AtomGitIssue } from "../src/types";

const net = setupNetwork();
const token = "fake-test-user-token";
const config = { ...env, EXPECTED_LOGIN: "test-2026", ATOMGIT_TOKEN: token };
const repo = REPOS[0]!;
const base = HOST + "/api/v5";
const target = { repo, number: "7" };
const url = base + "/repos/" + repo + "/issues";
const user = "test-2026",
  bot = "openeuler-ci-bot";
const issue = (number: string): AtomGitIssue => ({
  number,
  title: "【开源实习】编译器 " + number,
  body: "〖任务分值/Points〗 20",
  state: "open",
  labels: ["intern"],
  created_at: new Date().toISOString(),
});
const comment = (id: number, login: string, body: string) => ({
  id,
  user: { login },
  body,
  created_at: new Date().toISOString(),
});
const client = () => new AtomGitClient({ host: HOST, token });
const stub = () =>
  env.MONITOR_DO.get(env.MONITOR_DO.idFromName("intern-radar-singleton"));
const req = (path: string, data?: unknown) =>
  SELF.fetch("https://worker.test" + path, {
    method: data ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + env.ADMIN_TOKEN,
      "Content-Type": "application/json",
    },
    body: data ? JSON.stringify(data) : undefined,
  }).then(async (response) => {
    await response.text();
    return response;
  });
let posts: string[], list: AtomGitIssue[], cs: AtomGitComment[];
beforeAll(() => net.enable());
afterAll(() => net.disable());
afterEach(() => net.resetHandlers());
beforeEach(async () => {
  await reset();
  posts = [];
  list = [];
  cs = [];
  net.use(
    http.get(base + "/user", ({ request }) =>
      request.headers.get("Authorization") === "Bearer " + token
        ? HttpResponse.json({ login: user })
        : new HttpResponse(null, { status: 401 }),
    ),
    http.get(url, () => HttpResponse.json(list)),
    http.get(url + "/:n", ({ params }) =>
      HttpResponse.json(issue(String(params.n))),
    ),
    http.get(url + "/:n/comments", () => HttpResponse.json(cs)),
    http.post(url + "/:n/comments", async ({ params, request }) => {
      if (
        request.headers.get("Authorization") !== "Bearer " + token ||
        ((await request.json()) as { body: string }).body !== "/intern-assign"
      )
        return new HttpResponse(null, { status: 403 });
      posts.push(String(params.n));
      return HttpResponse.json({ id: 81 });
    }),
  );
});
function inStore<T>(fn: (a: Claims, sql: SqlStorage) => Promise<T>) {
  return runInDurableObject(stub(), async (_, state) => {
    const sql = state.storage.sql;
    setMeta(sql, "enabled", 1);
    return fn(new Claims(sql, config), sql);
  });
}
it("only serves a static shell without authentication", async () => {
  const shell = await SELF.fetch("https://worker.test/");
  expect(shell.headers.get("Content-Security-Policy")).toContain(
    "frame-ancestors 'none'",
  );
  expect(await shell.text()).not.toContain(env.ADMIN_TOKEN);
  for (const path of ["panel", "claim", "arm", "ack", "check", "disarm", "mail-test"])
    expect((await SELF.fetch("https://worker.test/" + path)).status).toBe(401);
  expect(
    (await req("/config", { api_host: "https://example.com" })).status,
  ).toBe(400);
  expect((await req("/config", { repos: ["../x"] })).status).toBe(400);
});
const mailEnv = { ...config, CLAIM_EMAIL: "me@example.org", RESEND_API_KEY: "test-sending-key" };
const mailEndpoint = "https://api.resend.com/emails";

it("emails only the first confirmed reservation for this user, including same-second replies", async () => {
  const sent: string[] = [];
  net.use(http.post(mailEndpoint, async ({ request }) => {
    sent.push(await request.text());
    return HttpResponse.json({ id: "mail-1" });
  }));
  await inStore(async (a, sql) => {
    await a.attempt(client(), target, REPOS);
    const b = new Claims(sql, mailEnv);
    const own = comment(81, user, "/intern-assign");
    const reply = (id: number, name: string, body: string) =>
      ({ ...comment(id, name, body), created_at: own.created_at });
    cs = [reply(82, bot, "@other , 感谢您认领此任务"), reply(83, "stranger", "@" + user + " , 成功领取该任务"), own];
    await b.tick(client(), REPOS);
    expect(sent).toHaveLength(0);
    cs.unshift(reply(84, bot, "[@" + user + "](https://atomgit.com/" + user + ") , 感谢您认领此任务"));
    await b.tick(client(), REPOS);
    expect(b.claim?.state).toBe("reserved");
    cs.push(comment(85, bot, "@" + user + " , 恭喜您已成功领取该任务"));
    await new Claims(sql, mailEnv).tick(client(), REPOS);
    expect(b.claim?.state).toBe("approved");
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toMatchObject({
      to: [mailEnv.CLAIM_EMAIL], subject: expect.stringContaining("占位"),
      text: expect.stringContaining("https://atomgit.com/" + repo + "/issues/7"),
    });
    for (const word of ["20 分", "编译器", "导师"]) expect(sent[0]).toContain(word);
    for (const value of [token, mailEnv.RESEND_API_KEY, env.ADMIN_TOKEN]) expect(sent[0]).not.toContain(value);
    expect(mailStatus(sql, mailEnv).pending).toBe(false);
  });
});

it("retries only email after a timeout, even after clearing the claim", async () => {
  const keys: string[] = [];
  const payloads: string[] = [];
  net.use(http.post(mailEndpoint, async ({ request }) => {
    keys.push(request.headers.get("Idempotency-Key")!);
    payloads.push(await request.text());
    if (keys.length === 1) return HttpResponse.error();
    return HttpResponse.json({ id: "mail-2" });
  }));
  await inStore(async (a, sql) => {
    await a.attempt(client(), target, REPOS);
    cs = [comment(81, user, "/intern-assign"), comment(82, bot, "@" + user + " , 成功领取该任务")];
    const b = new Claims(sql, mailEnv);
    await b.tick(client(), REPOS);
    expect(b.claim?.state).toBe("approved");
    expect(mailStatus(sql, mailEnv)).toMatchObject({ pending: true, error: "network" });
    b.clear(b.claim!.id);
    await flushMail(sql, mailEnv);
    expect(keys).toHaveLength(1);
    sql.exec("UPDATE claim_mail SET due=0");
    await Promise.all([flushMail(sql, mailEnv), flushMail(sql, mailEnv)]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^intern-radar\//);
    expect(keys[0]).toBe(keys[1]);
    expect(payloads[0]).toBe(payloads[1]);
    expect(mailStatus(sql, mailEnv).pending).toBe(false);
  });
  expect(posts).toEqual(["7"]);
});

it("quickly rechecks a delayed bot reply, with no second claim", async () => {
  let reads = 0, mails = 0;
  net.use(
    http.get(url + "/7/comments", () => {
      reads++;
      if (reads === 1) return HttpResponse.json([]);
      if (reads === 2) cs.push(comment(81, user, "/intern-assign"));
      if (reads === 3) cs.push(comment(82, bot, "@" + user + " , 感谢您认领此任务"));
      return HttpResponse.json(cs);
    }),
    http.post(mailEndpoint, () => {
      mails++;
      return HttpResponse.json({ id: "quick" });
    }),
  );
  await inStore(async (_, sql) => {
    const a = new Claims(sql, mailEnv);
    await a.attempt(client(), target, REPOS);
    expect(a.claim?.state).toBe("reserved");
  });
  expect(mails).toBe(1);
  expect(posts).toEqual(["7"]);
}, 10000);

it("limits authenticated mail tests to a fixed recipient and leaves rules untouched", async () => {
  const sent: string[] = [];
  net.use(http.post(mailEndpoint, async ({ request }) => {
    sent.push(await request.text());
    return HttpResponse.json({ id: "test" });
  }));
  expect((await SELF.fetch("https://worker.test/mail-test", { method: "POST" })).status).toBe(401);
  await inStore(async (a, sql) => {
    a.arm("*", 1);
    const rule = a.rule;
    expect(await testMail(sql, mailEnv)).toEqual({ ok: true });
    expect(await testMail(sql, mailEnv)).toEqual({ error: "wait_one_minute" });
    expect(a.rule).toEqual(rule);
    expect(a.claim).toBeNull();
  });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("【测试】");
  expect(posts).toEqual([]);
});
it("recognizes bilingual points and keeps concurrent claimants distinct", () => {
  expect(extractPoints(issue("1"))).toBe(20);
  const cs = [
    comment(1, "a", "/intern-assign"),
    comment(2, "b", "/intern-assign"),
    comment(3, bot, "@b , 还未通过开源实习资格申请"),
  ];
  expect(classifyIssue(issue("1"), cs).status).toBe("uncertain");
  expect(classifyIssue(issue("1"), cs.slice(1)).status).toBe("available");
});
it("filters setup guides even if tagged and previously tracked", async () => {
  list = [issue("136")];
  await req("/config", { repos: [repo] });
  await req("/start?run_now=1", {});
  list[0]!.title = "【开源实习】openEuler 操作系统安装指导手册";
  await req("/start?run_now=1", {});
  const panel = await SELF.fetch("https://worker.test/panel", {
    headers: { Authorization: "Bearer " + env.ADMIN_TOKEN },
  });
  expect((await panel.json<{ tasks: unknown[] }>()).tasks).toEqual([]);
  net.use(http.get(url + "/136", () => HttpResponse.json(list[0])));
  await inStore(async (a) => {
    expect(await a.attempt(client(), { repo, number: "136" }, REPOS)).toBe("skip");
  });
  expect(posts).toEqual([]);
});
it("checks a wildcard match before scanning the next issue, once only", async () => {
  await req("/config", { repos: [repo] });
  await req("/start?run_now=1", {});
  const observed: string[][] = [];
  net.use(
    http.get(base + "/user", () => HttpResponse.json({ login: user })),
    http.get(url + "/8/comments", () => {
      observed.push([...posts]);
      return HttpResponse.json([]);
    }),
  );
  await runInDurableObject(stub(), async (instance, state) => {
    const claims = new Claims(state.storage.sql, config);
    Object.assign(instance, { claims });
    claims.arm("*", 1);
    list = [issue("7"), issue("8")];
    expect((await instance.executeScan(Date.now())).status).toBe("ok");
    expect(claims.claim?.state).toBe("posted");
  });
  expect(observed).toEqual([["7"]]);
  expect(posts).toEqual(["7"]);
});
it("blocks mismatched login, unrelated repos and stale claims", async () => {
  await inStore(async (a, sql) => {
    const wrong = new Claims(sql, { ...config, EXPECTED_LOGIN: "other" });
    await expect(wrong.attempt(client(), target, REPOS)).rejects.toThrow(
      "mismatch",
    );
    await expect(
      a.attempt(client(), { ...target, repo: "other/repo" }, REPOS),
    ).rejects.toThrow("target");
    cs = [comment(1, "other", "/intern-assign")];
    expect(await a.attempt(client(), target, REPOS)).toBe("skip");
  });
  expect(posts).toEqual([]);
});
it("sends once across simultaneous actions, rechecks only own bot reply and survives reconstruction", async () => {
  await inStore(async (a, sql) => {
    await Promise.all([
      a.attempt(client(), target, REPOS),
      a.attempt(client(), target, REPOS),
    ]);
    expect(a.claim?.state).toBe("posted");
    const b = new Claims(sql, config);
    expect(await b.attempt(client(), { repo, number: "8" }, REPOS)).toBe(
      "blocked",
    );
    cs = [
      comment(81, user, "/intern-assign"),
      comment(82, bot, "@someone-else , 已被他人认领"),
    ];
    await b.tick(client(), REPOS);
    expect(b.claim?.state).toBe("posted");
    cs.push(
      comment(
        83,
        bot,
        "[@test-2026](https://atomgit.com/test-2026) , 感谢您认领此任务",
      ),
    );
    await b.tick(client(), REPOS);
    expect(b.claim?.state).toBe("reserved");
    expect(() => b.clear("stale")).toThrow("Invalid");
    b.clear(b.claim!.id);
    expect(b.claim).toBeNull();
  });
  expect(posts).toEqual(["7"]);
});
it("holds unknown POST across ticks then recovers via comments without a retry", async () => {
  net.use(
    http.post(url + "/:n/comments", () => {
      posts.push("7");
      return HttpResponse.error();
    }),
  );
  await inStore(async (a, sql) => {
    await a.attempt(client(), target, REPOS);
    const b = new Claims(sql, config);
    await b.tick(client(), REPOS);
    expect(b.claim?.state).toBe("unknown");
    expect(await b.attempt(client(), { repo, number: "8" }, REPOS)).toBe(
      "blocked",
    );
    cs = [
      comment(90, user, "/intern-assign"),
      comment(91, bot, "@test-2026 , 成功领取该任务"),
    ];
    await b.tick(client(), REPOS);
    expect(b.claim?.state).toBe("approved");
  });
  expect(posts).toEqual(["7"]);
});
it("skips baseline and a raced issue then takes only the next new matching issue", async () => {
  list = [issue("1")];
  await req("/config", { repos: [repo] });
  await req("/start?run_now=1", {});
  await inStore(async (a) => {
    a.arm("编译", 10);
  });
  list.push(issue("2"), issue("3"), issue("4"));
  net.use(
    http.get(url + "/2", () =>
      HttpResponse.json({
        ...issue("2"),
        labels: ["intern", "intern-task-assign"],
      }),
    ),
  );
  await req("/start?run_now=1", {});
  await inStore(async (a) => {
    await a.tick(client(), REPOS);
    await a.tick(client(), REPOS);
  });
  expect(posts).toEqual(["3"]);
});
it("does not replay baseline notifications or repeat delivered events", async () => {
  let pushes = 0;
  net.use(
    http.post("https://ntfy.sh/", () => {
      pushes++;
      return HttpResponse.json({});
    }),
  );
  const topic = "t".repeat(30);
  list = [issue("1")];
  await req("/config", { repos: [repo] });
  await req("/start?run_now=1", {});
  await inStore(async (_, sql) => notify(sql, topic));
  expect(pushes).toBe(0);
  list.push(issue("2"));
  await req("/start?run_now=1", {});
  await inStore(async (_, sql) => {
    await notify(sql, topic);
    await notify(sql, topic);
  });
  expect(pushes).toBe(1);
});
it("gives the second repository priority after a first repository exhausts the budget", async () => {
  let other = 0;
  list = Array.from({ length: 10 }, (_, i) => issue(String(1 + i)));
  net.use(
    http.get(base + "/repos/" + REPOS[1] + "/issues", () => {
      other++;
      return HttpResponse.json([]);
    }),
  );
  await req("/config", { repos: REPOS, max_subrequests_per_run: 5 });
  await req("/start?run_now=1", {});
  await req("/start?run_now=1", {});
  expect(other).toBe(1);
});
it("continues only on a bot-confirmed loss and stops on a reservation", async () => {
  await req("/config", { repos: [repo] });
  await req("/start?run_now=1", {});
  await inStore(async (a) => {
    a.arm("编译", 10);
  });
  list = [issue("7"), issue("8")];
  await req("/start?run_now=1", {});
  await inStore(async (a) => {
    await a.tick(client(), REPOS);
  });
  expect(posts).toEqual(["7"]);
  cs = [
    comment(81, user, "/intern-assign"),
    comment(82, bot, "@test-2026 , 已被他人认领"),
  ];
  net.use(
    http.get(url + "/8/comments", () =>
      HttpResponse.json(
        posts.length < 2
          ? []
          : [
              comment(81, user, "/intern-assign"),
              comment(83, bot, "@test-2026 , 感谢您认领此任务"),
            ],
      ),
    ),
  );
  await inStore(async (a) => {
    await a.tick(client(), REPOS);
    expect(a.claim?.state).toBe("reserved");
    expect(a.rule).toBeNull();
  });
  expect(posts).toEqual(["7", "8"]);
});
it("does not select a historical issue on first scan or automatically take assigned issues", async () => {
  await req("/config", { repos: [repo] });
  await req("/start", {});
  await inStore(async (a) => {
    a.arm("编译", 10);
  });
  list = [issue("7")];
  await req("/start?run_now=1", {});
  list.push(
    { ...issue("8"), created_at: "2020-01-01T00:00:00Z" },
    { ...issue("9"), assignee: { login: "other" } },
  );
  net.use(
    http.get(url + "/9", () =>
      HttpResponse.json({ ...issue("9"), assignee: { login: "other" } }),
    ),
  );
  await req("/start?run_now=1", {});
  await inStore(async (a) => {
    await a.tick(client(), REPOS);
  });
  expect(posts).toEqual([]);
});
it("measures rate-limit delay from response time even on a long scan", async () => {
  net.use(
    http.get(
      url,
      () =>
        new HttpResponse(null, {
          status: 429,
          headers: { "Retry-After": "1200" },
        }),
    ),
  );
  await req("/config", { repos: [repo] });
  const t = Date.now();
  await runInDurableObject(stub(), async (instance) => {
    await instance.executeScan(t - 600_000);
    expect(
      Date.parse(instance.getHealthResponse().cooldown_until!),
    ).toBeGreaterThanOrEqual(t + 1_200_000);
  });
});
