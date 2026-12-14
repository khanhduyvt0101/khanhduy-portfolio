import { defineConfig } from "./kit/core/config/src/index.ts";

// What is installed lives in .kit/manifest.json. This file holds choices and overrides only.
// The web pack tests no website flow and its deploy plan step lives in the deleted server package
// (.kit/customizations.md): the website's tests and deploy dry run are declared here.
const websiteInputs = [
  "packages/website/**",
  "packages/util/**",
  "kit/core/watch/js/**",
  "kit/core/rollout/**",
  "!**/worker-configuration.d.ts",
];
const websiteTest = { id: "website:test", run: "bun run test", cwd: "packages/website", inputs: websiteInputs };

export default defineConfig({
  // Live chat (kit support-chat): the support desk every page's security headers must allow (gate step support-chat:csp).
  supportDesk: "https://support.khanhduy.com",
  gates: {
    fast: [websiteTest],
    full: [
      {
        id: "typecheck",
        run: "bunx tsc --noEmit",
        inputs: ["kit.config.ts", "tsconfig.json", "kit/core/config/**"],
      },
      websiteTest,
    ],
    deploy: [
      {
        id: "website:deploy-plan",
        run: "bun scripts/deploy.ts production --dry-run",
        cwd: "packages/website",
        inputs: websiteInputs,
        timeoutSec: 300,
        after: ["web:website:build"],
      },
    ],
  },
  // services: { watch: { url: "https://hub.khanhduy.com", tokenEnv: "WATCH_READ_TOKEN" } },
  // Owner-facing text of cashbook (alerts, daily report, CLI results): OWNER_LOCALE=en|vi in its env (default en).
  // Autopilot (skills kit-agent-host, kit-autopilot-setup, kit-reporting; API: kit/core/autopilot/README.md).
  // Agent command: Claude Code and Codex have ready drivers (kit/core/autopilot/agent-hosts/<host>/README.md, the
  // line below runs Claude Code); Hermes Agent and others: a one-shot command from the host's docs (kit-agent-host).
  // Scheduler: the host's own, or OS timers (kit/core/autopilot/schedulers/os-timers.ts). Report sinks are optional.
  // autopilot: {
  //   agent: {
  //     command: "bun kit/core/autopilot/agent-hosts/claude-code/driver.ts --prompt-file {prompt_file} --usage-file {usage_file} --max-turns {max_turns} --max-budget-usd {max_budget_usd} --model {model} --effort {effort} --profile {profile} --toolsets {toolsets}",
  //   },
  //   // A chat command, a webhook, a mail command, or a router that sends only `needs you`/unfixed urgent at once.
  //   report: { sinks: [{ type: "command", run: "<command that sends stdin to the owner>" }] },
  //   dailyBudgetUsd: /* owner-approved cap */,
  //   jobs: [{ id: "bugfix", kind: "bugfix", schedule: "13 */6 * * *", deploy: false }],
  // },
  // Declared and dry-run only; no scheduler entry exists (enabling is a human step: .kit/human-checklist.md).
  // Owner rule: nothing reaches production without his OK, so jobs stop at a PR (merge "pr", no deploy).
  autopilot: {
    agent: {
      // Hermes Agent one-shot mode (kit-agent-host); the runner runs this through a shell.
      command: 'hermes -z "$(cat {prompt_file})" --usage-file {usage_file} -t {toolsets}',
      toolsets: ["terminal", "file"],
    },
    jobs: [
      {
        id: "bugfix",
        kind: "bugfix",
        schedule: "13 */6 * * *",
        merge: "pr",
        deploy: false,
        maxTurns: 100,
        timeoutMin: 60,
      },
      { id: "kit-update", kind: "kit-update", schedule: "weekly mon 02:41", merge: "pr" },
    ],
  },
});
