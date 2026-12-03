import { spawnSync } from "node:child_process";
import {
  WORKFLOW_PATH,
  DEFAULT_ACTION_REF,
  REVIEW_TRIGGER_LABEL,
  VALIDATION_ACTION_DIR,
  SETUP_TITLE,
  setupCommitMessage,
} from "./workflow.mjs";

function runGh(args, { input, inherit = false } = {}) {
  const result = spawnSync("gh", args, {
    input,
    encoding: "utf8",
    env: { ...process.env, GH_HOST: "github.com" },
    stdio: inherit ? "inherit" : "pipe",
    timeout: inherit ? undefined : 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error?.code === "ENOENT")
    throw new Error("Install GitHub CLI (gh) before running this installer.");
  return result;
}

/** Narrow GitHub CLI adapter for repeatable repository installation. */
export class GitHubClient {
  constructor({ run = runGh } = {}) {
    this.run = run;
  }

  /** Run GitHub CLI without exposing diagnostics, classifying failures for read-back. */
  async execute(args, options = {}) {
    let result;
    try {
      result = await this.run(args, options);
    } catch {
      throw new Error(
        "Unable to start GitHub CLI. Check that gh is installed.",
      );
    }
    if (result.status !== 0) {
      // gh may include response bodies or input in diagnostics. Never echo them.
      const error = new Error(
        "GitHub request failed. Check your login, repository access and network connection.",
      );
      error.notFound = /\bHTTP 404\b/i.test(result.stderr ?? "");
      // A transport failure or a server error may arrive after GitHub committed the write.
      error.uncertain = !/\bHTTP 4(?!08)\d\d\b/i.test(result.stderr ?? "");
      throw error;
    }
    return result.stdout ?? "";
  }

  /** Parse structured output, marking incomplete receipts as uncertain. */
  async json(args, options) {
    const output = await this.execute(args, options);
    try {
      return JSON.parse(output);
    } catch {
      throw Object.assign(
        new Error("GitHub CLI returned an invalid response."),
        { uncertain: true },
      );
    }
  }

  api(endpoint, method = "GET", payload) {
    const args = ["api", endpoint, "--method", method];
    if (payload !== undefined) args.push("--input", "-");
    return this.json(args, {
      input: payload === undefined ? undefined : JSON.stringify(payload),
    });
  }

  async authenticated() {
    try {
      await this.execute(["auth", "status", "--hostname", "github.com"]);
      return true;
    } catch {
      return false;
    }
  }

  login() {
    return this.execute(
      [
        "auth",
        "login",
        "--web",
        "--git-protocol",
        "https",
        "--hostname",
        "github.com",
        "--scopes",
        "repo,workflow",
      ],
      { inherit: true },
    );
  }

  user() {
    return this.api("user");
  }

  /** Check classic OAuth scopes without exposing the credential or response. */
  async workflowScopeMissing() {
    const response = await this.execute(["api", "user", "--include"]);
    const headers = response.split(/\r?\n\r?\n/, 1)[0];
    const scopes = headers.match(/^x-oauth-scopes:[ \t]*([^\r\n]*)/im)?.[1];
    return (
      !!scopes?.trim() &&
      !scopes.split(",").some((scope) => scope.trim() === "workflow")
    );
  }

  /** Request the workflow scope for the current GitHub CLI login. */
  refreshWorkflowScope() {
    return this.execute(
      ["auth", "refresh", "--hostname", "github.com", "--scopes", "workflow"],
      { inherit: true },
    );
  }

  repositories(login) {
    return this.json([
      "repo",
      "list",
      login,
      "--limit",
      "100",
      "--json",
      "nameWithOwner,isArchived,viewerPermission",
    ]);
  }

  /** Resolve GitHub CLI's selected repo for the checkout, or fall back to the picker. */
  async currentRepository() {
    try {
      const { nameWithOwner, url } = await this.json([
        "repo",
        "view",
        "--json",
        "nameWithOwner,url",
      ]);
      if (new URL(url).origin === "https://github.com") return nameWithOwner;
    } catch {
      return undefined;
    }
  }

  repository(repository) {
    return this.json([
      "repo",
      "view",
      repository,
      "--json",
      "id,nameWithOwner,defaultBranchRef,viewerPermission,isArchived,url",
    ]);
  }

  /** Refuse to deploy a workflow pair against a release missing its publisher action. */
  async verifyActionRevision() {
    const [repository, revision] = DEFAULT_ACTION_REF.split("@");
    let response;
    try {
      response = await this.api(
        `repos/${repository}/contents/review-memory/action.yml?ref=${encodeURIComponent(revision)}`,
      );
    } catch (error) {
      if (!error.notFound) throw error;
      throw new Error(
        "The configured action revision does not include repository memory. Publish the updated action and update the installer source pin before distributing this installer version.",
      );
    }
    if (response.type !== "file")
      throw new Error(
        "The configured action revision has no readable memory publisher action.",
      );
  }

  secrets(repository) {
    return this.json([
      "secret",
      "list",
      "--repo",
      repository,
      "--json",
      "name",
    ]);
  }

  /** Read either managed workflow at an explicit repository revision. */
  async workflow(repository, ref, path = WORKFLOW_PATH) {
    let response;
    try {
      response = await this.api(
        `repos/${repository}/contents/${path}?ref=${encodeURIComponent(ref)}`,
      );
    } catch (error) {
      if (error.notFound) return null;
      throw error;
    }
    if (response.type !== "file" || response.encoding !== "base64")
      throw new Error("The workflow path is not a readable file.");
    return {
      sha: response.sha,
      content: Buffer.from(response.content, "base64").toString("utf8"),
    };
  }

  /** Check the pinned Git tree so symlinks cannot satisfy the migration guard. */
  async hasValidationRecipe(repository, ref) {
    const [owner, name] = repository.split("/");
    const response = await this.json([
      "api",
      "graphql",
      "-f",
      "query=query($owner:String!,$name:String!,$expression:String!){repository(owner:$owner,name:$name){object(expression:$expression){... on Tree {entries{name mode}}}}}",
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-f",
      `expression=${ref}:${VALIDATION_ACTION_DIR}`,
    ]);
    const entries = response.data?.repository?.object?.entries;
    return !!entries?.some(
      ({ name, mode }) =>
        name === "action.yml" && [33188, 33261].includes(mode),
    );
  }

  pullRequests(repository, base) {
    return this.json([
      "pr",
      "list",
      "--repo",
      repository,
      "--base",
      base,
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "url,headRefName,isCrossRepository",
    ]);
  }

  compare(repository, base, head) {
    return this.api(
      `repos/${repository}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    );
  }

  async head(repository, branch) {
    const response = await this.api(
      `repos/${repository}/git/ref/heads/${encodeURIComponent(branch)}`,
    );
    return response.object.sha;
  }

  /** Read the commit behind a setup ref after an uncertain workflow write. */
  commit(repository, sha) {
    return this.api(`repos/${repository}/commits/${sha}`);
  }

  /** Look up the exact open setup PR for one repository, ref, and base. */
  async setupPullRequest(repository, base, branch) {
    const [owner] = repository.split("/");
    const query = new URLSearchParams({
      state: "open",
      head: `${owner}:${branch}`,
      base,
    });
    const pulls = await this.api(`repos/${repository}/pulls?${query}`);
    return pulls.find(
      (pull) =>
        pull.head?.repo?.full_name === repository &&
        pull.head.ref === branch &&
        pull.base?.ref === base,
    );
  }

  async setSecret(repository, apiKey) {
    await this.execute(
      ["secret", "set", "OPENAI_API_KEY", "--repo", repository],
      {
        input: `${apiKey}\n`,
      },
    );
  }

  createBranch(repository, branch, sha) {
    return this.api(`repos/${repository}/git/refs`, "POST", {
      ref: `refs/heads/${branch}`,
      sha,
    });
  }

  /** Atomically remove an installer ref only at the last commit it wrote. */
  async deleteBranch(repositoryId, branch, expectedHead) {
    const response = await this.api("graphql", "POST", {
      query:
        "mutation($input:UpdateRefsInput!){updateRefs(input:$input){clientMutationId}}",
      variables: {
        input: {
          repositoryId,
          refUpdates: [
            {
              name: `refs/heads/${branch}`,
              beforeOid: expectedHead,
              afterOid: "0".repeat(40),
            },
          ],
        },
      },
    });
    if (!response.data?.updateRefs)
      throw new Error("GitHub did not confirm branch cleanup.");
  }

  /** Read the recorded setup PR even if its draft, head or base has changed. */
  pullRequest(url) {
    return this.json([
      "pr",
      "view",
      url,
      "--json",
      "state,isDraft,headRefName,headRefOid,baseRefName,isCrossRepository",
    ]);
  }

  /** Close the draft created by this setup attempt. */
  closePullRequest(url) {
    return this.execute(["pr", "close", url]);
  }

  /** Write only the installer-selected workflow path on the setup branch. */
  writeWorkflow(repository, branch, content, sha, path = WORKFLOW_PATH) {
    return this.api(`repos/${repository}/contents/${path}`, "PUT", {
      message: setupCommitMessage(branch, path),
      content: Buffer.from(content).toString("base64"),
      branch,
      ...(sha ? { sha } : {}),
    });
  }

  /** Open the reviewed workflow-pair setup as a draft pull request. */
  createPullRequest(repository, branch, base) {
    return this.api(`repos/${repository}/pulls`, "POST", {
      title: SETUP_TITLE,
      head: branch,
      base,
      draft: true,
      body: `## Summary\nLet a trusted user request adversarial review for an open, non-draft pull request in the same repository by applying the review label after implementation and checks. Use \`/codex\` in issue titles/bodies, comments or reviews to ask questions and request implementations. Review and command jobs show progress and use the selected OpenAI model. A separate trusted maintenance workflow provisions and updates repository memory without a model call.\n\n| Mechanism | What changes |\n|---|---|\n| Explicit adversarial reviews | Post feedback with read-only code access; newer runs cancel older reviews for the same PR. |\n| Requested tasks | Answer questions or implement changes with write access when a trusted user asks. |\n| Repository memory | Automatically stage learnings, publish exact merged revisions and provision an isolated memory branch. |\n\n## Design decisions\n- **Trusted events.** Review and command triggers are restricted to the selected GitHub users; review requests exclude closed, draft and fork PRs.\n- **Action revision.** The workflow pins the reviewed action commit.\n\n## Setup\nThe installer configures \`OPENAI_API_KEY\` or reuses the existing secret. Merge onto the default branch. Create the \`${REVIEW_TRIGGER_LABEL}\` label once if needed and apply it when the checked implementation is ready. Ordinary PR pushes do not call the reviewer. To request an interactive task, try \`/codex Summarise this issue. Do not change any files.\`\n\n## Verification\nGenerated by the guided installer. Check actual event delivery and task execution in this repository after merging.`,
    });
  }
}
