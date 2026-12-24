# OpenAI PR Reviewer

One purpose: deep, source-based pull request review. A GitHub App on Cloudflare Workers orchestrates OpenAI's official [prebuilt code review agent](https://developers.openai.com/api/docs/guides/agents-api/prebuilt-agents/code-review), then independently verifies candidates, publishes useful native findings, and retains bounded repository knowledge.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/coryparrry/claude-code-action)

The button targets the repository's default branch. For an unmerged preview, select the published branch containing the Worker as the template source. Native Cloudflare projects use the `cf` CLI and `cloudflare.config.ts`.

## What you get

- The managed Codex-harness agent `openai-code-review-v1`, with its built-in instructions, model and read-only GitHub tools. It can navigate the repository, trace callers and inspect tests; it is not restricted to a 30-file diff snippet.
- Two specialists requested for larger reviews (callers and tests); a separate fresh session adversarially verifies candidate defects and optional learning. No unverified findings are published.
- Concise review comments lead with verified, actionable findings, exact file/line locations and concrete fixes. All confirmed findings retain their inline anchors and expandable evidence. The native PR artifact carries the full walkthrough, grouped changes, diagrams, risk and coverage where GitHub supports it.
- Durable per-PR deduplication and exact-merged-head repository learning, isolated by installation, repository and target branch.
- Signed webhooks, a bounded asynchronous queue, scoped credentials, revision checks, spending controls and explicit incomplete-coverage reporting.

[Verification](docs/review-verification.md) · [Presentation](docs/review-presentation.md) · [Memory](docs/repository-memory.md) · [Migration and capability comparison](docs/reviewer-migration.md)

## Set it up

1. In GitHub **Settings → Developer settings → GitHub Apps**, create a private app. Choose a unique name and homepage URL; set **Webhook URL** to `https://<worker>.<subdomain>.workers.dev/github` and generate a strong secret. Grant **Contents: read-only**, **Pull requests: read and write**, **Metadata: read-only** (implicit). Subscribe only to **Pull request**. Do not grant Issues, Actions, Checks, administration, or Contents write. The bundled [manifest](github-app-manifest.json) documents these settings; replace its placeholder URL if registering from it.
2. Generate the GitHub App private key. Click **Deploy to Cloudflare**; the button runs `cf build` then `cf deploy --prebuilt`. It does not prompt for secrets on native cf projects. Add these four values as encrypted Worker settings in **Settings → Variables and Secrets** (or use `cf workers secrets update`). Use a Workers paid plan for large PRs with multiple upstream requests.
3. Obtain an OpenAI application key for a dedicated API project that has access to the **Agents API** and the prebuilt reviewer. For a restricted key grant `api.agents.read`, `api.agents.write`, `api.responses.write`, `api.vaults.read`, and `api.vaults.write`. See the [Agents quickstart](https://developers.openai.com/api/docs/guides/agents-api/quickstart) and [vault permissions](https://developers.openai.com/api/docs/guides/agents-api/tools/vaults). You do not need to provide an account-wide GitHub PAT or create a permanent shared vault.
4. Verify a successful GitHub webhook ping and install on **one private test repository** first. Open a small non-draft PR with a controlled defect. Verify it gets one accurate inline review with the expected revision and evidence, optional artifact, and no source changes. Repeat delivery; then merge and confirm that only relevant learning appears in a later review. Repeat with a second test repository before broader rollout.

| Worker secret | Value |
| --- | --- |
| `GITHUB_APP_ID` | App ID, not client ID |
| `GITHUB_PRIVATE_KEY` | Complete PEM (multiline or literal backslash-n) |
| `GITHUB_WEBHOOK_SECRET` | Identical to the GitHub webhook secret |
| `OPENAI_API_KEY` | Restricted project key with Agents and vault access |

### Review controls

Cloudflare Worker text settings live in [cloudflare.config.ts](cloudflare.config.ts).

| Variable | Default | Purpose |
| --- | --- | --- |
| `REVIEW_MODE` | `automatic` | Review open/reopen/new commits, ready-for-review and target changes. Set to `label` for explicit stable-diff review only. |
| `REVIEW_LABEL` | `adversarial-review` | In label mode, applying this label triggers the review. Reapply for a material new revision. GitHub controls who can label. |
| `REVIEW_BUDGET_CENTS` | `500` | Best-effort session spending limit, in USD cents, including any delegated work. |
| `VERIFY_BUDGET_CENTS` | `250` | Separate best-effort verifier session limit; skipped if no candidates or learning. |

The published agent chooses its default model; there is **no silent fallback** to a different model or shallow Responses scan. The [session spending control](https://developers.openai.com/api/docs/guides/agents-api/sessions/manage) can lag or be unavailable, so actual usage may exceed the values. Set an enforced key/project limit appropriate to your workload. Cloudflare costs are separate. A 64-job backlog and two active review jobs per repository control local concurrency; configure your project limits for total installations.

## Credential and data boundary

A signed event selects the target repository; the Worker validates GitHub's token response. The publisher's short-lived one-repository token permits native review writes. A **different read-only, one-repository token** is attached to a temporary OpenAI vault bound to GitHub's read-only MCP endpoint. No tokens enter model prompts or durable room storage. Neither session overrides the prebuilt tools or instructions, nor uses a sandbox. The app never runs PR code or modifies branches. GitHub's hosted MCP accepts installation tokens (see [GitHub MCP authentication](https://github.com/github/github-mcp-server/blob/main/docs/policies-and-governance.md)); validate permission and credential support during the live smoke.

The hosted agent reads repository source and tool outputs through GitHub MCP, so do not install on a repository unless processing that source with OpenAI is approved. The Worker filters obvious credentials, unsafe model prose and sensitive findings before publication and long-term memory. The built-in agent has read access across its allowed repository, not just the diff; this is **not** a guarantee that it never reads sensitive files, nor a data-retention guarantee from OpenAI. Sessions request expiry and deletion; only sanitized memory notes, scoped IDs and status are retained durably by the Worker. Review comments/artifacts stay on GitHub. Use a dedicated project whose retention and access controls meet your requirements.

## Reliability, limits, and operations

The request is acknowledged only after enqueue. Polls use stored IDs and do not create replacement paid sessions after uncertain creation or failed output. Metadata recovers an accepted create whose response was lost. Both initial and final PR identity are checked; a changed target tip re-pins the review, while stale/draft/closed heads are discarded. GitHub cannot atomically reject a review solely because another head arrived during the POST: every review is pinned to the SHA it actually examined.

A normal review requests up to 45 minutes from its first start, less than the reader token's one-hour lifetime. The job stops and requests cleanup at the next alarm after expiry; expiry of the hosted session is separately configured. GitHub's file listing is limited to 3,000 files. Agent search is not restricted to an arbitrary first-30-file cut-off. The verifier admits at most 30 distinct valid inline findings; budget exhaustion, missing/truncated patches, unavailable tool results and unverified source suppress claims. Scope reports actual file counts, recorded reads and unread paths.

`GET /health` verifies the Worker route only. `POST /github` rejects unsigned or unconfigured events; unrelated public routes are disabled. Inspect Cloudflare logs for bounded status metadata. If a review requires webhook redelivery, first correct the upstream cause and check for an existing review. In GitHub App **Advanced → Recent deliveries**, explicitly redeliver the event (or reapply the configured review label). An explicit redelivery may incur a new analysis. Do not retry blindly when an ambiguous paid create has not been reconciled: check the OpenAI project's sessions by request metadata and clean abandoned resources. Retried cleanup never starts new reviews. If a service remains unavailable, the room retains resource IDs for cleanup; the reader token expires independently.

The native PR Artifacts API is a public preview; a permission or availability failure does not prevent the native COMMENT review. No automatic approval, request-changes, check-run pass, merge, or unrelated actions.

## Local development

Node 24 LTS; use native cf:

```sh
npm ci
npm test             # cf build plus offline contract and real runtime tests
npm run format:check
npm run deploy:check # cf deploy --prebuilt --dry-run, no upload
npm run dev          # local simulator
```

Offline tests exercise actual serialized API requests and the deployed Worker bundle with simulated upstreams. They require no secrets. Live account/model access, MCP bearer authentication, exact hosted tool-result formats, actual review quality and billing still need the operator-managed smoke test above.

The MIT license and Anthropic attribution are preserved. This is an independent adaptation, not an official OpenAI or Anthropic release.
