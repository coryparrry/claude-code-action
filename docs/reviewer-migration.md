# Replacement scope: retain review depth, remove unrelated jobs

This is a breaking migration from a general-purpose Action to a hosted PR reviewer. The original review infrastructure is not the same as its Action plumbing.

| Previous review capability | Cloudflare implementation |
| --- | --- |
| Read/search actual patch, source, callers and tests | Official managed code-review agent, immutable GitHub context, repository navigation, optional caller/test specialists. No fixed first-30-file scan. |
| Separate adversarial verification and read receipts | Fresh managed-agent verifier; exact candidate dispositions, actual MCP read receipts, pinned REST source/blob checks and changed-line anchors. |
| Native findings and rich overview | Original fixed light/dark SVG assets and presentation structure, grouped change descriptions, expandable risk/scope, native inline findings, optional native PR artifacts. |
| Prior-review and finding identity | Durable commit marker, stable path/title IDs, authenticated bot comment history (including already resolved threads), semantic duplicate check. |
| Repository learning | Verified short path-scoped invariant plus category cues; pending until exact head merges into correct target; bounded relevant retrieval, recovery for missed merges. |
| Controlled review requests | Automatic lifecycle events or opt-in stable review label. Separate session budget controls. |
| Evidence and regression tests | Contract fixtures for Agents API, real Cloudflare Worker integration, exact-source and verdict validation, scope and queue/retry tests. |
| Per-repo installer, mention/chat tasks, shell/code-writing tools, issue workflows, branch-writing memory job | Intentionally retired. The GitHub App is installed without per-repo workflows. |
| Old model selection and shell verification knobs | Prebuilt agent retains official default model/instructions/tools. No code execution or fallback to direct Responses. Both phases have explicit best-effort session budgets. |

When switching, disable the retired consuming workflows so the new App and the old Action do not duplicate reviews/cost. Old pins and memory branches remain in Git history. The Cloudflare deploy button is for hosting, not GitHub App registration; see the setup instructions for four encrypted secrets and a credentialled live smoke.
