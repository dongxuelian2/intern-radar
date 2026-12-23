import { dashboard } from "./dashboard";
import { MonitorDurableObject } from "./monitor-do";
import type { Env } from "./types";

export { MonitorDurableObject };

const SINGLETON_NAME = "intern-radar-singleton";

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const len = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

function extractAdminToken(request: Request): string | null {
  const authHeader = request.headers.get("Authorization");
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  const alt = request.headers.get("X-Admin-Token");
  if (alt && alt.trim()) {
    return alt.trim();
  }
  return null;
}

function getSingletonStub(env: Env): DurableObjectStub<MonitorDurableObject> {
  const id = env.MONITOR_DO.idFromName(SINGLETON_NAME);
  return env.MONITOR_DO.get(id);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "GET" && new URL(request.url).pathname === "/")
      return dashboard();
    if (!env.ADMIN_TOKEN || !env.ADMIN_TOKEN.trim()) {
      return Response.json(
        { error: "ADMIN_TOKEN secret is not configured" },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }

    const presented = extractAdminToken(request);
    if (!presented || !timingSafeEqualUtf8(presented, env.ADMIN_TOKEN)) {
      return Response.json(
        { error: "unauthorized" },
        {
          status: 401,
          headers: {
            "WWW-Authenticate": "Bearer",
            "Cache-Control": "no-store",
          },
        },
      );
    }

    const stub = getSingletonStub(env);
    return stub.fetch(request);
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const stub = getSingletonStub(env);
    ctx.waitUntil(stub.watchdog());
  },
} satisfies ExportedHandler<Env>;
