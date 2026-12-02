const { spawnSync } = require("node:child_process");
const browser = process.argv.includes("--browser");
const serverSuites = [
  "production", "patient-numbering", "patient-qr", "admin-record-management",
  "clinical-patch", "dashboard-insights", "follow-up-monitoring", "handoff-profile",
  "item-approval-stock", "monthly-reports", "patient-workflow-updates",
  "personal-item-requests", "prepush-review", "query-efficiency", "records-queue",
  "review-regressions", "survey-corrections", "visit-forms", "workflow-notifications",
  "agency-offices", "password-recovery",
];
const browserSuites = [
  ["clinic-layout"], ["draft-interactions"], ["follow-up-ui"],
  ["interaction-feedback"], ["notification-interactions"], ["patient-workflow-ui"],
  ["search-typing"], ["view-retention"], ["workflow-layout"],
  ["agency-offices", "--browser"], ["dashboard-insights", "--browser"],
  ["follow-up-monitoring", "--browser"], ["handoff-profile", "--browser"],
  ["item-approval-stock", "--browser"], ["monthly-reports", "--browser"],
  ["personal-item-requests", "--browser"], ["service-cancellation", "--browser"],
  ["password-recovery", "--browser"],
];
const suites = browser ? browserSuites : [...serverSuites, "service-cancellation"].map(name => [name]);
const failures = [];
for (const [name, ...args] of suites) {
  const result = spawnSync(process.execPath, [`scripts/check-${name}.cjs`, ...args], { stdio: "inherit", env: process.env });
  if (result.error || result.status !== 0) failures.push(name);
}
console.log(`${browser ? "Browser" : "Server"} regression suites: ${suites.length}; failures: ${failures.length}${failures.length ? ` (${failures.join(", ")})` : ""}.`);
if (failures.length) process.exitCode = 1;
