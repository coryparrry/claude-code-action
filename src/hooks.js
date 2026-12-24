import { createHmac, timingSafeEqual } from "node:crypto";

const sha = /^[0-9a-f]{40}$/i;
const part = /^[A-Za-z0-9_.-]{1,100}$/;
const pos = (n) => Number.isSafeInteger(n) && n > 0;
export const DIGEST = /^[0-9a-f]{40}$/;
export const MAX_WEBHOOK_BYTES = 2 * 1024 * 1024;

export async function readBounded(message, cap) {
  if (Number(message.headers.get("content-length")) > cap)
    throw new RangeError("body too large");
  const reader = message.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > cap) {
        await reader.cancel();
        throw new RangeError("body too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  // Do not normalize signed webhook bytes by decoding them before verification.
  return Buffer.concat(chunks);
}
export function authentic(raw, signature, key) {
  if (!key || !/^sha256=[0-9a-f]{64}$/.test(signature || "")) return false;
  return timingSafeEqual(
    createHmac("sha256", key).update(raw).digest(),
    Buffer.from(signature.slice(7), "hex"),
  );
}
export function workItem(p, mode = "automatic", label = "adversarial-review") {
  if (
    ![
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
      "edited",
      "closed",
      "labeled",
    ].includes(p?.action)
  )
    return null;
  if (p.action === "edited" && !p.changes?.base) return null;
  if (p.action === "labeled" && (mode !== "label" || p.label?.name !== label))
    return null;
  if (mode === "label" && p.action !== "closed" && p.action !== "labeled")
    return null;
  const pr = p.pull_request,
    repo = p.repository,
    installation = p.installation?.id;
  if (
    !pr ||
    !pos(installation) ||
    !pos(repo?.id) ||
    repo.id !== pr.base?.repo?.id ||
    !pos(p.number) ||
    p.number !== pr.number ||
    !part.test(repo.name || "") ||
    !part.test(repo.owner?.login || "") ||
    [repo.name, repo.owner.login].some((x) => x === "." || x === "..") ||
    !sha.test(pr.head?.sha || "") ||
    !sha.test(pr.base?.sha || "") ||
    typeof pr.base?.ref !== "string" ||
    !pr.base.ref ||
    pr.base.ref.length > 250 ||
    /[\x00-\x1f\x7f]/.test(pr.base.ref)
  )
    throw new TypeError("invalid PR event");
  const kind = p.action === "closed" ? "merge" : "review";
  if (kind === "merge" ? !pr.merged : pr.draft || pr.state !== "open")
    return null;
  return {
    kind,
    installation,
    repo: repo.id,
    owner: repo.owner.login,
    name: repo.name,
    number: p.number,
    base: pr.base.sha.toLowerCase(),
    baseRef: pr.base.ref,
    head: pr.head.sha.toLowerCase(),
  };
}
export async function webhook(request, env) {
  const { pathname } = new URL(request.url);
  if (pathname === "/health" && request.method === "GET")
    return new Response("ok");
  if (pathname !== "/github") return new Response(null, { status: 404 });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (
    !env.GITHUB_WEBHOOK_SECRET ||
    !env.GITHUB_APP_ID ||
    !env.GITHUB_PRIVATE_KEY ||
    !env.OPENAI_API_KEY
  )
    return new Response("not configured", { status: 503 });
  if (
    !["automatic", "label"].includes(env.REVIEW_MODE || "automatic") ||
    (env.REVIEW_LABEL &&
      (typeof env.REVIEW_LABEL !== "string" ||
        env.REVIEW_LABEL.length > 100)) ||
    [env.REVIEW_BUDGET_CENTS ?? "500", env.VERIFY_BUDGET_CENTS ?? "250"].some(
      (v) =>
        !Number.isSafeInteger(Number(v)) ||
        Number(v) < 1 ||
        Number(v) > 100_000,
    )
  )
    return new Response("invalid review configuration", { status: 503 });
  let raw;
  try {
    raw = await readBounded(request, MAX_WEBHOOK_BYTES);
  } catch {
    return new Response(null, { status: 413 });
  }
  if (
    !authentic(
      raw,
      request.headers.get("x-hub-signature-256"),
      env.GITHUB_WEBHOOK_SECRET,
    )
  )
    return new Response(null, { status: 401 });
  const event = request.headers.get("x-github-event");
  if (event === "ping") return new Response("pong");
  if (event !== "pull_request") return new Response(null, { status: 204 });
  let job;
  try {
    job = workItem(
      JSON.parse(raw.toString()),
      env.REVIEW_MODE || "automatic",
      env.REVIEW_LABEL || "adversarial-review",
    );
  } catch {
    return new Response(null, { status: 400 });
  }
  if (!job) return new Response(null, { status: 204 });
  const room = env.REVIEWS.get(
    env.REVIEWS.idFromName(job.installation + ":" + job.repo),
  );
  const result = await room.enqueue(job);
  return new Response(null, { status: result });
}
