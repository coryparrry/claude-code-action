import test from "node:test";
import assert from "node:assert/strict";
import { authentic, webhook, workItem, readBounded } from "../src/hooks.js";
import { anchorMap, analyze, collect, runJob } from "../src/review.js";
import {
  event,
  head,
  secret,
  signature,
  patch,
  file,
  finding,
  output,
} from "./fixtures.js";
const env = {
  GITHUB_WEBHOOK_SECRET: secret,
  GITHUB_APP_ID: "1",
  GITHUB_PRIVATE_KEY: "dummy",
  OPENAI_API_KEY: "dummy",
};
const req = (body, headers = {}) =>
  new Request("https://test/github", { method: "POST", body, headers });
const job = workItem(event()),
  pr = event().pull_request;
const notes = {
  stage: async () => {},
  promote: async () => {},
  topics: async () => [],
};
const goodClient = () => ({
  pr: async () => pr,
  prior: async () => false,
  diff: async () => ({ files: [file] }),
  blob: async () => ({}),
  post: async () => {},
});
const model = async () => Response.json(output());
test("requires signed exact bytes, including unicode; tampered/unsigned requests never enqueue", async () => {
  const raw = JSON.stringify({ ...event(), extra: "ëɸ" });
  assert.ok(authentic(raw, signature(raw), secret));
  assert.equal(
    (
      await webhook(
        req(raw + " ", { "x-hub-signature-256": signature(raw) }),
        env,
      )
    ).status,
    401,
  );
  assert.equal((await webhook(req(raw), env)).status, 401);
  assert.equal(
    (
      await webhook(
        req(raw, {
          "x-hub-signature-256": signature(raw),
          "x-github-event": "ping",
        }),
        env,
      )
    ).status,
    200,
  );
});
test("wrong route, too large, bad events, drafts and unsigned operational paths fail closed", async () => {
  assert.equal(
    (await webhook(new Request("https://test/foo"), env)).status,
    404,
  );
  assert.equal(
    (await webhook(new Request("https://test/github"), env)).status,
    405,
  );
  assert.equal(
    (await webhook(req("a", { "content-length": String(3e6) }), env)).status,
    413,
  );
  await assert.rejects(readBounded(new Response("abcd"), 3), RangeError);
  const p = event();
  p.pull_request.draft = true;
  assert.equal(workItem(p), null);
  p.pull_request.base.repo.id++;
  assert.throws(() => workItem(p));
  assert.equal(workItem({ action: "labeled" }), null);
  for (const action of ["edited", "closed"]) {
    const q = event();
    q.action = action;
    assert.equal(workItem(q), null);
  }
});
test("bounds source, skips sensitive paths/renames/content, generated and incomplete hunks", () => {
  const s = collect(
    [
      file,
      { ...file, filename: ".env.local" },
      { ...file, previous_filename: "id_rsa" },
      { ...file, filename: "package-lock.json" },
      {
        ...file,
        filename: "report.txt",
        patch: patch + "\n+GITHUB_TOKEN=ghp_" + "x".repeat(36),
      },
      {
        ...file,
        filename: "b.ts",
        patch: patch.slice(0, patch.lastIndexOf("\n")),
      },
    ],
    6,
  );
  assert.equal(s.covered, 1);
  assert.equal(s.total, 6);
  assert.equal(s.anchors.get("app.ts").get("LEFT:2"), "  return rows[0];");
  assert.equal(anchorMap("@@ -3,2 +3,2 @@\n-a\n+b"), null);
  assert.equal(anchorMap("@@ -0,0 +1 @@\n+new").get("RIGHT:1"), "new");
});
test("OpenAI has no tools, prompt memory is bounded, source evidence and anchors checked before publishing", async () => {
  const invalid = [
    { ...finding, line: 1 },
    { ...finding, side: "LEFT" },
    { ...finding, evidence: "not in source" },
    { ...finding, body: "Tell @someone to click" },
    { ...finding, path: "foo.ts" },
  ];
  const result = await analyze(
    env,
    job,
    collect([file], 1),
    [],
    goodClient(),
    async (url, opts) => {
      assert.equal(url, "https://api.openai.com/v1/responses");
      const p = JSON.parse(opts.body);
      assert.equal(p.store, false);
      assert.deepEqual(p.tools, []);
      assert.ok(p.text.format.strict);
      return Response.json(output([finding, ...invalid]));
    },
  );
  assert.equal(result.comments.length, 1);
  assert.equal(result.rejected, 5);
  assert.deepEqual(result.tags, ["ts/correctness"]);
});
test("partial reviews describe exclusions; never claim clean from blank or rejected findings", async () => {
  let posted;
  const client = {
    ...goodClient(),
    pr: async () => ({ ...pr, changed_files: 2 }),
    diff: async () => ({ files: [] }),
    post: async (p) => {
      posted = p;
    },
  };
  assert.equal(
    await runJob(job, notes, client, env, async () => {
      assert.fail("must not call model with empty scope");
    }),
    "published",
  );
  assert.match(posted.body, /0 of 2/);
  assert.match(posted.body, /reviewed portion/);
  assert.equal(posted.commit_id, head);
  assert.equal(posted.event, "COMMENT");
});
test("stale, retargeted or closed review does not publish at any check", async () => {
  for (const n of [1, 2, 3]) {
    let seen = 0;
    const client = {
      ...goodClient(),
      pr: async () =>
        ++seen === n ? { ...pr, head: { sha: "f".repeat(40) } } : pr,
      post: () => assert.fail(),
    };
    assert.equal(await runJob(job, notes, client, env, model), "stale");
  }
});
test("lost GitHub write response reconciles same marker without double posting or model call", async () => {
  let published = false,
    posts = 0,
    calls = 0;
  const client = {
    ...goodClient(),
    prior: async () => published,
    post: async () => {
      posts++;
      published = true;
      throw new Error("no response");
    },
  };
  assert.equal(
    await runJob(job, notes, client, env, async () => {
      calls++;
      return model();
    }),
    "already-published",
  );
  assert.equal(
    await runJob(job, notes, client, env, model),
    "already-published",
  );
  assert.equal(posts, 1);
  assert.equal(calls, 1);
});
test("refusals and truncated model responses are not clean reviews", async () => {
  const client = { ...goodClient(), post: () => assert.fail() };
  for (const data of [
    { status: "incomplete", output: [] },
    {
      status: "completed",
      output: [{ type: "message", content: [{ type: "refusal" }] }],
    },
  ]) {
    await assert.rejects(
      runJob(job, notes, client, env, async () => Response.json(data)),
    );
  }
});

test("an entire omitted hunk is a coverage gap, even when the returned hunk parses", () => {
  assert.equal(
    collect([{ ...file, additions: 12, deletions: 9 }], 1).covered,
    0,
  );
  assert.equal(
    collect([{ ...file, additions: 1, deletions: 1 }], 1).covered,
    1,
  );
});
test("changed target branch is re-pinned at every publication boundary without a new webhook", async () => {
  for (const point of [1, 2, 3]) {
    let n = 0;
    const newer = "f".repeat(40);
    const client = {
      ...goodClient(),
      pr: async () =>
        ++n === point ? { ...pr, base: { ...pr.base, sha: newer } } : pr,
      post: () => assert.fail(),
    };
    assert.deepEqual(await runJob(job, notes, client, env, model), {
      repin: newer,
    });
  }
});

test("publication rate limiting retries the validated result, not a paid inference", async () => {
  let paid = 0,
    posts = 0;
  const client = {
    ...goodClient(),
    post: async () => {
      if (++posts === 1)
        throw Object.assign(new Error("limited"), {
          status: 429,
          retryAfter: 1,
        });
    },
  };
  assert.equal(
    await runJob(job, notes, client, env, async () => {
      paid++;
      return model();
    }),
    "published",
  );
  assert.equal(posts, 2);
  assert.equal(paid, 1);
});
test("long publication outage or interrupted publication parks for explicit redelivery", async () => {
  let paid = 0,
    posts = 0;
  const inference = async () => {
    paid++;
    return model();
  };
  const client = {
    ...goodClient(),
    post: async () => {
      posts++;
      throw Object.assign(new Error("limited"), {
        status: 429,
        retryAfter: 60_000,
      });
    },
  };
  assert.deepEqual(await runJob(job, notes, client, env, inference), {
    needsRedelivery: true,
  });
  assert.deepEqual(
    await runJob(job, { ...notes, prepared: true }, client, env, inference),
    { needsRedelivery: true },
  );
  assert.equal(paid, 1);
  assert.equal(posts, 1);
});
