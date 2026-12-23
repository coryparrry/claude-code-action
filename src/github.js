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
  return JSON.parse(bytes.toString());
}
const headers = (token) => ({
  accept: "application/vnd.github+json",
  "user-agent": "cloudflare-openai-pr-reviewer",
  "x-github-api-version": "2022-11-28",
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
  const { token } = await call(
    "/app/installations/" + j.installation + "/access_tokens",
    jwt,
    {
      method: "POST",
      body: JSON.stringify({
        repository_ids: [j.repo],
        permissions: { contents: "read", pull_requests: "write" },
      }),
    },
  );
  if (!token) throw new Error("installation authentication incomplete");
  const prefix =
    "/repos/" + encodeURIComponent(j.owner) + "/" + encodeURIComponent(j.name);
  const repo = (path, opts, cap) => call(prefix + path, token, opts, cap);
  const pr = "/pulls/" + j.number;
  return {
    pr: () => repo(pr),
    diff: () =>
      repo(
        "/compare/" + j.base + "..." + j.head + "?per_page=1",
        {},
        12_000_000,
      ),
    blob: (sha) => repo("/git/blobs/" + sha, {}, 48_000),
    async prior(marker) {
      for (let page = 1; page <= 10; page++) {
        const result = await repo(
          pr + "/reviews?per_page=100&page=" + page,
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
              r.commit_id === j.head &&
              (r.body || "").endsWith(marker),
          )
        )
          return true;
        if (result.length < 100) return false;
      }
      throw new Error("review history exceeds reconciliation budget");
    },
    post: (body) =>
      repo(pr + "/reviews", { method: "POST", body: JSON.stringify(body) }),
  };
}
