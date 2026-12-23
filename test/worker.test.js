import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { Miniflare } from "miniflare";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  event,
  head,
  base,
  obj,
  secret,
  signature,
  file,
  output,
} from "./fixtures.js";

test(
  "real Worker: signed webhook → durable alarm → review; merge memory survives restart and stays isolated",
  { timeout: 100_000 },
  async (t) => {
    const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const roomState = await mkdtemp(join(tmpdir(), "pr-review-room-"));
    const prs = new Map(),
      mem = [],
      reviews = new Map(),
      calls = [];
    function put(n, r = 18, i = 25) {
      const e = event(n, r, i);
      e.repository.name = "repo" + r;
      prs.set(r + ":" + n, e.pull_request);
      return e;
    }
    const dir = ".cloudflare/output/v1/workers/default";
    const config = JSON.parse(
      await readFile(dir + "/worker.config.json", "utf8"),
    );
    const module = config.manifest.mainModule;
    config.manifest = {
      mainModule: module,
      modulesRoot: process.cwd() + "/" + dir + "/bundle",
      modules: {
        [module]: {
          type: "esm",
          contents: await readFile(dir + "/bundle/" + module, "utf8"),
        },
      },
    };
    for (const [k, v] of Object.entries({
      GITHUB_WEBHOOK_SECRET: secret,
      GITHUB_APP_ID: "31",
      GITHUB_PRIVATE_KEY: keys.privateKey.export({
        format: "pem",
        type: "pkcs1",
      }),
      OPENAI_API_KEY: "fixture",
    })) {
      assert.equal(config.env[k].type, "secret");
      config.env[k] = { type: "text", value: v };
    }
    let failOnce = false,
      gate = null;
    const handler = async (req) => {
      const u = new URL(req.url);
      calls.push(req.method + " " + u.pathname);
      if (u.host === "api.openai.com") {
        if (failOnce) {
          failOnce = false;
          return new Response(null, {
            status: 429,
            headers: { "retry-after": "1" },
          });
        }
        const payload = await req.json();
        assert.equal(payload.store, false);
        mem.push(JSON.parse(payload.input).historicalReviewTopics);
        return Response.json(output());
      }
      assert.equal(u.host, "api.github.com");
      if (u.pathname === "/app" || u.pathname.endsWith("/access_tokens")) {
        const jwt = req.headers.get("authorization").slice(7).split(".");
        assert.equal(jwt.length, 3);
        assert.ok(
          verify(
            "RSA-SHA256",
            Buffer.from(jwt.slice(0, 2).join(".")),
            keys.publicKey,
            Buffer.from(jwt[2], "base64url"),
          ),
        );
        if (u.pathname === "/app")
          return Response.json({ id: 31, slug: "test-review" });
        const b = await req.json();
        assert.equal(b.repository_ids.length, 1);
        assert.deepEqual(b.permissions, {
          contents: "read",
          pull_requests: "write",
        });
        return Response.json({ token: "fake-install" });
      }
      assert.equal(req.headers.get("authorization"), "Bearer fake-install");
      const parts = u.pathname.split("/"),
        r = Number(parts[3].slice(4)),
        n = Number(parts[5]),
        k = r + ":" + n;
      if (parts[4] === "compare") {
        assert.ok(
          [base, "c".repeat(40)].some((b) => parts[5] === b + "..." + head),
        );
        return Response.json({ files: [file] });
      }
      if (parts[4] === "git") {
        const content = "function lookup(rows) {\n  return rows[1];\n";
        return Response.json({
          sha: obj,
          encoding: "base64",
          size: Buffer.byteLength(content),
          content: Buffer.from(content).toString("base64"),
        });
      }
      if (parts[4] === "pulls" && parts.length === 6) {
        const priorSnapshot = structuredClone(prs.get(k));
        if (gate?.key === k) {
          const g = gate;
          gate = null;
          g.signal();
          await g.released;
        }
        return Response.json(priorSnapshot);
      }
      if (parts[6] === "reviews") {
        if (req.method === "GET") return Response.json(reviews.get(k) || []);
        const review = await req.json();
        assert.equal(review.comments[0].line, 2);
        assert.equal(review.event, "COMMENT");
        assert.equal(review.commit_id, head);
        reviews.set(k, [
          ...(reviews.get(k) || []),
          { ...review, user: { login: "test-review[bot]", type: "Bot" } },
        ]);
        return Response.json({ id: 100 }, { status: 200 });
      }
      throw new Error("unexpected external path " + u.pathname);
    };
    const options = {
      resourcePersistencePath: roomState,
      workers: [
        { config, dev: { outboundService: { type: "fetcher", handler } } },
      ],
    };
    let mf = new Miniflare(options);
    t.after(async () => {
      await mf.dispose();
      await rm(roomState, { recursive: true, force: true });
    });
    async function send(e) {
      const raw = JSON.stringify(e);
      return (
        await mf.dispatchFetch("https://test/github", {
          method: "POST",
          body: raw,
          headers: {
            "x-hub-signature-256": signature(raw),
            "x-github-event": "pull_request",
          },
        })
      ).status;
    }
    async function waitFor(fn) {
      for (let n = 0; n < 180; n++) {
        if (fn()) return;
        await sleep(130);
      }
      throw Error("timed out: " + JSON.stringify(calls.slice(-12)));
    }
    const e = put(7);
    assert.equal(await send(e), 202);
    assert.equal(await send(e), 202);
    await waitFor(() => reviews.has("18:7"));
    assert.equal(reviews.get("18:7").length, 1);
    assert.deepEqual(mem, [[]]);
    const e2 = put(8);
    assert.equal(await send(e2), 202);
    await waitFor(() => reviews.has("18:8"));
    assert.deepEqual(mem.at(-1), []);
    e.action = "closed";
    e.pull_request.state = "closed";
    e.pull_request.merged = true;
    assert.equal(await send(e), 202);
    await waitFor(
      () => calls.filter((c) => c.endsWith("/7/reviews")).length >= 4,
    );
    const e3 = put(9);
    assert.equal(await send(e3), 202);
    await waitFor(() => reviews.has("18:9"));
    assert.deepEqual(mem.at(-1), [
      { topic: "ts/correctness", mergedReviews: 1 },
    ]);
    await mf.dispose();
    mf = new Miniflare(options);
    assert.equal(await send(e2), 202);
    const e4 = put(10);
    assert.equal(await send(e4), 202);
    await waitFor(() => reviews.has("18:10"));
    assert.equal(reviews.get("18:8").length, 1);
    assert.equal(mem.at(-1)[0].mergedReviews, 1);
    const e5 = put(1, 19);
    assert.equal(await send(e5), 202);
    await waitFor(() => reviews.has("19:1"));
    assert.deepEqual(mem.at(-1), []);
    const isolated = put(11, 18, 26);
    assert.equal(await send(isolated), 202);
    await waitFor(() => reviews.has("18:11"));
    assert.deepEqual(mem.at(-1), []); // same repo id, different installation
    const staleBase = put(12),
      old = structuredClone(staleBase);
    staleBase.pull_request.base.sha = "c".repeat(40);
    failOnce = true;
    assert.equal(await send(old), 202);
    await waitFor(() => reviews.has("18:12"));
    assert.equal(reviews.get("18:12").length, 1);
    assert.ok(reviews.get("18:12")[0].body.includes("c".repeat(40)));
    assert.equal(failOnce, false);
    for (const [n, transition] of [
      [14, "ready_for_review"],
      [16, "reopened"],
    ]) {
      const current = put(n),
        original = structuredClone(current);
      if (transition === "ready_for_review") current.pull_request.draft = true;
      else current.pull_request.state = "closed";
      assert.equal(await send(original), 202);
      // Drain an unrelated later job in this same room to establish that the first skipped.
      assert.equal(await send(put(n + 1)), 202);
      await waitFor(() => reviews.has("18:" + (n + 1)));
      assert.equal(reviews.has("18:" + n), false);
      current.pull_request.draft = false;
      current.pull_request.state = "open";
      current.action = transition;
      assert.equal(await send(current), 202);
      await waitFor(() => reviews.has("18:" + n));
      assert.equal(reviews.get("18:" + n).length, 1);
    }

    for (const [n, transition] of [
      [20, "ready_for_review"],
      [21, "reopened"],
    ]) {
      const current = put(n),
        original = structuredClone(current);
      if (transition === "ready_for_review") current.pull_request.draft = true;
      else current.pull_request.state = "closed";
      const started = Promise.withResolvers(),
        release = Promise.withResolvers();
      gate = {
        key: "18:" + n,
        signal: started.resolve,
        released: release.promise,
      };
      assert.equal(await send(original), 202);
      await started.promise;
      current.pull_request.draft = false;
      current.pull_request.state = "open";
      current.action = transition;
      try {
        assert.equal(await send(current), 202);
      } finally {
        release.resolve();
      }
      await waitFor(() => reviews.has("18:" + n));
      assert.equal(reviews.get("18:" + n).length, 1);
    }
  },
);
