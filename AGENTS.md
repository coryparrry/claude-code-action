# Development

This repository has one purpose: a Cloudflare-hosted GitHub App that performs deep code review using OpenAI's prebuilt managed review agent. Retain independent verification, source evidence, native review presentation and bounded repository memory. Do not bring back general-purpose commands, shell/branch-writing tools, issue automation, unrelated agents or shallow fallback review.

Use Node 24 and native Cloudflare cf. Run npm ci, npm test, npm run format:check and npm run deploy:check. Offline tests must not use live secrets or incur real inference charges. Preserve signed webhooks, per-installation/repo read-only vault credentials, exact revision checks, durable session recovery, verified inline publication, review artifacts, merge-only memory, and MIT attribution. Deployment and App installation are operator actions, never test steps.
