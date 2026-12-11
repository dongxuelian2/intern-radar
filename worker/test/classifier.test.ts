import { describe, expect, it } from "vitest";
import parityCases from "./fixtures/python-parity-cases.json";
import {
  classifyIssue,
  extractPoints,
  isInternshipIssue,
  issueFingerprint,
  parseIsoTimestamp,
  parseSinceTimestamp,
} from "../src/classifier";
import type { AtomGitComment, AtomGitIssue } from "../src/types";

describe("classifier parity with Python radar.py", () => {
  for (const tc of parityCases) {
    it(`matches Python behavior for case: ${tc.name}`, () => {
      const issue = tc.issue as AtomGitIssue;
      const comments = tc.comments as AtomGitComment[];

      expect(extractPoints(issue)).toBe(tc.expected.points);
      expect(isInternshipIssue(issue)).toBe(tc.expected.internship);

      const classified = classifyIssue(issue, comments);
      expect(classified.status).toBe(tc.expected.status);
      expect(classified.events).toEqual(tc.expected.events);
    });
  }

  it("parses timezone-aware ISO timestamps and rejects naive strings", () => {
    expect(parseIsoTimestamp("2026-07-26T02:00:00+00:00")).toBe(
      Date.parse("2026-07-26T02:00:00Z"),
    );
    expect(parseIsoTimestamp("2026-07-26T02:00:00")).toBeNull();
    expect(parseSinceTimestamp("2026-01-01")).toBe(
      Date.parse("2026-01-01T00:00:00Z"),
    );
    expect(() => parseSinceTimestamp("2026-01-01T00:00:00")).toThrow();
  });

  it("produces deterministic fingerprints independent of label order", () => {
    const a: AtomGitIssue = {
      number: "1",
      state: "open",
      title: "开源实习",
      body: "10分",
      labels: [{ name: "intern-task-assign" }, { name: "intern" }],
      updated_at: "2026-12-10T00:00:00Z",
      assignee: { login: "mentor", id: 1 },
    };
    const b: AtomGitIssue = {
      number: "1",
      state: "open",
      title: "开源实习",
      body: "10分",
      labels: ["INTERN", "intern-task-assign"],
      updated_at: "2026-12-10T00:00:00Z",
      assignee: { id: 1, login: "mentor" },
    };
    expect(issueFingerprint(a)).toBe(issueFingerprint(b));
  });
});
