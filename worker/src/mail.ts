import { parseRetryAfter } from "./atomgit";
import { getMetaNumber, setMeta } from "./db";
import type { Env } from "./types";

type Mail = { id: string; subject: string; body: string };
type Job = Mail & { attempts: number; created: number };

export function mailEnabled(env: Env) {
  return Boolean(env.RESEND_API_KEY?.trim() && env.CLAIM_EMAIL?.trim());
}

export function mailStatus(sql: SqlStorage, env: Env) {
  const pending = sql.exec<{ error: string | null; due: number }>(
    "SELECT error, due FROM claim_mail ORDER BY due LIMIT 1",
  ).toArray()[0];
  return {
    enabled: mailEnabled(env),
    pending: !!pending,
    error: pending?.error ?? null,
    retry_at: pending?.due ?? null,
    last_sent_at: getMetaNumber(sql, "mailSentAt", 0) || null,
    last_test_at: getMetaNumber(sql, "mailTestAt", 0) || null,
  };
}

// Store a stable payload before the first request. Never persist credentials or the address.
export function enqueueClaimMail(sql: SqlStorage, claim: {
  id: string; title?: string; points?: number | null; url: string;
  repo: string; number: string; approved: boolean;
}) {
  const title = claim.title?.replace(/[\r\n\t]+/g, " ").slice(0, 160);
  const ref = claim.repo + " #" + claim.number;
  const score = claim.points ? claim.points + " 分 · " : "";
  const subject = "【openEuler】" + (claim.approved ? "任务已获批准" : "任务已占位，请联系导师") +
    " · " + score + ref;
  const body = [
    claim.approved
      ? "机器人已确认你成功领取任务。请尽快联系导师，确认交付计划。"
      : "机器人已接受你的认领申请，仍需导师审核。请尽快联系导师，发送简历和具体方案。",
    "", score + (title || ref), ref, claim.url, "",
    "请在原帖核对导师联系方式、截止时间和最新回复。自动认领已暂停。",
  ].join("\n");
  const now = Date.now();
  sql.exec(
    "INSERT OR IGNORE INTO claim_mail (id,subject,body,created,due) VALUES (?,?,?,?,?)",
    claim.id, subject, body, now, now,
  );
}

async function send(env: Env, mail: Mail) {
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(6000),
      headers: {
        Authorization: "Bearer " + env.RESEND_API_KEY!.trim(),
        "Content-Type": "application/json",
        "Idempotency-Key": "intern-radar/" + mail.id,
      },
      body: JSON.stringify({
        from: "Intern Radar <onboarding@resend.dev>",
        to: [env.CLAIM_EMAIL!.trim()],
        subject: mail.subject,
        text: mail.body,
      }),
    });
    if (!response.ok) {
      return {
        error: "HTTP " + response.status,
        wait: parseRetryAfter(response.headers.get("Retry-After")),
      };
    }
    if (!(await response.json<{ id?: string }>()).id)
      return { error: "invalid_response", wait: 0 };
    return null;
  } catch {
    return { error: "network", wait: 0 };
  }
}

export async function flushMail(sql: SqlStorage, env: Env) {
  if (!mailEnabled(env)) return;
  const now = Date.now();
  const job = sql.exec<Job>(
    "SELECT id,subject,body,attempts,created FROM claim_mail WHERE due<=? ORDER BY due LIMIT 1", now,
  ).toArray()[0];
  if (!job) return;
  // Resend retains idempotency keys for 24 hours. Stop before a retry could duplicate mail.
  if (now - job.created >= 23 * 3600_000) {
    sql.exec("UPDATE claim_mail SET due=?,error='expired' WHERE id=?", Number.MAX_SAFE_INTEGER, job.id);
    return;
  }
  // Lease synchronously before yielding to a concurrent alarm or watchdog.
  sql.exec("UPDATE claim_mail SET attempts=attempts+1,due=? WHERE id=?", now + 15000, job.id);
  const failure = await send(env, job);
  if (failure) {
    const delay = Math.max(failure.wait, Math.min(900, 30 * 2 ** job.attempts));
    sql.exec("UPDATE claim_mail SET error=?,due=? WHERE id=?",
      failure.error, Date.now() + delay * 1000, job.id);
  } else {
    sql.exec("DELETE FROM claim_mail WHERE id=?", job.id);
    setMeta(sql, "mailSentAt", Date.now());
  }
}

// Fixed recipient and template. A test never submits a claim or modifies its lock.
export async function testMail(sql: SqlStorage, env: Env) {
  if (!mailEnabled(env)) return { error: "mail_disabled" };
  const now = Date.now();
  if (now < getMetaNumber(sql, "mailTestAfter", 0)) return { error: "wait_one_minute" };
  setMeta(sql, "mailTestAfter", now + 60000);
  const failure = await send(env, {
    id: "test-" + Math.floor(now / 60000),
    subject: "【测试】Intern Radar 认领邮件提醒已启用",
    body: "这是邮件通道测试，没有认领任务。\n\n机器人确认占位后，你将收到包含任务标题、积分和 AtomGit 原帖链接的提醒。届时请尽快联系导师，发送简历和具体方案。",
  });
  if (failure) return { error: failure.error };
  setMeta(sql, "mailTestAt", now);
  return { ok: true };
}
