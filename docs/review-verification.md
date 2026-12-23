# Adversarial code review and separate verification

Use the [official prebuilt agent contract](https://developers.openai.com/api/docs/guides/agents-api/prebuilt-agents/code-review). Cloudflare supplies the PR URL, immutable target tip, head, merge base and total changed-file count, opens a session without a sandbox, and inherits the prebuilt instructions and tools. It requests a structured report using the [session configuration](https://developers.openai.com/api/docs/guides/agents-api/configuration), rather than replacing the agent's prompt or tool definitions. Reviews spanning at least ten files ask two specialists to inspect callers and tests. Actual root and subagent tool receipts are read after completion; no delegation is presumed successful solely from the request.

When a candidate defect or learning exists, start a second independent session with the same pinned identity and scoped read credential. Include the draft as reference data (not its conversation or hidden reasoning). Require an individual verdict for every candidate, exact source checks, a reachable trigger, causal impact, evidence of testing/guard inspection, and a counterargument. Suppress uncertain, repeated, pre-existing or unsupported findings. Only independently confirmed high-confidence introduced defects can be posted. "High confidence" is a qualitative judgment, not a calibrated probability.

The Worker checks source evidence mechanically:
- Validate the exact pinned identity in both reports.
- Observe completed, non-error GitHub MCP calls for the correct repository and PR. Candidate proof requires an actual cited full-SHA file read in the verifier's items, and a diff/file-list read for the PR.
- Fetch source again via GitHub at the exact head/merge-base commit, check the returned file blob digest, line and exact source evidence. Require current-head evidence even for a removed line.
- Validate the commentable changed line, side, complete hunk and file addition/deletion counts. Withhold an invalid anchor; never put a finding on unrelated code.
- Recover stable finding IDs from prior bot-owned PR comments. This includes resolved discussions; never reopen them. The verifier can identify semantically repeated claims from the recent history, and the publisher suppresses exact stable IDs even when lines have moved.

Inspecting a successful tool call is not proof that the agent interpreted it correctly; the second session substantially reduces unsupported publication but is not a measured precision guarantee. No tests run in either session. The result distinguishes reported coverage from observed immutable source reads. Missing required dispositions or inconclusive sessions fail closed; there is no shallow fallback.

## Asynchronous execution

Use the documented Agents API `OpenAI-Beta: agents=v1` header and `/v1/agents/sessions` creation, turn-list and item-list operations. A unique metadata request ID is stored **before** each vault, credential or session create. Recover an ambiguous response by querying the service's metadata filter and checking returned identities. Do not create another paid session on an empty eventually-consistent listing. A definite rate limit may be retried; a failed/cancelled session is not restarted automatically.

The room persists only resource IDs, revision, intent and terminal outcome; finished agent reports are fetched again for publication-only rate limits. Before any GitHub POST, record intent. If its result is ambiguous, reconcile against the app's commit-pinned review marker. Never blindly repost. Retried work cleans up the known sessions (cancelling active work if needed) and the short-lived vault. An abandoned hosted session requests expiry after 60 minutes of inactivity. The GitHub token expires independently.

The runtime tests use fixtures matching the public API schema; no live authentication or model claims are made. See [session management](https://developers.openai.com/api/docs/guides/agents-api/sessions/manage), [vault authentication](https://developers.openai.com/api/docs/guides/agents-api/tools/vaults) and [turn items](https://developers.openai.com/api/reference/resources/beta/subresources/agents/subresources/sessions/subresources/turns/subresources/items/methods/list/).
