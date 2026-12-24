import test from "node:test";
import assert from "node:assert/strict";
import { authentic, webhook, workItem, readBounded } from "../src/hooks.js";
import {
  anchorMap,
  prepareCandidate,
  collect,
  verifyReport,
} from "../src/review.js";
import { runJob } from "../src/job.js";
import { githubReceipt } from "../src/agents.js";
import { renderReview } from "../src/presentation.js";
import {
  event,
  head,
  base,
  mergeBase,
  secret,
  signature,
  patch,
  file,
  finding,
  fakeAgents,
  savedStore,
  goodClient,
  draftReport,
  verdictReport,
} from "./fixtures.js";
const env = {
  GITHUB_WEBHOOK_SECRET: secret,
  GITHUB_APP_ID: "1",
  GITHUB_PRIVATE_KEY: "dummy",
  OPENAI_API_KEY: "dummy",
};
const req = (body, headers = {}) =>
  new Request("https://test/github", { method: "POST", body, headers });
const job = workItem(event());
const pr = event().pull_request;
const pinned = { ...job, mergeBase, total: 1 };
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

test("label-driven reviews preserve opt-in stable-review operation", () => {
  const e = event();
  assert.equal(workItem(e, "label"), null);
  e.action = "labeled";
  e.label = { name: "adversarial-review" };
  assert.equal(workItem(e, "label").kind, "review");
  e.label.name = "unrelated";
  assert.equal(workItem(e, "label"), null);
});
test("anchor validation rejects clipped and missing hunks", () => {
  assert.equal(anchorMap(patch).get("LEFT:2"), "  return rows[0];");
  assert.equal(anchorMap("@@ -3,2 +3,2 @@\n-a\n+b"), null);
  assert.equal(anchorMap("@@ -0,0 +1 @@\n+new").get("RIGHT:1"), "new");
});
test("two real API-shaped sessions publish concise verified findings and a full artifact", async () => {
  const fake = fakeAgents(),
    store = savedStore(),
    posted = [],
    artifacts = [];
  const client = {
    ...goodClient(),
    post: async (p) => posted.push(p),
    artifact: async (...args) => artifacts.push(args),
  };
  assert.equal(await runJob(job, store, client, env, fake.fetch), "published");
  assert.equal(fake.created.length, 2);
  assert.equal(fake.prompts[0].phase, "reviewer");
  assert.equal(fake.prompts[1].phase, "verifier");
  assert.ok(fake.prompts[1].input.candidates.length);
  assert.equal(posted.length, 1);
  assert.match(posted[0].body, /\*\*PR review · `/);
  assert.match(posted[0].body, /\*\*First match is skipped\.\*\*/);
  assert.match(posted[0].body, /<code>app\.ts:2<\/code>/);
  assert.match(posted[0].body, /Read the first result/);
  assert.doesNotMatch(posted[0].body, /<h3>|```mermaid|Lookup now selects/);
  assert.match(posted[0].body, /reported inspecting \*\*1 of 1\*\*/);
  assert.equal(posted[0].comments[0].line, 2);
  assert.equal(posted[0].commit_id, head);
  assert.equal(posted[0].event, "COMMENT");
  assert.match(posted[0].comments[0].body, /Counterevidence checked/);
  assert.match(posted[0].comments[0].body, /openai-pr-review:finding:/);
  assert.equal(artifacts.length, 1);
  assert.match(artifacts[0][1], /Walkthrough/);
  assert.match(artifacts[0][1], /```mermaid/);
  assert.match(artifacts[0][1], /Counterevidence checked/);
  assert.deepEqual(store.memory[0].slice(1), [
    ["ts/correctness"],
    {
      path: "app.ts",
      note: "Single-row callers rely on the first-row lookup contract.",
    },
  ]);
  assert.equal(fake.vaults.size, 0);
  assert.equal(fake.sessions.size, 0);
  assert.ok(!JSON.stringify(store.state).includes("reader-fixture"));
  assert.ok(!JSON.stringify(store.state).includes(finding.body));
});
test("native summary prioritizes five confirmed findings without discarding long evidence or other inline comments", () => {
  const files = Array.from({ length: 7 }, (_, i) => ({
    ...file,
    filename: "src/file" + i + ".ts",
  }));
  const scope = collect(files, files.length);
  const j = { ...pinned, total: files.length };
  const report = draftReport(j, [], {
    reviewed_paths: files.map((f) => f.filename),
    learning: null,
  });
  const summaries = files.map((f, i) => ({
    path: f.filename,
    line: 2,
    side: i === 6 ? "LEFT" : "RIGHT",
    severity: i >= 5 ? "high" : "medium",
    title: "Finding " + i,
    body: i === 5 ? "Long evidence ".repeat(80) : "Explain impact and fix.",
  }));
  const comments = summaries.map((f) => ({
    path: f.path,
    side: f.side,
    line: f.line,
    body: f.body,
  }));
  const rendered = renderReview(
    j,
    { report, findings: [], learning: null },
    {
      reads: new Map(files.map((f) => [head + ":" + f.filename, true])),
      patchRead: true,
    },
    scope,
    {
      comments,
      summaries,
      withheld: 0,
      repeated: 0,
      risk: report.risk,
    },
    "<!-- review marker -->",
  );
  assert.match(rendered.review.body, /\*\*Finding 5\.\*\*/);
  assert.match(
    rendered.review.body,
    /src\/file6\.ts:2<\/code> \(removed line\)/,
  );
  assert.ok(
    rendered.review.body.indexOf("Finding 5") <
      rendered.review.body.indexOf("Finding 0"),
  );
  assert.match(rendered.review.body, /2 more confirmed findings/);
  assert.match(rendered.review.body, /full impact and correction/);
  assert.doesNotMatch(rendered.review.body, /Long evidence|Finding 4/);
  assert.equal(rendered.review.comments.length, 7);
  assert.match(rendered.artifact, /Long evidence/);
  assert.match(rendered.artifact, /src\/file4\.ts/);
  assert.match(rendered.review.body, /<!-- review marker -->/);
});
test("a 45-file PR is not limited to 30 files and uses separate caller/test subagents", async () => {
  const files = Array.from({ length: 45 }, (_, i) => ({
    ...file,
    filename: "src/file" + i + ".ts",
  }));
  const f = { ...finding, path: files.at(-1).filename };
  const fake = fakeAgents({
    draft: (j) =>
      draftReport(j, [f], {
        learning: null,
        reviewed_paths: files.map((x) => x.filename),
        changes: [
          {
            area: "Module",
            description: "Adjust lookup.",
            files: files.map((x) => x.filename),
          },
        ],
      }),
  });
  const store = savedStore(),
    posted = [];
  const client = {
    ...goodClient({ ...pr, changed_files: 45 }),
    files: async () => files,
    post: async (p) => posted.push(p),
  };
  assert.equal(await runJob(job, store, client, env, fake.fetch), "published");
  assert.equal(fake.prompts[0].parallel, true);
  assert.equal(posted[0].comments[0].path, "src/file44.ts");
  assert.match(posted[0].body, /45 of 45/);
  assert.match(
    posted[0].body,
    /2 subagent\(s\) returned recorded GitHub reads/,
  );
  assert.ok(fake.calls.some((x) => x.path.endsWith("/child_callers/items")));
  assert.ok(fake.calls.some((x) => x.path.endsWith("/child_tests/items")));
});
test("partial coverage lists unread paths and never calls a partial review clean", async () => {
  const fake = fakeAgents({
    draft: (j) =>
      draftReport(j, [], {
        status: "partial",
        learning: null,
        reviewed_paths: [],
        unread_paths: [{ path: "app.ts", reason: "Binary patch unavailable." }],
      }),
  });
  const posted = [];
  assert.equal(
    await runJob(
      job,
      savedStore(),
      { ...goodClient(), post: async (p) => posted.push(p) },
      env,
      fake.fetch,
    ),
    "published",
  );
  assert.equal(fake.created.length, 1); // no candidates or learning
  assert.match(posted[0].body, /0 of 1/);
  assert.match(posted[0].body, /Incomplete coverage/);
  assert.match(posted[0].body, /Binary patch unavailable/);
});
test("independent verdict without recorded pinned source read withholds the finding and learning", async () => {
  const fake = fakeAgents({ noReads: true }),
    posted = [],
    store = savedStore();
  assert.equal(
    await runJob(
      job,
      store,
      { ...goodClient(), post: async (p) => posted.push(p) },
      env,
      fake.fetch,
    ),
    "published",
  );
  assert.equal(posted[0].comments.length, 0);
  assert.match(posted[0].body, /1 withheld/);
  assert.equal(store.memory[0][2], null);
});
test("source check must also match independently fetched blob digest and exact line", async () => {
  const fake = fakeAgents(),
    posted = [];
  const client = {
    ...goodClient(),
    source: async () => ({
      type: "file",
      path: "app.ts",
      sha: "a".repeat(40),
      encoding: "base64",
      content: Buffer.from("bad").toString("base64"),
      size: 3,
    }),
    post: async (p) => posted.push(p),
  };
  assert.equal(
    await runJob(job, savedStore(), client, env, fake.fetch),
    "published",
  );
  assert.equal(posted[0].comments.length, 0);
});
test("complete omitted hunk, mismatched line evidence, and untrusted citation are withheld", async () => {
  for (const f of [
    { ...file, additions: 12, deletions: 9 },
    { ...file, patch: patch.replace("rows[1]", "rows[4]") },
  ]) {
    const fake = fakeAgents(),
      posted = [];
    assert.equal(
      await runJob(
        job,
        savedStore(),
        {
          ...goodClient(),
          files: async () => [f],
          post: async (p) => posted.push(p),
        },
        env,
        fake.fetch,
      ),
      "published",
    );
    assert.equal(posted[0].comments.length, 0);
  }
  const receipt = githubReceipt(
    {
      type: "mcp_call",
      status: "completed",
      error: null,
      name: "get_file_contents",
      arguments: {
        owner: "someone",
        repo: "different",
        sha: head,
        path: "app.ts",
      },
      output: { content: [{ type: "text", text: finding.evidence }] },
    },
    pinned,
  );
  assert.equal(receipt, null);
});
test("missing or duplicate verifier decision stops publication; no silent shallow fallback", async () => {
  const fake = fakeAgents({
    verdict: (j, d) => verdictReport(j, d, { decisions: [] }),
  });
  assert.deepEqual(
    await runJob(
      job,
      savedStore(),
      { ...goodClient(), post: () => assert.fail() },
      env,
      fake.fetch,
    ),
    { needsRedelivery: true },
  );
  assert.equal(fake.created.length, 2);
  assert.equal(fake.sessions.size, 0);
  assert.equal(fake.vaults.size, 0);
});
test("uncertain or previously reported candidates remain out of the PR thread", async () => {
  for (const previous of [false, true]) {
    const remembered = [
      { id: "123456abcdef", path: "app.ts", body: "First match skipped" },
    ];
    const fake = fakeAgents({
      verdict: (j, d) => {
        const v = verdictReport(j, d);
        v.decisions[0].verdict = previous ? "confirmed" : "uncertain";
        v.decisions[0].previous_finding_id = previous ? remembered[0].id : null;
        return v;
      },
    });
    const posted = [];
    await runJob(
      job,
      savedStore(),
      {
        ...goodClient(),
        remembered: async () => remembered,
        post: async (p) => posted.push(p),
      },
      env,
      fake.fetch,
    );
    assert.equal(posted[0].comments.length, 0);
    assert.match(
      posted[0].body,
      previous ? /1 previously reported/ : /1 withheld/,
    );
  }
});
test("an accepted session whose create reply is lost is rediscovered, not repurchased", async () => {
  const fake = fakeAgents({ loseSessionResponseOnce: true }),
    store = savedStore(),
    posted = [];
  const client = { ...goodClient(), post: async (p) => posted.push(p) };
  assert.ok((await runJob(job, store, client, env, fake.fetch)).wait);
  assert.equal(fake.created.length, 1);
  assert.equal(store.state.reviewer, undefined);
  assert.equal(await runJob(job, store, client, env, fake.fetch), "published");
  assert.equal(fake.created.length, 2);
  assert.equal(posted.length, 1);
});
test("publication 429 retries finished sessions: two posts, only one reviewer and one verifier", async () => {
  const fake = fakeAgents(),
    store = savedStore();
  let posts = 0;
  const client = {
    ...goodClient(),
    post: async () => {
      if (++posts === 1)
        throw Object.assign(new Error("rate limit"), {
          status: 429,
          retryAfter: 1000,
        });
    },
  };
  assert.ok((await runJob(job, store, client, env, fake.fetch)).wait);
  assert.equal(await runJob(job, store, client, env, fake.fetch), "published");
  assert.equal(posts, 2);
  assert.equal(fake.created.length, 2);
});
test("ambiguous publication is not blindly reposted; reconcile marker after restart", async () => {
  const fake = fakeAgents(),
    store = savedStore();
  let posts = 0,
    published = false;
  const client = {
    ...goodClient(),
    prior: async () => published,
    post: async () => {
      posts++;
      throw Error("lost response");
    },
  };
  assert.ok((await runJob(job, store, client, env, fake.fetch)).wait);
  assert.ok((await runJob(job, store, client, env, fake.fetch)).wait);
  published = true;
  assert.equal(await runJob(job, store, client, env, fake.fetch), "published");
  assert.equal(posts, 1);
  assert.equal(fake.created.length, 2);
});
test("active sessions are cleaned up when target moves or head changes; no stale review", async () => {
  for (const movedBase of [true, false]) {
    const fake = fakeAgents({ turnStatus: () => "in_progress" }),
      store = savedStore();
    let current = pr;
    const client = {
      ...goodClient(),
      pr: async () => current,
      post: () => assert.fail(),
    };
    assert.ok((await runJob(job, store, client, env, fake.fetch)).wait);
    current = movedBase
      ? { ...pr, base: { ...pr.base, sha: "f".repeat(40) } }
      : { ...pr, head: { sha: "f".repeat(40) } };
    const result = await runJob(job, store, client, env, fake.fetch);
    assert.deepEqual(
      result,
      movedBase
        ? { repin: { base: "f".repeat(40), baseRef: "main" } }
        : "stale",
    );
    assert.equal(fake.created.length, 1);
    assert.equal(fake.sessions.size, 0);
    assert.equal(fake.vaults.size, 0);
  }
});
test("failed, cancelled, waiting or malformed agent report does not publish a clean review", async () => {
  for (const status of ["failed", "cancelled", "waiting"]) {
    const fake = fakeAgents({ turnStatus: () => status });
    assert.deepEqual(
      await runJob(
        job,
        savedStore(),
        { ...goodClient(), post: () => assert.fail() },
        env,
        fake.fetch,
      ),
      { needsRedelivery: true },
    );
    assert.equal(fake.created.length, 1);
    assert.equal(fake.sessions.size, 0);
  }
});

test("a nominal diff call and model-reported coverage without pinned reads stays partial", async () => {
  const fake = fakeAgents({
      noReads: true,
      draft: (j) => draftReport(j, [], { learning: null }),
    }),
    posted = [];
  assert.equal(
    await runJob(
      job,
      savedStore(),
      { ...goodClient(), post: async (p) => posted.push(p) },
      env,
      fake.fetch,
    ),
    "published",
  );
  assert.match(posted[0].body, /Incomplete coverage/);
  assert.match(posted[0].body, /No pinned source receipt/);
  assert.match(posted[0].body, /No publishable new findings/);
});
test("finished reviewer history is not repeatedly downloaded while verifier works", async () => {
  let pending = true;
  const fake = fakeAgents({
      turnStatus: (r) =>
        r.phase === "verifier" && pending ? "in_progress" : "completed",
    }),
    store = savedStore();
  const client = goodClient();
  assert.ok((await runJob(job, store, client, env, fake.fetch)).wait);
  const route = "/agents/sessions/" + store.state.reviewer + "/items";
  assert.equal(fake.calls.filter((x) => x.path === route).length, 1);
  for (let i = 0; i < 4; i++)
    assert.ok((await runJob(job, store, client, env, fake.fetch)).wait);
  assert.equal(fake.calls.filter((x) => x.path === route).length, 1);
  pending = false;
  assert.equal(await runJob(job, store, client, env, fake.fetch), "published");
  assert.equal(fake.calls.filter((x) => x.path === route).length, 2);
});
test("native Artifact 503 recovers after published review without new sessions or lost findings", async () => {
  const fake = fakeAgents(),
    store = savedStore();
  let posts = 0,
    puts = 0,
    published = false,
    art = "";
  const client = {
    ...goodClient(),
    prior: async () => published,
    remembered: async () =>
      published
        ? [{ id: "fedcba987654", path: "app.ts", body: "just posted" }]
        : [],
    post: async () => {
      posts++;
      published = true;
    },
    artifact: async (n, b) => {
      puts++;
      if (puts === 1)
        throw Object.assign(new Error("offline"), { status: 503 });
      art = b;
    },
  };
  assert.ok((await runJob(job, store, client, env, fake.fetch)).wait);
  assert.equal(await runJob(job, store, client, env, fake.fetch), "published");
  assert.equal(posts, 1);
  assert.equal(puts, 2);
  assert.equal(fake.created.length, 2);
  assert.match(art, /First match is skipped/);
  assert.equal(fake.sessions.size, 0);
});
test("lost native Artifact response reconciles via its commit-associated identity", async () => {
  const fake = fakeAgents(),
    store = savedStore();
  let posted = false,
    puts = 0,
    artifact = false;
  const client = {
    ...goodClient(),
    prior: async () => posted,
    post: async () => {
      posted = true;
    },
    artifactPosted: async () => artifact,
    artifact: async () => {
      puts++;
      artifact = true;
      throw Error("lost response");
    },
  };
  assert.ok((await runJob(job, store, client, env, fake.fetch)).wait);
  assert.equal(await runJob(job, store, client, env, fake.fetch), "published");
  assert.equal(puts, 1);
  assert.equal(fake.created.length, 2);
});
test("bad budget/mode fails closed before webhook enqueue", async () => {
  const raw = JSON.stringify(event());
  for (const settings of [
    { REVIEW_MODE: "typo" },
    { REVIEW_BUDGET_CENTS: "NaN" },
    { VERIFY_BUDGET_CENTS: "0" },
  ])
    assert.equal(
      (
        await webhook(
          req(raw, {
            "x-hub-signature-256": signature(raw),
            "x-github-event": "pull_request",
          }),
          { ...env, ...settings },
        )
      ).status,
      503,
    );
});
