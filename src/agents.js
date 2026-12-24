// Managed Agents API transport and durable, recoverable resource creation.
// The built-in code-review agent supplies its own instructions and read-only MCP tools.
import { remoteJSON } from "./github.js";
import { createHash } from "node:crypto";

const ROOT = "https://api.openai.com/v1";
const AGENT = "openai-code-review-v1";
const MCP = "https://api.githubcopilot.com/mcp/readonly";
const safeId = (id) =>
  typeof id === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(id);
const sleep = (ms = 15_000) => ({ wait: ms });

export class ReviewError extends Error {}
function requireId(v) {
  if (!safeId(v)) throw new ReviewError("invalid resource ID");
  return v;
}
export function budget(env, key, fallback) {
  const n = Number(env[key] ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1 || n > 100_000)
    throw new ReviewError("invalid session budget");
  return n;
}
export class Agents {
  constructor(env, fetcher = fetch) {
    this.env = env;
    this.fetcher = fetcher;
  }
  async call(path, method = "GET", data, cap = 6_000_000) {
    return remoteJSON(
      this.fetcher,
      ROOT + path,
      {
        method,
        headers: {
          authorization: "Bearer " + this.env.OPENAI_API_KEY,
          "content-type": "application/json",
          "OpenAI-Beta": "agents=v1",
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      },
      "OpenAI Agents",
      cap,
    );
  }
  async find(path, nonce) {
    const matching = [];
    let after;
    // Metadata lookup is for recovery, not a second create. Verify the returned
    // metadata even if the service's filtered listing is misconfigured.
    for (let page = 0; page < 5; page++) {
      const q = new URLSearchParams({
        "metadata[request_id]": nonce,
        limit: "100",
      });
      if (after) q.set("after", after);
      const result = await this.call(path + "?" + q);
      if (!Array.isArray(result.data))
        throw new ReviewError("invalid resource list");
      for (const row of result.data)
        if (row?.metadata?.request_id === nonce)
          matching.push(requireId(row.id));
      if (!result.has_more) return [...new Set(matching)];
      if (!safeId(result.last_id) || result.last_id === after)
        throw new ReviewError("invalid pagination");
      after = result.last_id;
    }
    throw new ReviewError("incomplete resource reconciliation");
  }
  // Save intent BEFORE the request. POST 429 is definitely refused; network
  // errors/5xx are ambiguous and reconciled via documented metadata filtering.
  // A lost response never automatically purchases another session.
  async once(store, field, path, makePayload) {
    const s = store.state;
    if (s[field]) return s[field];
    const nonce = s.nonce + "-" + field;
    const flag = field + "Intent";
    if (s[flag]) {
      const matches = await this.find(path, nonce);
      if (matches.length === 1) {
        await store.save({ [field]: matches[0] });
        return matches[0];
      }
      if (matches.length > 1 || Date.now() - s[flag] > 120_000)
        throw new ReviewError("ambiguous agent resource; needs reconciliation");
      return null;
    }
    const data = await makePayload();
    await store.save({ [flag]: Date.now() });
    try {
      const result = await this.call(path, "POST", {
        ...data,
        metadata: { request_id: nonce },
      });
      const id = requireId(result.id);
      await store.save({ [field]: id });
      return id;
    } catch (e) {
      if (e.status === 429) {
        await store.save({ [flag]: null });
        throw e;
      }
      if (e.status && e.status < 500 && e.status !== 408) {
        await store.save({ [flag]: null });
        throw new ReviewError("agent resource request rejected");
      }
      // A response may have been lost. Resume reconciliation next alarm.
      return null;
    }
  }
  async vault(store, client) {
    const vault = await this.once(store, "vault", "/vaults", async () => ({
      name: "PR reviewer ephemeral read-only vault",
    }));
    if (!vault) return false;
    return !!(await this.once(
      store,
      "credential",
      "/vaults/" + requireId(vault) + "/credentials",
      async () => {
        const token = await client.readToken();
        // No bearer token is persisted in the room or supplied to the model.
        return {
          name: "Short-lived repository reader",
          auth: { type: "static_bearer", mcp_server_url: MCP, token },
        };
      },
    ));
  }
  async start(store, field, input, schema, { subagents = false, limit }) {
    return this.once(store, field, "/agents/sessions", async () => ({
      agent_id: AGENT,
      environment: { type: "none" },
      vault_ids: [requireId(store.state.vault)],
      agent: {
        // Never replace instructions or tools. Override only the documented
        // structured output and optional subagent concurrency.
        text: { format: { type: "json_schema", schema } },
        multi_agent: subagents
          ? { enabled: true, max_concurrent_subagents: 2 }
          : { enabled: false },
      },
      input,
      spend_control: { limit },
      expires_after: { anchor: "last_active_at", minutes: 60 },
    }));
  }
  async turn(session) {
    const id = requireId(session);
    const page = await this.call("/agents/sessions/" + id + "/turns?limit=2");
    if (!Array.isArray(page.data) || page.has_more || page.data.length > 1)
      throw new ReviewError("unexpected agent turn history");
    if (!page.data.length) return null;
    const turn = page.data[0];
    if (turn.session_id !== session || turn.subagent_id != null)
      throw new ReviewError("unexpected agent turn identity");
    if (["queued", "in_progress"].includes(turn.status)) return null;
    if (turn.status !== "completed")
      throw new ReviewError("agent turn not completed");
    return requireId(turn.id);
  }
  async items(path, turn, consume) {
    let after;
    for (let i = 0; i < 100; i++) {
      const q = new URLSearchParams({ limit: "10", order: "asc" });
      if (after) q.set("after", after);
      const data = await this.call(path + "?" + q);
      if (!Array.isArray(data.data))
        throw new ReviewError("invalid agent item history");
      for (const item of data.data)
        if (!turn || item.turn_id === turn) consume(item);
      if (!data.has_more) return;
      if (!safeId(data.last_id) || data.last_id === after)
        throw new ReviewError("invalid agent item cursor");
      after = data.last_id;
    }
    throw new ReviewError("agent item inspection budget exhausted");
  }
  async report(session, turn, j, { subagents = false } = {}) {
    const prefix = "/agents/sessions/" + requireId(session);
    const reads = new Map();
    let text,
      patchRead = false,
      successfulCalls = 0,
      delegated = 0;
    const consume = (item, root) => {
      if (
        root &&
        item.type === "message" &&
        item.role === "assistant" &&
        item.status === "completed" &&
        item.phase === "final_answer"
      ) {
        if (
          !Array.isArray(item.content) ||
          item.content.some(
            (x) => x.type !== "output_text" || typeof x.text !== "string",
          )
        )
          throw new ReviewError("unusable final agent message");
        text = item.content.map((x) => x.text).join("");
      }
      const receipt = githubReceipt(item, j);
      if (!receipt) return;
      successfulCalls++;
      if (receipt.patch) patchRead = true;
      if (receipt.path) {
        const id = receipt.sha + ":" + receipt.path;
        const old = reads.get(id);
        if (old)
          old.digests = [...new Set([...old.digests, ...receipt.digests])];
        else reads.set(id, receipt);
      }
    };
    await this.items(prefix + "/items", turn, (item) => consume(item, true));
    // The root item list does not include child tool histories. Fetch actual
    // subagent receipts instead of treating their narrative summaries as proof.
    if (subagents) {
      const page = await this.call(prefix + "/subagents?limit=100");
      if (!Array.isArray(page.data) || page.has_more || page.data.length > 100)
        throw new ReviewError("incomplete subagent history");
      for (const child of page.data) {
        const before = successfulCalls;
        await this.items(
          prefix + "/subagents/" + requireId(child.id) + "/items",
          null,
          (item) => consume(item, false),
        );
        if (successfulCalls > before) delegated++;
      }
    }
    if (!text || Buffer.byteLength(text) > 350_000 || !successfulCalls)
      throw new ReviewError("missing final report or successful GitHub reads");
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      throw new ReviewError("agent report not valid JSON");
    }
    return {
      value,
      reads,
      patchRead,
      successfulCalls,
      delegated,
      requestedSpecialists: subagents ? 2 : 0,
    };
  }
  async remove(path) {
    try {
      await this.call(path, "DELETE");
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  async cleanup(store) {
    // Remove the entire ephemeral vault (and its sole read-only credential).
    // If a creation response was lost, use the same nonce to locate the resource.
    const s = store.state;
    const ids = async (field, path) => {
      if (s[field]) return [s[field]];
      if (!s[field + "Intent"]) return [];
      const found = await this.find(path, s.nonce + "-" + field);
      if (!found.length && Date.now() - s[field + "Intent"] < 120_000)
        return null;
      return found;
    };
    for (const field of ["reviewer", "verifier"]) {
      const sessions = await ids(field, "/agents/sessions");
      if (!sessions) return sleep();
      for (const id of sessions) {
        const path = "/agents/sessions/" + requireId(id);
        try {
          await this.remove(path);
        } catch (e) {
          if (e.status !== 409 && e.status !== 400) throw e;
          // Cancel only our own session. No model-controlled action or arbitrary
          // tool approval; cleanup is an idempotent operator-owned event.
          await this.call(path + "/events", "POST", {
            events: [{ type: "agent.session.input.cancel" }],
          });
          return sleep();
        }
      }
      await store.save({ [field]: null, [field + "Intent"]: null });
    }
    const vaults = await ids("vault", "/vaults");
    if (!vaults) return sleep();
    for (const id of vaults) await this.remove("/vaults/" + requireId(id));
    await store.save({
      vault: null,
      vaultIntent: null,
      credential: null,
      credentialIntent: null,
    });
    return null;
  }
}
function object(value) {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" ? value : null;
}
// Inspect documented MCP call status/arguments/output. An assistant's claim that
// it read a file does not qualify. Require a successful target-repo tool call
// and the exact immutable SHA for source receipts.
export function githubReceipt(item, j) {
  if (
    item?.type !== "mcp_call" ||
    item.status !== "completed" ||
    item.error ||
    !item.output
  )
    return null;
  const arg = object(item.arguments),
    output = object(item.output);
  if (
    !arg ||
    String(arg.owner).toLowerCase() !== j.owner.toLowerCase() ||
    String(arg.repo).toLowerCase() !== j.name.toLowerCase() ||
    output?.isError ||
    output?.is_error ||
    output?.error
  )
    return null;
  if (item.name === "pull_request_read" && Number(arg.pullNumber) === j.number)
    return { patch: ["get_files", "get_diff"].includes(arg.method) };
  if (
    item.name === "get_file_contents" &&
    typeof arg.path === "string" &&
    [j.head, j.mergeBase].includes(arg.sha || arg.ref)
  ) {
    // GitHub MCP returns text/resource blocks or structured content. A
    // metadata-only response is not a source read; require actual source text.
    const texts = [];
    const content = output?.content || (Array.isArray(output) ? output : []);
    for (const block of content) {
      if (
        block?.type === "resource" &&
        typeof block.resource?.text === "string"
      )
        texts.push(block.resource.text);
      else if (block?.type === "text" && typeof block.text === "string")
        texts.push(block.text);
    }
    if (typeof output?.structuredContent?.content === "string")
      texts.push(output.structuredContent.content);
    if (typeof item.output === "string" && !output) texts.push(item.output);
    if (!texts.length) return null;
    return {
      path: arg.path.replace(/^\//, ""),
      sha: arg.sha || arg.ref,
      // Hash the returned source immediately instead of retaining potentially
      // hundreds of large MCP files in the alarm's memory.
      digests: [
        ...new Set(
          texts.map((text) => {
            const buf = Buffer.from(text, "utf8");
            return createHash("sha1")
              .update("blob " + buf.length + "\0")
              .update(buf)
              .digest("hex");
          }),
        ),
      ],
    };
  }
  return null;
}
