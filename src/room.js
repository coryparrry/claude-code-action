import { DurableObject } from "cloudflare:workers";
import { github } from "./github.js";
import { runJob } from "./review.js";

const DAY = 86_400_000;
const key = (j) => [j.kind, j.number, j.base, j.head].join(":");
const marker = (j, base) =>
  "<!-- openai-pr-review:v2:" +
  j.repo +
  ":" +
  j.number +
  ":" +
  base +
  ":" +
  j.head +
  " -->";

export class Ledger {
  constructor(storage) {
    this.storage = storage;
  }
  async topics() {
    const history = ((await this.storage.get("history")) || []).filter(
      (x) => x.t > Date.now() - 90 * DAY,
    );
    const counts = new Map();
    for (const row of history)
      for (const tag of row.tags) counts.set(tag, (counts.get(tag) || 0) + 1);
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([topic, mergedReviews]) => ({ topic, mergedReviews }));
  }
  async stage(j, tags) {
    await this.storage.transaction(async (tx) => {
      const queue = (await tx.get("queue")) || [];
      const active = queue.find((item) => item.id === key(j));
      if (active) {
        active.prepared = true;
        await tx.put("queue", queue);
      }
      const pending = ((await tx.get("pending")) || []).filter(
        (x) =>
          x.t > Date.now() - 30 * DAY &&
          !(x.pr === j.number && x.head === j.head && x.base === j.base),
      );
      pending.push({
        pr: j.number,
        head: j.head,
        base: j.base,
        t: Date.now(),
        tags: tags.slice(0, 8),
      });
      await tx.put("pending", pending.slice(-128));
    });
  }
  async promote(j, client) {
    const pending = (await this.storage.get("pending")) || [];
    const record = [...pending]
      .reverse()
      .find(
        (x) =>
          x.pr === j.number && x.head === j.head && x.t > Date.now() - 30 * DAY,
      );
    if (!record || !(await client.prior(marker(j, record.base)))) return;
    await this.storage.transaction(async (tx) => {
      const rows = (await tx.get("pending")) || [];
      if (
        !rows.some(
          (x) =>
            x.pr === record.pr &&
            x.head === record.head &&
            x.base === record.base,
        )
      )
        return;
      const history = ((await tx.get("history")) || []).filter(
        (x) => x.t > Date.now() - 90 * DAY,
      );
      if (!history.some((x) => x.pr === j.number && x.head === j.head))
        history.push({
          pr: j.number,
          head: j.head,
          t: Date.now(),
          tags: record.tags,
        });
      await tx.put("history", history.slice(-64));
      await tx.put(
        "pending",
        rows.filter((x) => x.pr !== j.number),
      );
    });
  }
}
export class ReviewRoom extends DurableObject {
  async enqueue(job) {
    const now = Date.now(),
      id = key(job);
    return this.ctx.storage.transaction(async (tx) => {
      const queue = (await tx.get("queue")) || [];
      const done = ((await tx.get("done")) || []).filter(
        (x) => x.t > now - 30 * DAY,
      );
      if (done.some((x) => x.id === id)) return 202;
      const existing = queue.find((x) => x.id === id);
      if (existing) {
        // A same-head ready/reopen can arrive while GitHub's earlier draft/closed
        // snapshot is in flight. Remember at most one wakeup; never enqueue twice.
        if (existing.attempt && !existing.recheck) {
          existing.recheck = true;
          await tx.put("queue", queue);
        }
        return 202;
      }
      // Bound the whole installation/repository room. Never drop accepted jobs.
      if (queue.length >= 64) return 503;
      queue.push({ id, job, due: now, attempt: 0 });
      await tx.put("queue", queue);
      await tx.put("done", done);
      const alarm = await tx.getAlarm();
      if (alarm === null || alarm > now + 1000) await tx.setAlarm(now + 1000);
      return 202;
    });
  }
  async alarm() {
    const now = Date.now();
    const task = await this.ctx.storage.transaction(async (tx) => {
      const queue = (await tx.get("queue")) || [];
      queue.sort((a, b) => a.due - b.due);
      if (!queue.length) return null;
      const candidate = queue[0];
      if (candidate.due > now) {
        await tx.setAlarm(candidate.due);
        return null;
      }
      candidate.attempt++;
      candidate.recheck = false;
      // Recover after an isolate/process loss, including an ambiguous GitHub POST.
      candidate.due = now + 10 * 60_000;
      await tx.put("queue", queue);
      await tx.setAlarm(candidate.due);
      return candidate;
    });
    if (!task) return;
    let result,
      delay = 0;
    try {
      const client = await github(this.env, task.job);
      const ledger = new Ledger(this.ctx.storage);
      result = await runJob(
        task.job,
        {
          prepared: task.prepared === true,
          stage: ledger.stage.bind(ledger),
          topics: ledger.topics.bind(ledger),
          promote: (j) => ledger.promote(j, client),
        },
        client,
        this.env,
      );
    } catch (e) {
      delay = Math.max(
        e?.retryAfter || 0,
        Math.min(300_000, 5000 * 2 ** (task.attempt - 1)),
      );
      // Non-sensitive diagnostics only; do not log upstream bodies, source or secrets.
      console.warn("review attempt failed", {
        repo: task.job.repo,
        pr: task.job.number,
        attempt: task.attempt,
        status: e?.status || 0,
      });
    }
    await this.ctx.storage.transaction(async (tx) => {
      const queue = (await tx.get("queue")) || [];
      const i = queue.findIndex(
        (x) => x.id === task.id && x.attempt === task.attempt,
      );
      if (i < 0) return;
      if (result || task.attempt >= 5) {
        const [finished] = queue.splice(i, 1);
        if (result === "stale" && finished.recheck) {
          queue.push({
            id: task.id,
            job: task.job,
            due: Date.now() + 100,
            attempt: 0,
          });
        } else if (result?.needsRedelivery) {
          console.error("review needs webhook redelivery", {
            repo: task.job.repo,
            pr: task.job.number,
          });
        } else if (result?.repin) {
          // Replace the retired job atomically, including when the inbox was full.
          const job = { ...task.job, base: result.repin };
          const id = key(job);
          if (!queue.some((x) => x.id === id))
            queue.push({ id, job, due: Date.now() + 1000, attempt: 0 });
        } else if (result && result !== "stale") {
          const done = ((await tx.get("done")) || []).filter(
            (x) => x.t > Date.now() - 30 * DAY,
          );
          done.push({ id: task.id, t: Date.now() });
          await tx.put("done", done.slice(-256));
        } else if (!result)
          console.error("review needs webhook redelivery", {
            repo: task.job.repo,
            pr: task.job.number,
          });
      } else queue[i].due = Date.now() + delay;
      await tx.put("queue", queue);
      if (queue.length)
        await tx.setAlarm(
          Math.max(Date.now() + 100, Math.min(...queue.map((x) => x.due))),
        );
      else await tx.deleteAlarm();
    });
  }
}
