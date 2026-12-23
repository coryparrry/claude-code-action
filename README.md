# OpenAI PR Reviewer

One GitHub App that reviews pull requests. It runs on Cloudflare Workers, posts findings beside the changed lines, and remembers what has mattered in that repository's **merged** reviews. No GitHub Action to install in each repo, no agent shell, no code checkout, no writes to branches.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/coryparrry/claude-code-action)

> The button targets the repository's default branch. For an unmerged preview, use a published branch containing the Worker as the template source instead.

## Set it up

1. In GitHub **Settings → Developer settings → GitHub Apps**, create a private app. Choose a unique name. Use your project page as its homepage. Set **Webhook URL** to `https://<worker>.<subdomain>.workers.dev/github` (you can correct this after deployment) and generate a strong webhook secret. Choose **Contents: read-only**, **Pull requests: read and write**, **Metadata: read-only** (implicit); subscribe only to **Pull request**. Do not grant Actions, Issues, Checks, administration, or Contents write. The bundled [manifest](github-app-manifest.json) documents these settings; replace its placeholder URL if using a manifest registration flow.
2. Generate the App's private key. Click **Deploy to Cloudflare** above. Cloudflare recognises the native `cloudflare.config.ts` and runs `cf build`, then `cf deploy --prebuilt`. The button does **not** prompt for secrets on cf projects. Add all four below as encrypted Worker settings in **Settings → Variables and Secrets** (or use `cf workers secrets update`). Until configured, the webhook returns 503 and accepts no work. The config declares the SQLite-backed Durable Object; Workers Builds can automatically deploy later changes from your connected repository.
3. Verify **GitHub App → Advanced → Recent deliveries** shows a successful ping. Install the app on **selected repositories**, starting with a test repo. Open a non-draft PR with a small, reviewable patch. Expect a single COMMENT review pinned to that commit; check its lines and reviewed-file counts before installing anywhere else.

| Worker secret | Value |
| --- | --- |
| `GITHUB_APP_ID` | App ID from the app settings (not the client ID) |
| `GITHUB_PRIVATE_KEY` | Complete PEM from GitHub; multi-line or literal `\n` newlines |
| `GITHUB_WEBHOOK_SECRET` | Same high-entropy string as the GitHub webhook secret |
| `OPENAI_API_KEY` | Project API key with Responses API access |

`OPENAI_MODEL` defaults to `gpt-5.4`; use a Responses model your project can access that supports strict structured output. Installing the app only grants GitHub access. Active PRs incur separate OpenAI API and Cloudflare usage. Use a dedicated OpenAI project and set spend alerts/limits appropriate to your usage.

## What the reviewer actually does

- On open, a new commit, reopening, becoming ready, or retargeting, it verifies the GitHub signature over the original bytes and durably queues the PR revision before returning 202. It ignores issue mentions, drafts and unrelated events.
- It mints a token for **one installed repository**, reads GitHub's immutable base-to-head comparison and up to three small touched-file blobs, then asks OpenAI for structured findings. It never executes PR code or treats PR text as instructions.
- It checks the changed line, side, and exact source evidence before posting. Proposed findings without a usable anchor are not published; the summary discloses them. Closed, draft and superseded heads are discarded on recheck. If just the target branch has moved, the Worker durably requeues the same head against the new base without waiting for another webhook. GitHub does not provide an atomic “comment only if this is still the head” operation: the review always names and targets the exact SHA examined.
- It publishes one review with up to eight inline findings plus coverage, not a stream of issue comments. It never approves, requests changes, blocks a merge, or claims tests ran. Same-revision redeliveries reconcile against the app's own GitHub review marker before posting again.
- **Memory:** a review that flagged a TypeScript correctness issue can give the next relevant review a “TypeScript / correctness” cue, but only after GitHub confirms that the exact PR head merged and the app actually posted the review. Frequency counts are cues, never instructions or proof. Memory contains enumerated language/category tags, PR numbers, commit IDs and timestamps, **not source, model prompts, comments, secrets or free-form model memories**. It is scoped by numeric installation ID **and** repository ID. It considers at most 64 merged reviews within 90 days and 128 pending records within 30 days; at most eight topics enter a request. Closed-unmerged work never teaches the reviewer. Old records stop being used at expiry and are pruned on writes; uninstalling or moving an installation does not copy memory.

## Limits and operations

Reviews send eligible diff lines and selected changed-file context to OpenAI with `store:false`. This is not a substitute for your OpenAI project's data controls. Common credential files, obvious token patterns, generated dependency files, binary/missing patches and partially returned hunks are omitted. Pattern filtering **cannot guarantee** that source contains no personal or confidential data; only install where external model processing is approved. There is **no fork checkout, shell, model tool access, deployment, or write-capable GitHub token in model input**.

Each review takes at most 30 patch files / 100 KB combined / 32 KB per patch plus 18 KB of optional context, and caps the response at 5,000 tokens. GitHub itself limits comparison files. Coverage is displayed as reviewed files out of GitHub's total, so omitted files do not silently become a clean pass. Review is static, bounded, and can miss real defects or misjudge technically valid code.

`GET /health` checks that the Worker routes; it does not check secrets, credits or account permissions. All other public routes except `POST /github` are disabled. GitHub webhook signatures, not IP addresses, authenticate events. Each repository has a 64-job durable backlog, capped retries with backoff, and bounded completed-revision receipts. A full inbox refuses new work rather than accepting and losing it. If GitHub delivery failed, or Cloudflare logs report **review needs webhook redelivery**, fix the cause and redeliver the signed event in the GitHub App's **Advanced** settings. GitHub does not automatically redeliver failed webhooks. A brief publication rate limit retries the same report without another model call. On longer/ambiguous publication failures, the Worker checks for the existing review and otherwise parks the job for **explicit redelivery** rather than automatically buying another analysis. It does not persist review prose; a manual redelivery can incur another model call. A stale revision will be ignored. No review is posted on an unavailable model, missing token, or unverified model response.

## Local development

Node 24 LTS and npm:

```sh
npm ci
npm test           # builds using cf, then tests that production bundle
npm run deploy:check # cf deploy --prebuilt --dry-run; no upload
npm run dev        # local simulator
```

The tests sign fixture webhooks, boot the real Worker and Durable Object locally, and fake **both** upstream APIs. They need no credentials or deployed resources. For an optional operator-managed live smoke, install on a private test repo and exercise a new commit, duplicate redelivery, and merge. Verify an eligible later PR's review and logs; do not treat the mocked test as account qualification.

### Why Responses, not an agent runner?

The [hosted OpenAI code-review agent](https://developers.openai.com/api/docs/guides/agents-api/prebuilt-agents/code-review) uses a session and credential vault to read GitHub through a hosted tool. This app already has one-repo, short-lived installation credentials and needs predictable coverage and validated inline output. Direct [structured Responses](https://developers.openai.com/api/docs/guides/structured-outputs) keep the credentials in the Worker, leave GitHub writes deterministic, and need no extra vault, shell, MCP server, or general-purpose agent runtime. Hosting uses the [official cf CLI](https://developers.cloudflare.com/cf/projects/) and its Vite builder; [button setup](https://developers.cloudflare.com/workers/platform/deploy-buttons/) and app-secret configuration are separate steps. A project API key is never required in CI.

### Replacing the old Action

This is a deliberate breaking change. Remove legacy review, memory and mention workflows from consuming repos when switching; running both can post duplicate reviews and incur extra cost. Previously pinned Action SHAs remain in Git history. Previous Action memory branches are neither read nor rewritten. Do not copy their contents or old credentials into the new app.

Derived from the MIT-licensed Anthropic Claude Code Action. The [original MIT license and attribution](LICENSE) are preserved.
