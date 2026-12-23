# Reporting security issues

Report privately to the repository maintainer using GitHub's private vulnerability reporting when available. Do not post real webhook payloads, PR source, installation tokens or private keys in public issues or logs. Rotate affected keys in GitHub, Cloudflare and the OpenAI project if exposure is suspected.

The Worker validates GitHub's HMAC before enqueueing, mints single-repository installation tokens, sends only bounded code context to OpenAI, does not execute code, and posts only on pinned commits. See the README for data boundaries and limitations.
