const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const { Prisma } = require("@prisma/client");
function load(file) {
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  new Function("require", "module", "exports", code)(require, module, module.exports);
  return module.exports;
}
const { getActionErrorMessage } = load("src/lib/action-feedback.ts");
const privateMessage = "Patient medical details and C:/private/server/path must not enter browser URLs";
const databaseErrors = [
  new Prisma.PrismaClientKnownRequestError(privateMessage, { code: "P2003", clientVersion: "5.22.0" }),
  new Prisma.PrismaClientKnownRequestError(privateMessage, { code: "P2028", clientVersion: "5.22.0" }),
  new Prisma.PrismaClientValidationError(privateMessage, { clientVersion: "5.22.0" }),
  new Prisma.PrismaClientUnknownRequestError(privateMessage, { clientVersion: "5.22.0" }),
  new Prisma.PrismaClientInitializationError(privateMessage, "5.22.0"),
  new Prisma.PrismaClientRustPanicError(privateMessage, "5.22.0"),
];
for (const error of databaseErrors) {
  const feedback = getActionErrorMessage(error);
  assert.ok(!feedback.includes(privateMessage));
  assert.match(feedback, /database could not complete/);
}
for (const [code, expected] of [["P2002", "already exists"], ["P2025", "not found"]]) {
  assert.match(getActionErrorMessage(new Prisma.PrismaClientKnownRequestError(privateMessage, { code, clientVersion: "5.22.0" })), new RegExp(expected));
}
assert.equal(getActionErrorMessage(new Error("Enter a cancellation reason.")), "Enter a cancellation reason.");
const rbac = load("src/lib/rbac.ts");
for (const role of ["ADMIN", "DOCTOR", "NURSE", "DOCTOR_NURSE", "RECORDS"]) assert.ok(rbac.canAccessPath(role, "/follow-ups"));
for (const role of ["PHARMACIST", "SUPPLY_OFFICER"]) assert.ok(!rbac.canAccessPath(role, "/follow-ups"));
assert.ok(!fs.readFileSync("src/app/follow-ups/page.tsx", "utf8").includes("\uFFFD"));
console.log("PASS: sanitized Prisma diagnostics, preserved validation messages, shared follow-up route permissions, and valid page-label encoding.");
