import { createHmac } from "node:crypto";
export const base = "b".repeat(40),
  head = "a".repeat(40),
  obj = "d".repeat(40),
  secret = "fixture secret only";
export function event(number = 7, repo = 18, installation = 25) {
  return {
    action: "opened",
    number,
    repository: { id: repo, name: "demo", owner: { login: "sample" } },
    installation: { id: installation },
    pull_request: {
      number,
      state: "open",
      merged: false,
      draft: false,
      changed_files: 1,
      head: { sha: head },
      base: { sha: base, repo: { id: repo } },
    },
  };
}
export const signature = (s) =>
  "sha256=" + createHmac("sha256", secret).update(s).digest("hex");
export const patch =
  "@@ -1,2 +1,2 @@\n function lookup(rows) {\n-  return rows[0];\n+  return rows[1];";
export const file = {
  filename: "app.ts",
  sha: obj,
  patch,
  additions: 1,
  deletions: 1,
  status: "modified",
};
export const finding = {
  path: "app.ts",
  line: 2,
  side: "RIGHT",
  category: "correctness",
  severity: "high",
  title: "First match is skipped",
  body: "A single-row query now returns undefined. Read the first result to preserve the lookup contract.",
  evidence: "  return rows[1];",
};
export const output = (findings = [finding]) => ({
  status: "completed",
  output: [
    {
      type: "message",
      content: [{ type: "output_text", text: JSON.stringify({ findings }) }],
    },
  ],
});
