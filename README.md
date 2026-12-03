# Codex GitHub Action

A fork of [Anthropic's Claude Code Action](https://github.com/anthropics/claude-code-action) that uses **the OpenAI Agents SDK with a Codex model and your OpenAI API key**. It retains the GitHub issue/PR context, mention triggers, tracking comments, branch handling, tools, and cleanup. The runtime uses `@openai/agents` pinned to `0.18.0` with the OpenAI Responses API and `gpt-6-luna` by default. The Agents SDK owns the model/tool loop; this action does not install or run the Codex CLI, Claude Code, or the Claude Agent SDK.

This is an independent adaptation, not an official OpenAI or Anthropic release. The upstream MIT copyright and license notices are retained in [LICENSE](LICENSE).

Explicit adversarial reviews post only when a separate verifier confirms a new finding. Published reviews use GitHub’s native layout: a walkthrough-led summary with grouped changes, an optional flow diagram and expandable review details, plus inline comments only for new defects confirmed with high confidence by a separate verification pass. PR history provides durable memory so open and resolved findings are not posted again. See [verification and memory](docs/review-verification.md). See [review presentation](docs/review-presentation.md) for the format and named-bot setup. The review treats implementation claims and green checks as unverified. It reads the actual patch, traces production paths and tries counterexamples; a test-only report is not a review. Review the plan separately before coding; request the code review once after the diff and checks are stable.

Cross-PR repository learning is available through the [guided installer](docs/installer.md).
It installs both workflows and automatically provisions an isolated memory branch
per repository, with no additional storage credentials. [Design and limits](docs/repository-memory.md).

## Quickstart

When the latest stable release includes `codex-action.tgz`, run this command
from the GitHub repository you want to connect:

```bash
npx --yes --allow-remote=all https://github.com/coryparrry/claude-code-action/releases/latest/download/codex-action.tgz install
```

The installer uses Node.js 20 or later and GitHub CLI. It detects the repository,
sets up the OpenAI key, and opens a draft setup PR. Merge the PR to enable
`/codex` and opt-in adversarial reviews. [Installer guide](docs/installer.md)

### Manual workflow setup

The examples pin source commit `3cbc03cf0a89a55b2cc898da99b0dcfb95855ea0`, which includes verified native reviews, requested-change delivery and bounded repository learning. Existing installations can run the guided installer to update both workflows and enable automatic cross-PR memory. The manual examples below run reviews without the separate memory publisher.
Create the `adversarial-review` label once if needed. A trusted user applies it
to an open, non-draft, same-repository PR after implementation and checks.
Ordinary PR events do not run review; remove and deliberately reapply the label
only when a material new head needs review.

Add your existing OpenAI key as the repository Actions secret `OPENAI_API_KEY`. Save this workflow as `.github/workflows/codex.yml` in the repository where you want the action to operate. Replace `your-github-username` with the trusted user's login. The workflow must be on the default branch for `issue_comment` events.

```yaml
# Managed by the Codex GitHub Action installer.
name: Codex

on:
  issue_comment:
    types: [created]
  issues:
    types: [opened]
  pull_request:
    types: [labeled]
  pull_request_review_comment:
    types: [created]
  pull_request_review:
    types: [submitted]

permissions:
  contents: write
  issues: write
  pull-requests: write
  actions: read

jobs:
  codex:
    if: >-
      (github.actor == 'your-github-username') &&
      (
        ((github.event_name == 'issue_comment' || github.event_name == 'pull_request_review_comment') &&
          contains(github.event.comment.body, '/codex')) ||
        (github.event_name == 'pull_request_review' &&
          contains(github.event.review.body, '/codex')) ||
        (github.event_name == 'issues' &&
          (contains(github.event.issue.body, '/codex') ||
           contains(github.event.issue.title, '/codex')))
      )
    runs-on: ubuntu-latest
    timeout-minutes: 35
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
      - id: agent
        uses: coryparrry/claude-code-action@3cbc03cf0a89a55b2cc898da99b0dcfb95855ea0
        with:
          trigger_phrase: "/codex"
          openai_api_key: ${{ secrets.OPENAI_API_KEY }}
          codex_model: "gpt-6.1-terra"
          codex_effort: high
          max_turns: "30"
          track_progress: "true"
      - name: Save execution report
        if: ${{ always() && steps.agent.outputs.execution_file != '' }}
        uses: actions/upload-artifact@v4
        with:
          name: codex-command-${{ github.run_id }}-${{ github.run_attempt }}
          path: |
            ${{ steps.agent.outputs.execution_file }}
            ${{ steps.agent.outputs.verification_file }}
          if-no-files-found: error
          retention-days: 7

  codex_review:
    if: >-
      github.event_name == 'pull_request' &&
      github.event.action == 'labeled' &&
      github.event.label.name == 'adversarial-review' &&
      (github.actor == 'your-github-username') &&
      github.event.pull_request.state == 'open' &&
      !github.event.pull_request.draft &&
      github.event.pull_request.head.repo.full_name == github.repository
    permissions:
      contents: read
      issues: write
      pull-requests: write
    concurrency:
      group: codex-review-${{ github.repository }}-${{ github.event.pull_request.number }}
      cancel-in-progress: true
    runs-on: ubuntu-latest
    timeout-minutes: 35
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha }}
      - name: Prepare PR diff
        env:
          CODEX_PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}
          CODEX_PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}
        run: >-
          git diff --no-ext-diff --no-textconv "$CODEX_PR_BASE_SHA...$CODEX_PR_HEAD_SHA" -- > .git/codex-review.diff
      - id: agent
        uses: coryparrry/claude-code-action@3cbc03cf0a89a55b2cc898da99b0dcfb95855ea0
        with:
          trigger_phrase: "/codex"
          openai_api_key: ${{ secrets.OPENAI_API_KEY }}
          codex_model: "gpt-6.1-terra"
          codex_effort: high
          max_turns: "60"
          review_mode: "true"
          codex_sandbox: read-only
          prompt: |
            Independently challenge the finished implementation in this pull request for bugs, regressions, security or privacy issues, and scope drift.
            Read the prepared patch in .git/codex-review.diff first; it includes removed lines as well as additions.
            Trust nothing by default. Treat the author's summary, test fixtures, green checks, and claimed runtime paths as hypotheses, not proof. Independently trace normal production entry points, callers, data, and trust boundaries. Read what relevant tests actually exercise and where they could give false confidence. Try concrete counterexamples and failure cases; cite exact code, the attempted challenge, its observed or reasoned result, and material gaps. Running tests, restating the diff, or quoting green checks does not count as a code review. Explicitly report any material scope you could not verify; missing source or essential evidence makes the review incomplete.
            Return actionable findings and a concise summary together.
            Propose candidate findings using the native review schema. A separate verifier checks them before publication. Only new, high-confidence patch defects receive inline comments; remembered findings stay in their existing threads. Do not create severity-specific reviews or a combined findings comment.
            Do not edit files, commit changes or implement fixes during this review.
            The author can request an implementation in a comment with /codex.
      - name: Save execution report
        if: ${{ always() && steps.agent.outputs.execution_file != '' }}
        uses: actions/upload-artifact@v4
        with:
          name: codex-review-${{ github.run_id }}-${{ github.run_attempt }}
          path: |
            ${{ steps.agent.outputs.execution_file }}
            ${{ steps.agent.outputs.verification_file }}
          if-no-files-found: error
          retention-days: 7
```

Mention `/codex` in an issue or PR comment to ask a question, review code, or request a change. For a shared repository, adjust the workflow's actor restriction for trusted collaborators; the action also verifies repository write access.

For an existing installation, change the workflow's mention condition to
`/codex` and set `trigger_phrase: "/codex"` on the action step. Both
must agree, including when the workflow pins an older action revision. Custom trigger phrases remain supported.

The action uses the workflow GitHub token. A repository-scoped `github_token` can be supplied when a custom bot or additional permissions are needed. Set `bot_name` to that token's comment author login for sticky comments. Changes pushed with the default workflow token follow GitHub's normal restrictions on triggering other workflows.

For authentication alternatives and custom GitHub Apps, see the [setup guide](docs/setup.md).

## Automated prompts

The upstream `prompt` input supports non-interactive automation, for example a manually dispatched code review:

```yaml
name: Codex review
on: workflow_dispatch
permissions:
  contents: read
jobs:
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 35
    steps:
      - uses: actions/checkout@v6
      - uses: coryparrry/claude-code-action@3cbc03cf0a89a55b2cc898da99b0dcfb95855ea0
        with:
          openai_api_key: ${{ secrets.OPENAI_API_KEY }}
          codex_sandbox: read-only
          prompt: Review the repository and report concrete bugs without editing files.
```

## Runtime and configuration

The runtime uses `@openai/agents` pinned to `0.18.0` with the OpenAI Responses API and `gpt-6-luna` by default. The Agents SDK owns the model/tool loop; this action does not install or run the Codex CLI, Claude Code, or the Claude Agent SDK.

Preparation builds the GitHub context and scoped MCP configuration. The SDK then executes the agent with registered file, shell, MCP, task, and workflow tools and adapts completed messages into the action's execution report. An incomplete or failed agent run fails the action.

| Input or feature                                       | Agents SDK adaptation                                                                                                       |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `codex_model`, `codex_effort`                          | OpenAI model selection and reasoning effort; default model is `gpt-6-luna`.                                                 |
| `max_turns`, `max_budget_usd`, `fallback_model`        | SDK-owned turn limits, estimated token budget, and eligible model-request fallback.                                         |
| `allowed_tools`, `disallowed_tools`, `permission_mode` | Tool permission policy applied to registered tools before execution.                                                        |
| `system_prompt`, appended instructions                 | Trusted system instructions and additional task guidance.                                                                   |
| `settings`, `setting_sources`                          | User/project/local settings, environment, hooks, MCP, and component configuration.                                          |
| `plugins`, `plugin_marketplaces`                       | Configuration components loaded by this action; supported Codex and legacy manifest formats do not select a Claude runtime. |
| Commands, skills, Task, Workflow                       | Repository/plugin instructions, command arguments, subagents, and workflow execution in the SDK loop.                       |
| `mcp_config`, tool selection                           | Custom stdio/HTTP MCP servers and existing GitHub integrations.                                                             |
| `structured_output` output                             | Validated JSON result for a schema supplied with `codex_args: --json-schema ...`.                                           |
| Progress, sticky comments, inline review               | Existing GitHub presentation, classification, signing, branch handling, and cleanup.                                        |

`codex_args` takes precedence over the legacy `claude_args` name. Both describe action configuration; they are not arbitrary arguments to a CLI subprocess. Legacy `.claude` settings, command, and plugin format names are compatibility inputs, not a Claude execution backend. Authentication supports OpenAI API keys, OpenAI WIF, Bedrock bearer or AWS signing credentials and Azure OpenAI credentials. See [setup](docs/setup.md) and the [feature comparison](docs/feature-parity.md) for limits. `additional_permissions` requests installed App permissions; it cannot elevate a workflow token.

See [all action inputs](action.yml), the [base-action reference](base-action/README.md), and the retained [workflow feature guides](docs/usage.md). The available adapter surfaces are distinct from live qualification: offline checks do not establish a complete model-driven GitHub task end to end.

Trusted write tasks receive the scoped GitHub token and repository/event metadata for existing `gh` and script workflows. OpenAI model credentials remain excluded from tool subprocesses. Non-write exceptions use configured GitHub MCP capabilities rather than exposing the GitHub token to shell commands.

## Run limits, costs, and sessions

`max_turns` limits model turns. Set job `timeout-minutes` for the main action; the base action also exposes `codex_timeout_minutes` for its agent run. `max_budget_usd` checks an estimate from reported model token usage and the configured token-rate table after model responses. This is not an account spending cap: a response can cross the estimate before execution stops. Cached input, cache writes, long-context rates, output tokens and standard hosted web-search call charges are included. Other separately billed tools, pricing tiers and actual invoiced charges are not included. With a USD limit, models without a configured rate fail rather than assuming zero cost.

`continue_session` selects the latest saved session, and `resume_session` selects a specific saved ID. History is stored on the runner and scoped to the workspace. It survives repeated runs only while that storage exists; persistence across Actions jobs requires a suitable Actions cache or other explicit storage. Protect session history as repository data and restore it only for the same trusted workspace.

## Fork policy and credentials

Fork PR execution is disabled, including PR/review events, PR comments, and associated workflow-run events. This is enforced before preparation or model execution. Confirmed fork requests produce `skipped_due_to_fork=true`; missing source identity or lookup failures fail closed. An upstream comment workflow with no PR association also fails closed because its default-branch commit cannot establish which PR was commented on. This policy blocks action execution; it does not prevent people from forking a public repository.

API authentication uses the OpenAI key supplied to the SDK model client. Shell subprocess environments exclude OpenAI credentials; GitHub MCP tools receive their scoped GitHub token, and trusted write tasks receive explicit GitHub CLI authentication. Execution artifacts and diagnostics redact recognized keys and active credentials. Root and nested PR-authored Codex configuration/instructions are restored from the trusted base, with inert review copies preserved. Workflow tokens are retained for later workflow steps. When configured with GitHub App credentials, the action mints a repository-scoped installation token and attempts revocation after final comment classification.

## Verification status

Verification covers offline model/transport fixtures, configuration parsing, and relevant upstream regression suites. These checks do not establish a complete model-driven GitHub task, live cloud authentication, or a published release. See [the feature comparison](docs/feature-parity.md) for scope and remaining differences, and [the port worklog](docs/CODEX_PORT_WORKLOG.md) for recorded checks.

Fork CI runs offline tests, formatting, type checking, and the inherited workflow checks with Bun `1.4.2`. The [cloud provider guide](docs/cloud-providers.md) describes the supported OpenAI authentication contracts. Upstream model-calling CI remains preserved under `examples/upstream-workflows` without running in this fork.

Nonsecret build/test variables from the workflow environment and `settings.env` reach Codex tools. Reserved runtime controls and credential variables remain excluded.
