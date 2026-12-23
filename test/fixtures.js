import { createHash, createHmac } from "node:crypto";
import assert from "node:assert/strict";
export const base = "b".repeat(40),
  head = "a".repeat(40),
  mergeBase = "d".repeat(40),
  secret = "fixture secret only";
export const content = "function lookup(rows) {\n  return rows[1];\n}\n";
export const oldContent = content.replace("rows[1]", "rows[0]");
export const blob = (path = "app.ts", sha = head) => {
  const data = Buffer.from(sha === mergeBase ? oldContent : content);
  return {
    type: "file",
    path,
    encoding: "base64",
    size: data.length,
    sha: createHash("sha1")
      .update("blob " + data.length + "\0")
      .update(data)
      .digest("hex"),
    content: data.toString("base64"),
  };
};
export function event(number = 7, repo = 18, installation = 25) {
  return {
    action: "opened",
    number,
    repository: { id: repo, name: "demo", owner: { login: "sample" } },
    installation: { id: installation },
    pull_request: {
      number,
      state: "open",
      merged: false,
      draft: false,
      changed_files: 1,
      head: { sha: head },
      base: { sha: base, ref: "main", repo: { id: repo } },
    },
  };
}
export const signature = (s) =>
  "sha256=" + createHmac("sha256", secret).update(s).digest("hex");
export const patch =
  "@@ -1,2 +1,2 @@\n function lookup(rows) {\n-  return rows[0];\n+  return rows[1];";
export const file = {
  filename: "app.ts",
  sha: blob().sha,
  patch,
  additions: 1,
  deletions: 1,
  status: "modified",
};
export const finding = {
  path: "app.ts",
  line: 2,
  side: "RIGHT",
  category: "correctness",
  severity: "high",
  title: "First match is skipped",
  body: "A single-row query now returns undefined. Read the first result to preserve the lookup contract.",
  evidence: "  return rows[1];",
};
export const citation = {
  path: "app.ts",
  revision: "head",
  line: 2,
  evidence: finding.evidence,
};
const identity = (j, status = "complete") => ({
  status,
  head: j.head,
  base_tip: j.base,
  merge_base: j.mergeBase,
  changed_files: j.total,
});
export function draftReport(j, findings = [finding], overrides = {}) {
  return {
    ...identity(j),
    walkthrough: "Lookup now selects the second result.",
    changes: [
      {
        area: "Lookup",
        description: "Change selected row.",
        files: ["app.ts"],
      },
    ],
    flow: ["Read rows", "Select match"],
    reviewed_paths: ["app.ts"],
    unread_paths: [],
    risk: {
      level: "high",
      explanation: "Single-row queries return no result.",
    },
    findings,
    learning: {
      path: "app.ts",
      note: "Single-row callers rely on the first-row lookup contract.",
      source: citation,
    },
    ...overrides,
  };
}
export function verdictReport(j, draft, overrides = {}) {
  return {
    ...identity(j),
    risk: { level: "high", explanation: "Single-row lookup regresses." },
    decisions: draft.candidates.map((f) => ({
      candidate_id: f.candidate_id,
      verdict: "confirmed",
      confidence: "high",
      introduced_by_patch: true,
      previous_finding_id: null,
      trigger: "A query returns a single row.",
      explanation: "Index one is absent for a single row.",
      counterevidence:
        "No length check or fallback preserves the first result.",
      source_checks: [
        { ...citation, path: f.path, line: f.line, evidence: f.evidence },
      ],
    })),
    learning_confirmed: !!draft.learning,
    learning_source: draft.learning?.source || null,
    ...overrides,
  };
}
export function savedStore() {
  const memory = [];
  return {
    state: {},
    memory,
    save: async function (p) {
      Object.assign(this.state, p);
    },
    topics: async () => ({ topics: [], facts: [] }),
    stage: async (...args) => memory.push(args),
    promote: async () => {},
  };
}
export function goodClient(pr = event().pull_request) {
  return {
    pr: async () => pr,
    prior: async () => false,
    diff: async () => ({ merge_base_commit: { sha: mergeBase } }),
    files: async () => [file],
    source: async (path, sha) => blob(path, sha),
    readToken: async () => "reader-fixture",
    remembered: async () => [],
    post: async () => {},
    artifact: async () => {},
    artifactPosted: async () => false,
  };
}
export function fakeAgents(options = {}) {
  const calls = [],
    sessions = new Map(),
    vaults = new Map(),
    credentials = new Map(),
    prompts = [],
    created = [];
  let serial = 0;
  const page = (data) =>
    Response.json({
      object: "list",
      data,
      has_more: false,
      last_id: data.at(-1)?.id || null,
    });
  async function handle(request) {
    const u = new URL(request.url);
    assert.equal(u.host, "api.openai.com");
    const path = u.pathname.replace(/^\/v1/, "");
    assert.equal(request.headers.get("OpenAI-Beta"), "agents=v1");
    assert.notEqual(path, "/responses");
    calls.push({ method: request.method, path });
    const param = u.searchParams.get("metadata[request_id]");
    const route = path.split("/"),
      map =
        path === "/vaults"
          ? vaults
          : path === "/agents/sessions"
            ? sessions
            : path.endsWith("/credentials")
              ? credentials
              : null;
    if (map && request.method === "GET")
      return page(
        [...map.values()].filter((x) => x.metadata.request_id === param),
      );
    if (map && request.method === "POST") {
      const b = await request.json();
      assert.match(
        b.metadata.request_id,
        /-(vault|credential|reviewer|verifier)$/,
      );
      if (options.rateLimitOnce && path === "/agents/sessions") {
        options.rateLimitOnce = false;
        return new Response(null, {
          status: 429,
          headers: { "retry-after": "1" },
        });
      }
      const id =
        (map === sessions ? "sess" : map === vaults ? "vault" : "cred") +
        "_" +
        ++serial;
      if (map === credentials) {
        assert.equal(b.auth.type, "static_bearer");
        assert.equal(
          b.auth.mcp_server_url,
          "https://api.githubcopilot.com/mcp/readonly",
        );
        assert.match(b.auth.token, /^reader-fixture/);
        assert.ok(vaults.has(route[2]));
      }
      const row = { id, metadata: b.metadata };
      if (map === credentials) row.vault = route[2];
      if (map === sessions) {
        assert.equal(b.agent_id, "openai-code-review-v1");
        assert.deepEqual(b.environment, { type: "none" });
        assert.deepEqual(Object.keys(b.agent.text.format).sort(), [
          "schema",
          "type",
        ]);
        assert.equal(b.agent.instructions, undefined);
        assert.equal(b.agent.tools, undefined);
        assert.equal(b.agent.text.format.type, "json_schema");
        assert.ok(b.agent.text.format.schema.properties);
        assert.equal(b.vault_ids.length, 1);
        assert.ok(vaults.has(b.vault_ids[0]));
        assert.ok(!b.input.includes("reader-fixture"));
        assert.ok(b.spend_control.limit > 0);
        assert.deepEqual(b.expires_after, {
          anchor: "last_active_at",
          minutes: 60,
        });
        const m =
          /Review https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)\.\nmerge_base=([a-f0-9]{40}), base_tip=([a-f0-9]{40}),\nhead=([a-f0-9]{40}), changed_files=(\d+)/.exec(
            b.input,
          );
        assert.ok(m, "full immutable inputs");
        row.j = {
          owner: m[1],
          name: m[2],
          number: Number(m[3]),
          mergeBase: m[4],
          base: m[5],
          head: m[6],
          total: Number(m[7]),
        };
        row.phase = b.metadata.request_id.endsWith("-reviewer")
          ? "reviewer"
          : "verifier";
        row.input = JSON.parse(b.input.slice(b.input.lastIndexOf("\n") + 1));
        row.parallel = b.agent.multi_agent.enabled;
        prompts.push(row);
        created.push(id);
        row.report =
          row.phase === "reviewer"
            ? options.draft?.(row.j) || draftReport(row.j)
            : options.verdict?.(row.j, row.input) ||
              verdictReport(row.j, row.input);
      }
      map.set(id, row);
      if (map === sessions && options.loseSessionResponseOnce) {
        options.loseSessionResponseOnce = false;
        // Resource was accepted but the response connection failed.
        throw new Error("injected lost session response");
      }
      if (map === sessions && options.malformedSessionOnce) {
        options.malformedSessionOnce = false;
        return Response.json({});
      }
      return Response.json({ id, metadata: row.metadata });
    }
    if (request.method === "DELETE") {
      if (route[1] === "vaults") {
        const id = route[2];
        vaults.delete(id);
        // The real vault deletes/archives attached credentials.
        for (const [key, c] of credentials)
          if (c.vault === id) credentials.delete(key);
      } else sessions.delete(route[3]);
      return new Response(null, { status: 204 });
    }
    if (route[1] !== "agents" || route[2] !== "sessions")
      throw new Error("unexpected API path " + path);
    const row = sessions.get(route[3]);
    assert.ok(row, "known session");
    const turnId = "turn_" + row.id;
    if (route[4] === "turns") {
      const status = options.turnStatus?.(row) || "completed";
      return page([
        { id: turnId, session_id: row.id, subagent_id: null, status },
      ]);
    }
    const j = row.j;
    const read = (path = "app.ts", sha = j.head) => ({
      id: "read_" + path,
      turn_id: turnId,
      type: "mcp_call",
      status: "completed",
      error: null,
      server_label: "github",
      name: "get_file_contents",
      arguments: { owner: j.owner, repo: j.name, path, sha },
      output: {
        content: [
          {
            type: "resource",
            resource: { text: sha === mergeBase ? oldContent : content },
          },
        ],
      },
    });
    if (route[4] === "subagents" && route.length === 5)
      return page(
        row.parallel ? [{ id: "child_callers" }, { id: "child_tests" }] : [],
      );
    if (route[4] === "subagents" && route[6] === "items") {
      const paths = row.report.reviewed_paths || [];
      const mid = Math.ceil(paths.length / 2);
      const subset =
        route[5] === "child_callers" ? paths.slice(0, mid) : paths.slice(mid);
      return page(
        subset.map((p) => ({ ...read(p), turn_id: "child_turn_" + route[5] })),
      );
    }
    if (route[4] === "items") {
      const items = [
        {
          id: "patch",
          turn_id: turnId,
          type: "mcp_call",
          status: "completed",
          error: null,
          server_label: "github",
          name: "pull_request_read",
          arguments: {
            owner: j.owner,
            repo: j.name,
            pullNumber: j.number,
            method: "get_files",
          },
          output: { content: [{ type: "text", text: "diff" }] },
        },
        ...(options.noReads || row.parallel
          ? []
          : [
              read(),
              ...(
                (row.phase === "verifier"
                  ? row.input.candidates
                  : row.report.findings) || []
              )
                .filter((f) => f.path !== "app.ts")
                .map((f) => read(f.path)),
            ]),
        {
          id: "msg",
          turn_id: turnId,
          type: "message",
          phase: "final_answer",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: JSON.stringify(row.report) }],
        },
      ];
      return page(items);
    }
    if (route[4] === "events") return new Response(null, { status: 202 });
    throw Error("unexpected OpenAI API " + path);
  }
  return {
    calls,
    sessions,
    vaults,
    credentials,
    prompts,
    created,
    handle,
    fetch: (url, opts) => handle(new Request(url, opts)),
  };
}
