import { DurableObject } from "cloudflare:workers";
import { github } from "./github.js";

import { runJob, cleanJob, key, marker } from "./job.js";

const DAY = 86_400_000;
export class Ledger {
  constructor(storage) {
    this.storage = storage;
  }
  async topics(j, files, client) {
    // Recover a missed merge delivery without sharing data across rooms or
    // trusting stale branch names. Confirm at most eight distinct pending PRs.
    const pending = ((await this.storage.get("pending")) || []).filter(
      (x) =>
        x.t > Date.now() - 30 * DAY &&
        x.pr !== j.number &&
        x.baseRef === j.baseRef,
    );
    for (const number of [...new Set(pending.map((x) => x.pr).reverse())].slice(
      0,
      8,
    )) {
      try {
        const p = await client.prNumber(number);
        if (
          p.number === number &&
          p.merged &&
          p.base?.repo?.id === j.repo &&
          p.base.ref === j.baseRef
        )
          await this.promote({ ...j, number, head: p.head?.sha }, client);
      } catch {
        /* unverified memory stays pending */
      }
    }
    const history = ((await this.storage.get("history")) || []).filter(
      (x) =>
        x.t > Date.now() - 90 * DAY &&
        x.baseRef === j.baseRef &&
        x.pr !== j.number,
    );
    const counts = new Map();
    for (const row of history)
      for (const tag of row.tags) counts.set(tag, (counts.get(tag) || 0) + 1);
    const topics = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([topic, mergedReviews]) => ({ topic, mergedReviews }));
    const paths = new Set(files.map((f) => f.filename));
    const relevant = (note) =>
      paths.has(note.path) ||
      (note.path.includes("/") &&
        [...paths].some((p) =>
          p.startsWith(note.path.slice(0, note.path.lastIndexOf("/") + 1)),
        ));
    const facts = [];
    for (const row of [...history].reverse()) {
      if (
        !row.learning ||
        !relevant(row.learning) ||
        facts.some(
          (x) => x.note === row.learning.note && x.path === row.learning.path,
        )
      )
        continue;
      facts.push({ ...row.learning, sourcePr: row.pr });
      if (facts.length >= 3) break;
    }
    return { topics, facts };
  }
  async stage(j, tags, learning) {
    await this.storage.transaction(async (tx) => {
      const pending = ((await tx.get("pending")) || []).filter(
        (x) =>
          x.t > Date.now() - 30 * DAY &&
          !(
            x.pr === j.number &&
            x.head === j.head &&
            x.base === j.base &&
            x.baseRef === j.baseRef
          ),
      );
      pending.push({
        pr: j.number,
        head: j.head,
        base: j.base,
        baseRef: j.baseRef,
        learning,
        t: Date.now(),
        tags: tags.slice(0, 8),
      });
      await tx.put("pending", pending.slice(-128));
    });
  }
  async promote(j, client) {
    const pending = (await this.storage.get("pending")) || [];
    let record;
    for (const candidate of [...pending].reverse()) {
      if (
        candidate.pr === j.number &&
        candidate.head === j.head &&
        candidate.baseRef === j.baseRef &&
        candidate.t > Date.now() - 30 * DAY &&
        (await client.prior(marker(j, candidate.base, candidate.baseRef), j))
      ) {
        record = candidate;
        break;
      }
    }
    if (!record) return;
    await this.storage.transaction(async (tx) => {
      const rows = (await tx.get("pending")) || [];
      if (
        !rows.some(
          (x) =>
            x.pr === record.pr &&
            x.head === record.head &&
            x.base === record.base &&
            x.baseRef === record.baseRef,
        )
      )
        return;
      const history = ((await tx.get("history")) || []).filter(
        (x) => x.t > Date.now() - 90 * DAY,
      );
      if (
        !history.some(
          (x) =>
            x.pr === j.number && x.head === j.head && x.baseRef === j.baseRef,
        )
      )
        history.push({
          pr: j.number,
          head: j.head,
          t: Date.now(),
          tags: record.tags,
          baseRef: record.baseRef,
          learning: record.learning,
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
      const active = queue.filter(
        (x) => x.state?.nonce && !x.state.terminal,
      ).length;
      // Polling should not start dozens of concurrent paid sessions in one
      // repository. Merge reconciliation and cleanup remain eligible.
      const eligible = queue.filter(
        (x) => x.job.kind === "merge" || x.state?.nonce || active < 2,
      );
      const candidate = eligible[0];
      if (!candidate || candidate.due > now) {
        if (candidate) await tx.setAlarm(candidate.due);
        return null;
      }
      candidate.attempt++;
      // Preserve a wakeup delivered during a prior poll or cleanup.
      candidate.recheck ||= false;
      // Recover after an isolate/process loss, including an ambiguous GitHub POST.
      candidate.due = now + 10 * 60_000;
      await tx.put("queue", queue);
      await tx.setAlarm(candidate.due);
      return candidate;
    });
    if (!task) return;
    let result,
      delay = 0;
    const state = task.state || {};
    const ledger = new Ledger(this.ctx.storage);
    const store = {
      state,
      save: async (patch) => {
        // Persist only resource identities, pinned revision, intent and terminal
        // outcome; never agent reports, tool outputs or tokens.
        await this.ctx.storage.transaction(async (tx) => {
          const queue = (await tx.get("queue")) || [];
          const active = queue.find(
            (x) => x.id === task.id && x.attempt === task.attempt,
          );
          if (!active) throw new Error("job lease lost");
          active.state = { ...state, ...patch };
          await tx.put("queue", queue);
        });
        Object.assign(state, patch);
      },
      stage: ledger.stage.bind(ledger),
      topics: ledger.topics.bind(ledger),
    };
    try {
      if (state.terminal) result = await cleanJob(store, this.env);
      else {
        const client = await github(this.env, task.job);
        store.promote = (j) => ledger.promote(j, client);
        result = await runJob(task.job, store, client, this.env);
      }
    } catch (e) {
      delay = Math.max(
        e?.retryAfter || 0,
        Math.min(300_000, 5000 * 2 ** Math.min(6, task.errors || 0)),
      );
      console.warn("review attempt failed", {
        repo: task.job.repo,
        pr: task.job.number,
        status: e?.status || 0,
      });
      if ((task.errors || 0) >= 4 && state.nonce && !state.terminal)
        await store.save({ terminal: { needsRedelivery: true } });
    }
    await this.ctx.storage.transaction(async (tx) => {
      const queue = (await tx.get("queue")) || [];
      const i = queue.findIndex(
        (x) => x.id === task.id && x.attempt === task.attempt,
      );
      if (i < 0) return;
      if (result?.wait) {
        queue[i].due = Date.now() + result.wait;
        queue[i].errors = 0;
      } else if (!result && state.terminal) {
        // Cleanup can outlast publication. Continue only cleanup, never start
        // a new paid review. If services stay unavailable, keep the IDs for
        // operator recovery; the short-lived GitHub reader expires anyway.
        queue[i].due = Date.now() + Math.max(60_000, delay);
        queue[i].errors = (queue[i].errors || 0) + 1;
      } else if (result || (!state.nonce && (task.errors || 0) >= 4)) {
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
          const job = { ...task.job, ...result.repin };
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
      } else {
        queue[i].due = Date.now() + delay;
        queue[i].errors = (queue[i].errors || 0) + 1;
      }
      await tx.put("queue", queue);
      if (queue.length) {
        const active = queue.filter(
          (x) => x.state?.nonce && !x.state.terminal,
        ).length;
        const eligible = queue.filter(
          (x) => x.job.kind === "merge" || x.state?.nonce || active < 2,
        );
        await tx.setAlarm(
          Math.max(Date.now() + 100, Math.min(...eligible.map((x) => x.due))),
        );
      } else await tx.deleteAlarm();
    });
  }
}
