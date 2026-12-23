// Run after npm ci. Keep the admin key outside the clone and the PAT out of argv.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const home = join(homedir(), ".intern-radar");
const local = join(home, "admin-key.txt");
const login =
  process.argv
    .slice(2)
    .find((s) => !s.startsWith("--"))
    ?.trim() || process.env.EXPECTED_LOGIN;
const repoList = ["openeuler/llvm-project", "openeuler/opensource-intern"];
process.chdir(fileURLToPath(new URL(".", import.meta.url)));
const secret = () => randomBytes(32).toString("hex");
function wrangler(...args) {
  const env = { ...process.env, NO_COLOR: "1", WRANGLER_SEND_METRICS: "false" };
  for (const k of [
    "ATOMGIT_TOKEN",
    "ADMIN_TOKEN",
    "EXPECTED_LOGIN",
    "NTFY_TOPIC",
  ])
    delete env[k];
  const deploy = args[0] === "deploy";
  const p = spawnSync(
    process.execPath,
    ["node_modules/wrangler/bin/wrangler.js", ...args],
    {
      stdio: deploy ? ["inherit", "pipe", "inherit"] : "inherit",
      encoding: "utf8",
      env,
    },
  );
  if (p.status !== 0) throw Error("Wrangler " + args[0] + " 失败，未确认上线");
  return p.stdout ?? "";
}
async function input(label, hidden = false) {
  if (!process.stdin.isTTY) throw Error("请在交互式终端输入");
  const output = hidden
    ? new Writable({
        write(chunk, enc, done) {
          done();
        },
      })
    : process.stdout;
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  try {
    process.stdout.write(label);
    return (await rl.question("")).trim();
  } finally {
    rl.close();
    if (hidden) console.log();
  }
}
async function main() {
  const EXPECTED_LOGIN =
    login || (await input("AtomGit 实习账号 ID（个人主页路径）> "));
  if (!/^[a-zA-Z0-9_.-]+$/.test(EXPECTED_LOGIN)) throw Error("请填写账号 ID");
  const ATOMGIT_TOKEN =
    process.env.ATOMGIT_TOKEN?.trim() ||
    (await input("AtomGit 个人访问令牌（隐藏输入）> ", true));
  if (!ATOMGIT_TOKEN || /\s/.test(ATOMGIT_TOKEN)) throw Error("未提供有效令牌");
  const user = await fetch("https://api.atomgit.com/api/v5/user", {
    headers: { Authorization: "Bearer " + ATOMGIT_TOKEN },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!user.ok)
    throw Error("AtomGit 身份检查失败 HTTP " + user.status + "，未部署");
  if ((await user.json()).login?.toLowerCase() !== EXPECTED_LOGIN.toLowerCase())
    throw Error("令牌与指定实习账号不匹配，未部署");
  console.log("已核对 AtomGit 账号", EXPECTED_LOGIN);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!existsSync(local))
    writeFileSync(local, secret(), { mode: 0o600, flag: "wx" });
  const ADMIN_TOKEN = readFileSync(local, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(ADMIN_TOKEN))
    throw Error("管理密钥格式错误，请检查 " + local);
  const secrets = { ATOMGIT_TOKEN, ADMIN_TOKEN, EXPECTED_LOGIN };
  if (process.argv.includes("--notify")) {
    const file = join(home, "ntfy-topic.txt");
    if (!existsSync(file))
      writeFileSync(file, "radar-" + randomBytes(20).toString("hex"), {
        mode: 0o600,
        flag: "wx",
      });
    secrets.NTFY_TOPIC = readFileSync(file, "utf8").trim();
    console.log("ntfy.sh 订阅主题保存在", file);
  }
  if (!process.env.CLOUDFLARE_API_TOKEN && !process.env.CLOUDFLARE_API_KEY)
    wrangler("login");
  const dir = mkdtempSync(join(home, "deploy-"));
  let url;
  try {
    const file = join(dir, "secrets.json");
    writeFileSync(file, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
    const out = wrangler("deploy", "--secrets-file", file);
    url = out.match(
      /https:\/\/intern-radar-worker\.[\w-]+\.workers\.dev\b/i,
    )?.[0];
    if (!url)
      throw Error(
        "部署命令已返回，但未解析到 workers.dev 地址。请在 Cloudflare 查看服务地址并核对状态",
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log("管理面板", url, "\n管理密钥文件", local);
  const call = async (path, body) => {
    const r = await fetch(url + path, {
      method: body ? "POST" : "GET",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + ADMIN_TOKEN,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw Error(path + " HTTP " + r.status + "，请检查面板与密钥");
    return r.json();
  };
  let panel;
  for (let i = 0; i < 12; i++) {
    try {
      panel = await call("/panel");
      if (panel.expected === EXPECTED_LOGIN.toLowerCase()) break;
    } catch (e) {
      if (i === 11) throw e;
    }
    await sleep(3000);
  }
  if (!panel?.ready || panel.expected !== EXPECTED_LOGIN.toLowerCase())
    throw Error("云端账号配置尚未生效");
  if (panel.rule) await call("/disarm", {});
  await call("/check", {});
  await call("/config", {
    repos: [...new Set([...repoList, ...panel.config.repos])],
    interval_sec: 30,
  });
  await call("/start", {});
  console.log("已启动，等待两个仓库实际返回数据……");
  for (let i = 0; i < 36; i++) {
    await sleep(5000);
    const p = await call("/panel");
    if (p.health.status === "cooldown")
      throw Error("服务已部署，扫描冷却中：" + p.health.last_error);
    if (
      p.enabled &&
      p.health.total_runs > panel.health.total_runs &&
      p.health.last_success_at &&
      repoList.every((repo) =>
        p.repos.some(
          (x) => x.repo === repo && x.initialized && !x.pending_more_work,
        ),
      )
    ) {
      console.log(
        "双仓扫描通过。打开管理面板，用本机密钥进入。当前为手动确认模式。",
      );
      return;
    }
  }
  throw Error("已部署，尚未确认双仓初始化完成，请查看面板");
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
