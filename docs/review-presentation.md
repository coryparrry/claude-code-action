# Review presentation

The original walkthrough-led summary, grouped changes, optional linear flow diagram, and compact collapsible inspection risk and scope are restored. The original light/dark SVG artwork is under `assets/review/`; the renderer uses the repository's existing immutable asset revision. Regenerate with `node scripts/generate-review-assets.mjs`, then update the renderer's immutable asset revision after publishing new assets.

The GitHub native COMMENT review contains individual inline findings. An independently confirmed issue has its impact at the top, a qualitative confidence label, and expandable trigger, causal evidence and checked counterargument. The renderer escapes model text, constrains diagram labels and never accepts model-supplied image URLs, HTML or commands. Omitted paths and withheld/deduplicated candidates remain visible in the scope. No CI pass or approval is inferred from the static inspection.

A native commit-associated GitHub PR artifact contains the overview and confirmed findings, using the [Pull Request Artifacts REST API](https://docs.github.com/en/rest/pulls/artifacts). The feature is in public preview. A rejected artifact write is logged without repeating inference or posting an additional review. Prior bot-owned findings stay in their own GitHub discussions across commits; completed reviews are pinned to their analyzed commits.

No separate general-purpose Action, commands, branch modifications or chat tracking are needed.
