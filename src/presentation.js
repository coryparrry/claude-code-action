// Public comments are finding-led; the full artifact retains the original
// artwork, hierarchy and expandable evidence. Markup is renderer-owned.
import { safeProse, sensitive, validPath } from "./review.js";
const ASSETS =
  "https://raw.githubusercontent.com/coryparrry/claude-code-action/be563a0141be67d40aec19516bee27619995d250/assets/review";
const esc = (s) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const pic = (name, width = 20, alt = "") =>
  '<picture><source media="(prefers-color-scheme: dark)" srcset="' +
  ASSETS +
  "/" +
  name +
  '-dark.svg"><img src="' +
  ASSETS +
  "/" +
  name +
  '-light.svg" alt="' +
  alt +
  '" width="' +
  width +
  '" height="' +
  (width === 20 ? 20 : 22) +
  '" align="absmiddle"></picture>';
const heading = (icon, title) => "<h3>" + pic(icon) + " " + title + "</h3>";
const details = (title, body) =>
  "<details>\n<summary>" + title + "</summary>\n\n" + body + "\n\n</details>";
const pathText = (p) =>
  validPath(p) && !sensitive(p, p) ? "<code>" + esc(p) + "</code>" : null;
const plain = (s, max) => safeProse(s, max) || "";

function changes(groups, inventory) {
  const rows = [];
  for (const g of groups.slice(0, 8)) {
    const area = plain(g?.area, 120),
      desc = plain(g?.description, 1000);
    if (!area || !desc || !Array.isArray(g.files)) continue;
    const paths = [...new Set(g.files)]
      .filter((p) => inventory.has(p))
      .map(pathText)
      .filter(Boolean);
    if (!paths.length) continue;
    rows.push(
      "- **" +
        area +
        ":** " +
        desc +
        "\n  <sub>" +
        paths.slice(0, 3).join(" · ") +
        "</sub>" +
        (paths.length > 3
          ? "\n" +
            details(
              String(paths.length - 3) + " more files",
              paths.slice(3).join("<br>"),
            )
          : ""),
    );
  }
  return rows.join("\n");
}
function flow(steps) {
  if (!Array.isArray(steps) || steps.length < 2 || steps.length > 8) return "";
  const labels = steps.map((s) =>
    typeof s === "string" &&
    s.length <= 100 &&
    !sensitive("", s) &&
    !!safeProse(s, 100)
      ? s.replace(/[^\p{L}\p{N} /_.:()-]/gu, "").trim()
      : "",
  );
  if (!labels.every(Boolean)) return "";
  return (
    heading("flow", "Flow diagram") +
    "\n\n```mermaid\nflowchart LR\n" +
    labels.map((s, i) => " N" + i + '["' + s + '"]').join("\n") +
    "\n" +
    labels
      .slice(1)
      .map((_, i) => " N" + i + " --> N" + (i + 1))
      .join("\n") +
    "\n```"
  );
}
export function coverage(j, draft, receipt, scope) {
  const reviewed = new Set(
    draft.report.reviewed_paths.filter((p) => scope.inventory.has(p)),
  );
  const omissions = new Map();
  for (const row of draft.report.unread_paths) {
    if (row && scope.inventory.has(row.path)) {
      reviewed.delete(row.path);
      omissions.set(
        row.path,
        plain(row.reason, 500) || "Agent reported unread.",
      );
    }
  }
  for (const path of scope.inventory.keys()) {
    if (!reviewed.has(path) && !omissions.has(path))
      omissions.set(path, "Not confirmed in the agent report.");
  }
  // Distinguish reported coverage from mechanically observed tool reads.
  const missingReceipts = [];
  for (const p of reviewed) {
    const file = scope.inventory.get(p);
    const ref = file.status === "removed" ? j.mergeBase : j.head;
    const path = file.status === "removed" ? file.previous_filename || p : p;
    if (!receipt.reads.has(ref + ":" + path)) missingReceipts.push(p);
  }
  const pinned = reviewed.size - missingReceipts.length;
  return {
    reviewed: reviewed.size,
    pinned,
    gaps: Math.max(0, scope.total - reviewed.size),
    unknown: Math.max(0, scope.total - scope.inventory.size),
    omissions,
    missingReceipts,
    partial:
      draft.report.status !== "complete" ||
      reviewed.size !== scope.total ||
      scope.inventory.size !== scope.total ||
      !receipt.patchRead ||
      missingReceipts.length > 0,
  };
}
export function renderReview(j, draft, receipt, scope, result, marker) {
  const c = coverage(j, draft, receipt, scope);
  const count = result.comments.length;
  const outcome = count
    ? count +
      " independently confirmed new defect" +
      (count === 1 ? "" : "s") +
      "."
    : c.partial || result.withheld || result.verificationPartial
      ? "No publishable new findings; review has limitations."
      : "No actionable findings proposed in the inspected change.";
  const countText =
    "Agent reported inspecting **" +
    c.reviewed +
    " of " +
    scope.total +
    "** changed files; " +
    c.pinned +
    " have recorded immutable source-return receipts. " +
    "GitHub diff read: " +
    (receipt.patchRead ? "recorded." : "not established.") +
    " This is static inspection, not proof of complete coverage or a passing CI run.";
  const gaps =
    c.gaps || c.partial || c.unknown
      ? "\n\n**Incomplete coverage.** " +
        c.gaps +
        " changed path(s) not reported reviewed; " +
        c.unknown +
        " unavailable in GitHub's file inventory. "
      : "\n\nNo omissions reported by the reviewing agent.";
  const omissions = [...c.omissions]
    .slice(0, 50)
    .map(([p, r]) => {
      const name = pathText(p);
      return name ? "- " + name + ": " + r : "- Sensitive path omitted.";
    })
    .join("\n");
  const audit =
    countText +
    gaps +
    (omissions ? "\n\n" + omissions : "") +
    (c.missingReceipts.length
      ? "\n\n**No pinned source receipt:** " +
        c.missingReceipts.length +
        " reportedly reviewed file(s). " +
        c.missingReceipts.slice(0, 20).map(pathText).filter(Boolean).join(", ")
      : "") +
    (result.verificationPartial
      ? "\n\nIndependent verification reported incomplete scope."
      : "") +
    (c.omissions.size > 50
      ? "\n\n" + (c.omissions.size - 50) + " additional omitted paths."
      : "") +
    "\n\nCandidate disposition: " +
    count +
    " confirmed, " +
    result.withheld +
    " withheld, " +
    result.repeated +
    " previously reported. " +
    (draft.findings.length || draft.learning
      ? "A fresh verifier session checked the draft; "
      : "No independent finding verification was necessary; ") +
    "no tests or code executed." +
    (receipt.requestedSpecialists
      ? "\n\nRequested two specialists; " +
        receipt.delegated +
        " subagent(s) returned recorded GitHub reads. " +
        (receipt.delegated < 2
          ? "Delegated inspection was not fully established."
          : "")
      : "");
  const risk = result.risk.level;
  const body = [
    heading("walkthrough", "Walkthrough") +
      "\n\n" +
      plain(draft.report.walkthrough, 1200) +
      "\n\n**Review outcome:** " +
      outcome,
    heading("changes", "Changes") +
      "\n\n" +
      (changes(draft.report.changes, scope.inventory) ||
        "No verified change groups available."),
    flow(draft.report.flow),
    details(
      "Inspection risk · " + risk,
      plain(result.risk.explanation, 1000) +
        "\n\nThis is not a merge approval.",
    ),
    details(pic("scope") + " Review scope & verification", audit),
    "<sub>Reviewed head: <code>" +
      j.head +
      "</code> · merge base: <code>" +
      j.mergeBase +
      "</code></sub>",
  ]
    .filter(Boolean)
    .join("\n\n");
  // Only independently confirmed findings reach this public summary. Keep
  // the entire native inline review and the rich artifact, even when there
  // are too many findings (or too much evidence) for a short summary.
  const prioritized = [...result.summaries].sort(
    (a, b) => Number(b.severity === "high") - Number(a.severity === "high"),
  );
  const shortFindings = prioritized.slice(0, 5).map((f) => {
    const location =
      "<code>" +
      esc(f.path) +
      ":" +
      f.line +
      "</code>" +
      (f.side === "LEFT" ? " (removed line)" : "");
    return (
      "**" +
      f.title +
      (f.title.endsWith(".") ? "** " : ".** ") +
      location +
      " " +
      (f.body.length <= 650
        ? f.body
        : "The full impact and correction are in the inline finding.")
    );
  });
  const extra = Math.max(0, count - shortFindings.length);
  const status =
    c.partial || result.withheld || result.verificationPartial
      ? "**Review limitations.** See scope below; this is not a merge approval."
      : "";
  const shortOmissions = [...c.omissions]
    .slice(0, 3)
    .map(([path, reason]) => {
      const name = pathText(path);
      return name ? "- " + name + ": " + reason : "- Sensitive path omitted.";
    })
    .join("\n");
  const publicAudit =
    countText +
    gaps +
    (shortOmissions ? "\n\n" + shortOmissions : "") +
    (c.omissions.size > 3
      ? "\n\n" +
        (c.omissions.size - 3) +
        " more omitted paths in the full report."
      : "") +
    (c.missingReceipts.length
      ? "\n\n**No pinned source receipt:** " +
        c.missingReceipts.length +
        " reportedly reviewed file(s)."
      : "") +
    (result.verificationPartial
      ? "\n\nIndependent verification reported incomplete scope."
      : "") +
    "\n\nCandidate disposition: " +
    count +
    " confirmed, " +
    result.withheld +
    " withheld, " +
    result.repeated +
    " previously reported. No tests or code executed." +
    (receipt.requestedSpecialists
      ? "\n\nRequested two specialists; " +
        receipt.delegated +
        " subagent(s) returned recorded GitHub reads. " +
        (receipt.delegated < 2
          ? "Delegated inspection was not fully established."
          : "")
      : "") +
    "\n\nInspection risk: " +
    risk +
    ". This is not a merge approval.";
  const reviewBody = [
    "**PR review · `" + j.head.slice(0, 8) + "`**",
    ...shortFindings,
    count ? "" : outcome,
    extra
      ? "**" + extra + " more confirmed findings** in the inline review."
      : "",
    status,
    "Static review · " +
      count +
      " confirmed · " +
      c.pinned +
      "/" +
      scope.total +
      " source receipts · tests not run.",
    details("Review scope & verification", publicAudit),
    "Full walkthrough and evidence in the PR artifact when available.",
  ]
    .filter(Boolean)
    .join("\n\n");
  const limit = 180_000;
  const intro =
    Buffer.byteLength(body) <= limit - 1000
      ? body
      : reviewBody +
        "\n\n**Artifact scope:** Full overview exceeded the artifact display limit; see the pinned PR for remaining detail.";
  let artifact = intro + "\n\n## Confirmed findings\n\n";
  let shown = 0;
  for (const finding of result.comments) {
    const section =
      "### " +
      pathText(finding.path) +
      " · " +
      finding.side +
      " " +
      finding.line +
      "\n\n" +
      finding.body +
      "\n\n";
    if (Buffer.byteLength(artifact + section) > limit - 500) break;
    artifact += section;
    shown++;
  }
  if (!result.comments.length)
    artifact += "No new publishable finding. See scope and verification above.";
  else if (shown < result.comments.length)
    artifact +=
      "**" +
      (result.comments.length - shown) +
      " additional confirmed findings** remain in the native inline review; omitted here because the artifact display limit was reached.";
  return {
    review: {
      commit_id: j.head,
      event: "COMMENT",
      body: reviewBody + "\n\n" + marker,
      comments: result.comments,
    },
    artifact,
    coverage: c,
  };
}
