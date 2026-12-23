# Development

This repository has one purpose: a GitHub App on Cloudflare Workers that reviews pull requests using OpenAI. Keep it read-only except for posting a GitHub PR review. Do not reintroduce shell, arbitrary tool execution, issue handling, provider routing, or automatic source changes.

Use Node 24. Run `npm ci`, `npm test` and `npm run build`. Tests must not require live secrets. Preserve signed webhooks, installation/repository-scoped memory, changed-line and commit validation, bounded data, and the original MIT attribution. Deployment and installing a GitHub App are operator actions, not test steps.
