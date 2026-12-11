import { describe, expect, it } from "vitest";
import { AtomGitClient, AtomGitError, parseRetryAfter } from "../src/atomgit";

describe("AtomGitClient", () => {
  it("parses integer and HTTP-date Retry-After headers", () => {
    expect(parseRetryAfter("1800", 0)).toBe(1800);
    expect(parseRetryAfter("Thu, 01 Jan 1970 00:01:00 GMT", 0)).toBe(60);
    expect(parseRetryAfter("invalid", 0)).toBe(0);
    expect(parseRetryAfter(null, 0)).toBe(0);
  });

  it("enforces read-only GET requests", async () => {
    const client = new AtomGitClient({
      host: "https://api.atomgit.com",
      fetchFn: async () => new Response("[]", { status: 200 }),
    });
    await expect(
      client.getJson("/repos/o/r/issues", undefined, "POST", { body: "hi" }),
    ).rejects.toMatchObject({ kind: "read_only_violation" });
  });

  it("surfaces 429 Retry-After without looping", async () => {
    let calls = 0;
    const client = new AtomGitClient({
      host: "https://api.atomgit.com",
      fetchFn: async () => {
        calls += 1;
        return new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "1200" },
        });
      },
    });
    await expect(client.listIssuesPage("o/r", 1)).rejects.toMatchObject({
      kind: "http",
      status: 429,
      retryAfterSec: 1200,
    });
    expect(calls).toBe(1);
  });

  it("handles 5xx, malformed JSON, non-array payloads, and repeated comment pages", async () => {
    const c502 = new AtomGitClient({
      host: "https://api.atomgit.com",
      fetchFn: async () => new Response("bad gateway", { status: 502 }),
    });
    await expect(c502.listIssuesPage("o/r", 1)).rejects.toMatchObject({
      kind: "http",
      status: 502,
    });

    const cBadJson = new AtomGitClient({
      host: "https://api.atomgit.com",
      fetchFn: async () => new Response("{not json", { status: 200 }),
    });
    await expect(cBadJson.listIssuesPage("o/r", 1)).rejects.toMatchObject({
      kind: "invalid_json",
    });

    const cNotArr = new AtomGitClient({
      host: "https://api.atomgit.com",
      fetchFn: async () => new Response('{"msg":"err"}', { status: 200 }),
    });
    await expect(cNotArr.listIssuesPage("o/r", 1)).rejects.toMatchObject({
      kind: "invalid_json",
    });

    const fullPage = Array.from({ length: 100 }, (_, idx) => ({
      id: idx + 1,
      body: "comment",
      created_at: "2026-12-10T00:00:00Z",
    }));
    const cRepeated = new AtomGitClient({
      host: "https://api.atomgit.com",
      fetchFn: async () =>
        new Response(JSON.stringify(fullPage), { status: 200 }),
    });
    await expect(cRepeated.listAllComments("o/r", "1")).rejects.toMatchObject({
      kind: "pagination",
    });
  });

  it("handles request timeouts cleanly", async () => {
    const client = new AtomGitClient({
      host: "https://api.atomgit.com",
      timeoutMs: 25,
      fetchFn: (_input, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const e = new Error("Aborted");
            e.name = "AbortError";
            reject(e);
          });
        }),
    });
    try {
      await client.listIssuesPage("o/r", 1);
      throw new Error("Expected timeout");
    } catch (err) {
      expect(err).toBeInstanceOf(AtomGitError);
      expect((err as AtomGitError).kind).toBe("timeout");
    }
  });

  it("invokes default globalThis.fetch with globalThis binding", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = function (this: unknown) {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return Promise.resolve(new Response("[]", { status: 200 }));
    } as typeof fetch;
    try {
      const client = new AtomGitClient({ host: "https://api.atomgit.com" });
      const items = await client.listIssuesPage("o/r", 1);
      expect(items).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
