import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.js" with { type: "cf-worker" };

const name = "openai-pr-reviewer";
export default defineConfig({
  worker: {
    name,
    entrypoint,
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    exports: { ReviewRoom: exports.durableObject({ storage: "sqlite" }) },
    env: {
      REVIEWS: bindings.durableObject({
        worker: name,
        exportName: "ReviewRoom",
      }),
      REVIEW_BUDGET_CENTS: bindings.text("500"),
      VERIFY_BUDGET_CENTS: bindings.text("250"),
      REVIEW_MODE: bindings.text("automatic"),
      REVIEW_LABEL: bindings.text("adversarial-review"),
      GITHUB_APP_ID: bindings.secret(),
      GITHUB_PRIVATE_KEY: bindings.secret(),
      GITHUB_WEBHOOK_SECRET: bindings.secret(),
      OPENAI_API_KEY: bindings.secret(),
    },
  },
});
