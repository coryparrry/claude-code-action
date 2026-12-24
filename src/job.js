import { randomUUID, createHash } from "node:crypto";
import { DIGEST } from "./hooks.js";
import { Agents, ReviewError, budget } from "./agents.js";
import {
  reviewSchema,
  verifierSchema,
  reviewPrompt,
  verificationPrompt,
  collect,
  prepareCandidate,
  verifyReport,
  sensitive,
} from "./review.js";
import { renderReview } from "./presentation.js";

const POLL = { wait: 15_000 };
const MAX_AGE = 45 * 60_000;
const historyForPrompt = (records) =>
  records.slice(-40).map((r) =>
    sensitive(r.path || "", r.body || "")
      ? {
          id: r.id,
          body: "Prior finding redacted; do not repeat its stable ID.",
        }
      : r,
  );
const refKey = (ref) =>
  createHash("sha256")
    .update(ref || "")
    .digest("hex")
    .slice(0, 12);
export const key = (j) =>
  [j.kind, j.number, refKey(j.baseRef), j.base, j.head].join(":");
export const marker = (j, base = j.base, ref = j.baseRef) =>
  "<!-- openai-pr-review:v3:" +
  j.repo +
  ":" +
  j.number +
  ":" +
  refKey(ref) +
  ":" +
  base +
  ":" +
  j.head +
  " -->";

export function revisionChange(j, pr) {
  if (
    pr.state !== "open" ||
    pr.draft ||
    pr.base?.repo?.id !== j.repo ||
    pr.number !== j.number ||
    pr.head?.sha !== j.head
  )
    return "stale";
  if (
    !DIGEST.test(pr.base?.sha || "") ||
    typeof pr.base.ref !== "string" ||
    !Number.isSafeInteger(pr.changed_files) ||
    pr.changed_files < 0
  )
    throw new ReviewError("invalid base revision");
  if (pr.base.sha !== j.base || pr.base.ref !== j.baseRef)
    return { repin: { base: pr.base.sha, baseRef: pr.base.ref } };
  return null;
}
async function finish(store, agents, result) {
  if (!store.state.nonce) return result;
  if (!store.state.terminal) await store.save({ terminal: result });
  const wait = await agents.cleanup(store);
  return wait || store.state.terminal;
}
export async function cleanJob(store, env, fetcher = fetch) {
  return finish(store, new Agents(env, fetcher), store.state.terminal);
}

async function reviewJob(j, store, client, agents, env) {
  const pr = await client.pr();
  const change = revisionChange(j, pr),
    revisionMarker = marker(j);
  if (change) {
    if (
      pr.merged &&
      pr.head?.sha === j.head &&
      pr.base?.repo?.id === j.repo &&
      pr.base?.ref === j.baseRef
    )
      await store.promote(j);
    return finish(
      store,
      agents,
      store.state.reviewPublished ? "published" : change,
    );
  }
  const prior = await client.prior(revisionMarker);
  if (prior) {
    // An existing completed review before this job should never buy another
    // analysis. If ours already posted but the artifact did not, resume the
    // supplementary artifact using the same remote reports.
    if (!store.state.reviewer || !store.state.publishMemoryIds)
      return finish(store, agents, "already-published");
    if (!store.state.reviewPublished)
      await store.save({
        reviewPublished: Date.now(),
        publicationIntent: null,
      });
  } else if (store.state.reviewPublished) {
    // A removed/unreadable previously published review is not permission to repost.
    return finish(store, agents, { needsRedelivery: true });
  }
  if (store.state.publicationIntent && !store.state.reviewPublished) {
    // A write may have succeeded despite a lost reply; never blindly post again.
    if (Date.now() - store.state.publicationIntent < 120_000) return POLL;
    return finish(store, agents, { needsRedelivery: true });
  }
  if (
    store.state.nonce &&
    !store.state.reviewPublished &&
    Date.now() - store.state.startedAt > MAX_AGE
  )
    return finish(store, agents, { needsRedelivery: true });
  if (
    store.state.reviewPublished &&
    Date.now() - store.state.reviewPublished > 10 * 60_000
  )
    return finish(store, agents, "published");
  if (!store.state.pin) {
    const comparison = await client.diff();
    if (!DIGEST.test(comparison.merge_base_commit?.sha || ""))
      throw new ReviewError("missing immutable merge base");
    await store.save({
      nonce: randomUUID(),
      startedAt: Date.now(),
      pin: {
        mergeBase: comparison.merge_base_commit.sha,
        total: pr.changed_files,
      },
    });
  }
  const pinned = { ...j, ...store.state.pin };
  if (pr.changed_files !== pinned.total)
    return finish(store, agents, { needsRedelivery: true });
  const parallel = pinned.total >= 10;
  if (!(await agents.vault(store, client))) return POLL;
  if (!store.state.reviewer) {
    const files = await client.files(pinned.total);
    const memory = await store.topics(pinned, files, client);
    const remembered = await client.remembered();
    const session = await agents.start(
      store,
      "reviewer",
      reviewPrompt(pinned, memory, historyForPrompt(remembered), parallel),
      reviewSchema,
      { subagents: parallel, limit: budget(env, "REVIEW_BUDGET_CENTS", 500) },
    );
    if (!session) return POLL;
  }
  // Do not download the completed reviewer transcript on every verifier poll.
  // Only rebuild a draft when starting verification or after it is complete.
  let verifierTurn = null;
  if (store.state.verifier) {
    verifierTurn = await agents.turn(store.state.verifier);
    if (!verifierTurn) return POLL;
  }
  const reviewTurn = await agents.turn(store.state.reviewer);
  if (!reviewTurn) return POLL;
  const receipt = await agents.report(
    store.state.reviewer,
    reviewTurn,
    pinned,
    { subagents: parallel },
  );
  const draft = prepareCandidate(receipt.value, pinned);
  const remembered = store.state.publishMemoryIds
    ? store.state.publishMemoryIds.map((id) => ({ id }))
    : await client.remembered();
  let verification = null;
  if (draft.findings.length || draft.learning) {
    if (!store.state.verifier) {
      const current = revisionChange(j, await client.pr());
      if (current) return finish(store, agents, current);
      const session = await agents.start(
        store,
        "verifier",
        verificationPrompt(pinned, draft, historyForPrompt(remembered)),
        verifierSchema,
        { limit: budget(env, "VERIFY_BUDGET_CENTS", 250) },
      );
      if (!session) return POLL;
    }
    const turn = verifierTurn || (await agents.turn(store.state.verifier));
    if (!turn) return POLL;
    verification = await agents.report(store.state.verifier, turn, pinned);
  }
  const paths = new Set(draft.findings.map((f) => f.path));
  const scope = collect(await client.files(pinned.total, paths), pinned.total);
  const result = await verifyReport(
    pinned,
    draft,
    verification,
    scope,
    remembered,
    client,
  );
  const report = renderReview(
    pinned,
    draft,
    receipt,
    scope,
    result,
    revisionMarker,
  );
  if (!store.state.reviewPublished) {
    await store.stage(j, result.tags, result.learning);
    const live = revisionChange(j, await client.pr());
    if (live) return finish(store, agents, live);
    if (await client.prior(revisionMarker))
      return finish(store, agents, "already-published");
    const latest = await client.pr();
    const finalChange = revisionChange(j, latest);
    if (finalChange) return finish(store, agents, finalChange);
    if (latest.changed_files !== pinned.total)
      return finish(store, agents, { needsRedelivery: true });
    // Freeze only known finding IDs (not prose) to reconstruct an exact report
    // after our own just-posted comments enter PR history.
    await store.save({
      publicationIntent: Date.now(),
      publishMemoryIds: remembered.map((r) => r.id),
    });
    try {
      await client.post(report.review);
      await store.save({
        reviewPublished: Date.now(),
        publicationIntent: null,
      });
    } catch (e) {
      if (e.status === 429) {
        await store.save({ publicationIntent: null });
        return {
          wait: Math.max(1000, Math.min(300_000, e.retryAfter || 5000)),
        };
      }
      try {
        if (await client.prior(revisionMarker))
          await store.save({
            reviewPublished: Date.now(),
            publicationIntent: null,
          });
      } catch {}
      if (!store.state.reviewPublished) return POLL;
    }
  }
  // Separately recoverable artifact publication, keyed by the exact revision.
  // Upsert by name and dedupe the existing bot-owned artifact after a lost reply.
  if (!store.state.artifactDone) {
    const name =
      "OpenAI-review-" +
      j.head.slice(0, 12) +
      "-" +
      j.base.slice(0, 12) +
      "-" +
      refKey(j.baseRef);
    try {
      if (revisionChange(j, await client.pr()))
        return finish(store, agents, "published");
      if (!(await client.artifactPosted(name)))
        await client.artifact(name, report.artifact);
      await store.save({ artifactDone: true });
    } catch (e) {
      if (![400, 403, 404, 409, 422].includes(e.status)) {
        // Any uncertain or transient response can be reconciled without
        // repurchasing analysis or posting a new review.
        return {
          wait: Math.max(1000, Math.min(60_000, e.retryAfter || 15_000)),
        };
      }
      console.warn("review artifact unavailable", {
        repo: j.repo,
        pr: j.number,
        status: e.status || 0,
      });
      await store.save({ artifactDone: true });
    }
  }
  // A merge can race with the publication. Read current state and promote
  // only if GitHub confirms that exact head, reviewed base branch and review marker.
  try {
    const p = await client.pr();
    if (
      p.merged &&
      p.head?.sha === j.head &&
      p.base?.repo?.id === j.repo &&
      p.base?.ref === j.baseRef
    )
      await store.promote(j);
  } catch {}
  return finish(store, agents, "published");
}
export async function runJob(j, store, client, env, fetcher = fetch) {
  const agents = new Agents(env, fetcher);
  if (store.state.terminal) return cleanJob(store, env, fetcher);
  if (j.kind === "merge") {
    const pr = await client.pr();
    if (
      pr.number === j.number &&
      pr.base?.repo?.id === j.repo &&
      pr.merged &&
      pr.head?.sha === j.head &&
      pr.base?.ref === j.baseRef
    )
      await store.promote(j);
    return "merge-checked";
  }
  try {
    return await reviewJob(j, store, client, agents, env);
  } catch (e) {
    if (e instanceof ReviewError) {
      try {
        const changed = revisionChange(j, await client.pr());
        if (changed) return finish(store, agents, changed);
      } catch {}
      console.warn("review withheld", {
        repo: j.repo,
        pr: j.number,
        reason: e.message,
      });
      return finish(store, agents, { needsRedelivery: true });
    }
    throw e;
  }
}
