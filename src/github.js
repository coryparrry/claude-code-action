import { createPrivateKey, sign } from "node:crypto";
import { readBounded } from "./hooks.js";

const ROOT = "https://api.github.com";
export class UpstreamError extends Error {
  constructor(service, status, retryAfter = 0) {
    super(service + " HTTP " + status);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
export async function remoteJSON(
  fetcher,
  url,
  options,
  service,
  cap = 1_000_000,
) {
  const response = await fetcher(url, {
    ...options,
    redirect: "manual",
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) {
    const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
    const delay = Math.max(
      0,
      Number(response.headers.get("retry-after")) * 1000,
      response.headers.get("x-ratelimit-remaining") === "0"
        ? reset - Date.now()
        : 0,
    );
    throw new UpstreamError(
      service,
      response.status,
      Math.min(delay, 3_600_000),
    );
  }
  if (response.status === 204) return null;
  const bytes = await readBounded(response, cap);
  return bytes.length ? JSON.parse(bytes.toString()) : null;
}
const headers = (token) => ({
  accept: "application/vnd.github+json",
  "user-agent": "cloudflare-openai-pr-reviewer",
  "x-github-api-version": "2026-03-10",
  authorization: "Bearer " + token,
  "content-type": "application/json",
});
export function appJWT(env, now = Date.now()) {
  const sec = Math.floor(now / 1000);
  const b = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input =
    b({ alg: "RS256", typ: "JWT" }) +
    "." +
    b({ iss: env.GITHUB_APP_ID, iat: sec - 60, exp: sec + 480 });
  const key = createPrivateKey(env.GITHUB_PRIVATE_KEY.replaceAll("\\n", "\n"));
  return (
    input +
    "." +
    sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")
  );
}
export async function github(env, j, fetcher = fetch) {
  const jwt = appJWT(env);
  const call = (path, token, opts = {}, cap) =>
    remoteJSON(
      fetcher,
      ROOT + path,
      { ...opts, headers: headers(token) },
      "GitHub",
      cap,
    );
  const app = await call("/app", jwt);
  if (String(app.id) !== String(env.GITHUB_APP_ID) || !app.slug)
    throw new Error("unexpected GitHub App");
  async function mint(pullRequests) {
    const result = await call(
      "/app/installations/" + j.installation + "/access_tokens",
      jwt,
      {
        method: "POST",
        body: JSON.stringify({
          repository_ids: [j.repo],
          permissions: { contents: "read", pull_requests: pullRequests },
        }),
      },
    );
    if (
      typeof result.token !== "string" ||
      result.permissions?.contents !== "read" ||
      result.permissions?.pull_requests !== pullRequests ||
      !Array.isArray(result.repositories) ||
      result.repositories.length !== 1 ||
      result.repositories[0].id !== j.repo ||
      Object.entries(result.permissions).some(
        ([k, v]) =>
          !["contents", "pull_requests", "metadata"].includes(k) &&
          v !== "none",
      )
    )
      throw new Error("installation token scope not verified");
    if (
      pullRequests === "read" &&
      !(Date.parse(result.expires_at) > Date.now() + 50 * 60_000)
    )
      throw new Error("short-lived reader has insufficient lifetime");
    return result.token;
  }
  const token = await mint("write");
  const prefix =
    "/repos/" + encodeURIComponent(j.owner) + "/" + encodeURIComponent(j.name);
  const repo = (path, opts, cap) => call(prefix + path, token, opts, cap);
  const pr = "/pulls/" + j.number;
  return {
    pr: () => repo(pr),
    prNumber: (number) => repo("/pulls/" + number),
    readToken: () => mint("read"),
    async files(total, patchPaths = new Set()) {
      const files = [];
      // GitHub documents a maximum of 3,000 files from this endpoint. This
      // inventory is for verification/publication, not a limit on agent search.
      for (let page = 1; page <= 30 && files.length < total; page++) {
        let batch;
        try {
          batch = await repo(
            pr + "/files?per_page=100&page=" + page,
            {},
            12_000_000,
          );
        } catch (e) {
          if (e instanceof RangeError || e.status === 406) break;
          throw e;
        }
        if (!Array.isArray(batch)) throw new Error("invalid file inventory");
        files.push(
          ...batch.map((f) =>
            patchPaths.has(f.filename)
              ? f
              : {
                  filename: f.filename,
                  previous_filename: f.previous_filename,
                  status: f.status,
                },
          ),
        );
        if (batch.length < 100) break;
      }
      return files;
    },
    source: (path, sha) =>
      repo(
        "/contents/" +
          path.split("/").map(encodeURIComponent).join("/") +
          "?ref=" +
          sha,
        {},
        2_000_000,
      ),
    async remembered() {
      const found = new Map();
      for (let page = 1; page <= 30; page++) {
        const comments = await repo(
          pr + "/comments?per_page=100&page=" + page,
          {},
          5_000_000,
        );
        if (!Array.isArray(comments))
          throw new Error("invalid PR finding history");
        for (const c of comments) {
          if (c.user?.login !== app.slug + "[bot]" || c.user?.type !== "Bot")
            continue;
          const m =
            /<!-- (?:openai-pr-review|codex-action):finding:([0-9a-f]{12}) -->\s*$/.exec(
              c.body || "",
            );
          if (m)
            found.set(m[1], {
              id: m[1],
              path: c.path,
              body: c.body.split("<details>", 1)[0].slice(0, 1300),
            });
        }
        if (comments.length < 100) return [...found.values()];
      }
      throw new Error("incomplete finding history");
    },
    diff: () =>
      repo(
        "/compare/" + j.base + "..." + j.head + "?per_page=1",
        {},
        12_000_000,
      ),
    async prior(marker, target = j) {
      for (let page = 1; page <= 10; page++) {
        const result = await repo(
          "/pulls/" + target.number + "/reviews?per_page=100&page=" + page,
          {},
          5_000_000,
        );
        if (!Array.isArray(result)) throw new Error("invalid review history");
        // Exact app account + pinned commit; never trust a marker echoed by a contributor.
        if (
          result.some(
            (r) =>
              r.user?.login === app.slug + "[bot]" &&
              r.user?.type === "Bot" &&
              r.commit_id === target.head &&
              (r.body || "").endsWith(marker),
          )
        )
          return true;
        if (result.length < 100) return false;
      }
      throw new Error("review history exceeds reconciliation budget");
    },
    async artifactPosted(name) {
      for (let page = 1; page <= 10; page++) {
        const rows = await repo(
          pr + "/artifacts?commit_oid=" + j.head + "&per_page=100&page=" + page,
          {},
          5_000_000,
        );
        if (!Array.isArray(rows)) throw new Error("invalid artifact list");
        if (
          rows.some(
            (r) =>
              r.name === name &&
              r.commit_oid === j.head &&
              r.creator?.login === app.slug + "[bot]",
          )
        )
          return true;
        if (rows.length < 100) return false;
      }
      throw new Error("incomplete artifact reconciliation");
    },
    artifact: (name, body) =>
      repo(pr + "/artifacts/" + encodeURIComponent(name), {
        method: "PUT",
        body: JSON.stringify({ type: "generic", body, commit_oid: j.head }),
      }),
    post: (body) =>
      repo(pr + "/reviews", { method: "POST", body: JSON.stringify(body) }),
  };
}
