import { getMetaNumber, setMeta } from "./db";
import { REPOS, taskUrl } from "./claims";

// Optional. Send only public issue details, never the panel address or credentials.
export async function notify(sql: SqlStorage, topic?: string) {
  if (
    !topic ||
    !/^[\w-]{24,64}$/.test(topic) ||
    getMetaNumber(sql, "pushAfter", 0) > Date.now()
  )
    return;
  const cursor = getMetaNumber(sql, "pushCursor", 0);
  const rows = sql
    .exec<{
      id: number;
      repo: string;
      number: string;
      title: string;
      points: number | null;
    }>(
      `SELECT e.id,e.repo,e.number,e.title,e.points FROM monitor_events e
     JOIN tasks t ON e.repo=t.repo AND e.number=t.number WHERE e.id>?
     AND e.kind IN ('new-task','became-available') AND e.status='available'
     AND t.status='available' AND e.repo IN (?,?) ORDER BY e.id LIMIT 5`,
      cursor,
      ...REPOS,
    )
    .toArray();
  const first = rows[0];
  if (!first) return;
  try {
    const r = await fetch("https://ntfy.sh/", {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topic,
        title: "openEuler · 新候选",
        priority: 4,
        click: taskUrl(first),
        message: rows
          .map(
            (t) =>
              (t.points ?? "?") +
              "分 " +
              t.title.slice(0, 96) +
              "\n" +
              taskUrl(t),
          )
          .join("\n"),
      }),
    });
    if (!r.ok) throw Error("push");
    setMeta(sql, "pushCursor", rows.at(-1)!.id);
    setMeta(sql, "pushAfter", 0);
  } catch {
    setMeta(sql, "pushAfter", Date.now() + 300000);
  }
}
