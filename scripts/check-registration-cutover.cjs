// Run against two completed Next production builds and a migrated, disposable
// loopback PostgreSQL instance. See docs/ocm-supervised-deployment.md.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHmac, randomBytes, randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { PrismaClient } = require("@prisma/client");
const { chromium } = require("playwright-core");

const [, , scenario, buildA, buildB] = process.argv;
assert.ok(["legacy", "fixed"].includes(scenario) && buildA && buildB,
  "Usage: check-registration-cutover.cjs legacy|fixed BUILD_A BUILD_B");
const buildId = (directory) => readFileSync(path.join(directory, ".next", "BUILD_ID"), "utf8");
assert.notEqual(buildId(buildA), buildId(buildB), "Expected two independently built releases");
const database = new URL(process.env.OCM_REGRESSION_DATABASE_URL);
assert.equal(database.protocol, "postgresql:");
assert.equal(database.hostname, "127.0.0.1");
assert.equal(database.pathname, "/ocm_registration_test");

const secret = process.env.OCM_REGRESSION_AUTH_SECRET || randomBytes(32).toString("hex");
const prisma = new PrismaClient({ datasourceUrl: database.href });
const next = require.resolve("next/dist/bin/next");
const children = [];
const marker = randomUUID();
let backend;
let browser;
const proxy = http.createServer((request, response) => {
  const upstream = http.request({
    hostname: "127.0.0.1", port: backend, path: request.url,
    method: request.method, headers: request.headers,
  }, (result) => {
    response.writeHead(result.statusCode, result.headers);
    result.pipe(response);
  });
  upstream.on("error", () => response.destroy());
  request.pipe(upstream);
});

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

async function start(directory) {
  const reservation = http.createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const processEnv = {
    ...process.env, AUTH_SECRET: secret, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
    AUTH_COOKIE_SECURE: "true", TRUST_PROXY_HEADERS: "false",
    DATABASE_URL: database.href, DIRECT_URL: database.href,
  };
  const child = spawn(process.execPath, [next, "start", "-H", "127.0.0.1", "-p", String(port)],
    { cwd: path.resolve(directory), env: processEnv, stdio: ["ignore", "ignore", "pipe"] });
  children.push(child);
  let errors = "";
  child.stderr.on("data", (chunk) => { errors += chunk; });
  for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
    try {
      const ready = await fetch(`http://127.0.0.1:${port}/api/health/ready`, { signal: AbortSignal.timeout(1000) });
      if (ready.ok) return { port, errors: () => errors };
    } catch {}
    await delay(200);
  }
  throw new Error("Production test build did not become ready");
}

async function fill(page, origin, lastName) {
  await page.goto(`${origin}/patients/new`, { waitUntil: "networkidle" });
  await page.locator('[name="lastName"]').fill(lastName);
  await page.locator('[name="firstName"]').fill("Synthetic");
  await page.locator('[name="birthDate"]').fill("1990-04-02");
  await page.locator('[name="medicalHistory"]').fill("Synthetic medical history");
  await page.locator('[name="previousClinic"]').fill("Synthetic prior clinic");
  await page.locator('[name="additionalMedicalInformation"]').fill("Synthetic notes");
}

async function main() {
  const clinic = await prisma.clinic.upsert({
    where: { id: "main-clinic" }, update: {},
    create: { id: "main-clinic", name: "Synthetic clinic", address: "", contact: "", email: "" },
  });
  const user = await prisma.user.create({
    data: {
      clinicId: clinic.id, name: "Synthetic staff", email: `${marker}@example.test`,
      role: "ADMIN", passwordHash: "fixture-account-no-password", passwordChangedAt: new Date(),
    },
  });
  const payload = Buffer.from(JSON.stringify({
    userId: user.id, email: user.email, sessionVersion: user.sessionVersion,
    role: user.role, exp: Date.now() + 60 * 60 * 1000,
  })).toString("base64url");
  const signed = `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
  const a = await start(buildA);
  const b = await start(buildB);
  const origin = `http://127.0.0.1:${await listen(proxy)}`;
  backend = a.port;
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe",
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addCookies([{ url: origin, name: "clinic_session", value: signed, httpOnly: true, secure: true }]);
  const page = await context.newPage();
  const browserErrors = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  const button = page.getByRole("button", { name: "Create Patient" });
  const staleName = `${marker}-stale`;
  await fill(page, origin, staleName);
  if (scenario === "fixed") {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  backend = b.port;
  const endpoint = scenario === "legacy" ? "/patients/new" : "/api/patients/register";
  const post = () => page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === endpoint);
  const [response] = await Promise.all([post(), button.click()]);
  if (scenario === "legacy") {
    await delay(500);
    assert.equal(response.status(), 404);
    assert.match(b.errors(), /Failed to find Server Action/);
    assert.equal(await prisma.patient.count({ where: { lastName: staleName } }), 0);
    console.log(`Stale Server Action: HTTP 404, no insert, browser page errors: ${browserErrors.length}`);
    const fresh = await context.newPage();
    const freshName = `${marker}-legacy-fresh`;
    await fill(fresh, origin, freshName);
    const [freshResponse] = await Promise.all([
      fresh.waitForResponse((reply) => reply.request().method() === "POST" && new URL(reply.url()).pathname === endpoint),
      fresh.getByRole("button", { name: "Create Patient" }).click(),
    ]);
    assert.equal(freshResponse.status(), 303);
    await fresh.waitForURL(/\/patients\/[a-z0-9]+$/);
    assert.equal(await prisma.patient.count({ where: { lastName: freshName } }), 1);
    console.log("Fresh legacy form: HTTP 303, patient profile loaded, one row verified.");
    return;
  }
  assert.equal(response.status(), 200);
  await page.waitForURL(/\/patients\/[a-f0-9-]+$/);
  const patient = await prisma.patient.findFirstOrThrow({ where: { lastName: staleName } });
  assert.equal(patient.medicalHistory, "Synthetic medical history");
  assert.equal(patient.previousMedicalDetails.previousClinic, "Synthetic prior clinic");
  assert.equal(patient.additionalMedicalInformation, "Synthetic notes");

  const retryName = `${marker}-retry`;
  await fill(page, origin, retryName);
  const routePattern = "**/api/patients/register";
  await page.route(routePattern, async (route) => {
    const saved = await route.fetch();
    assert.equal(saved.status(), 200);
    await route.abort("failed");
  }, { times: 1 });
  await button.click();
  await page.getByRole("alert").filter({ hasText: "save could not be confirmed" }).waitFor();
  assert.equal(await page.locator('[name="lastName"]').inputValue(), retryName);
  assert.equal(await page.locator('[name="previousClinic"]').inputValue(), "Synthetic prior clinic");
  assert.equal(await page.evaluate(() => {
    const attempt = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(attempt);
    return attempt.defaultPrevented;
  }), true);
  assert.equal(await prisma.patient.count({ where: { lastName: retryName } }), 1);
  await button.click();
  await page.waitForURL(/\/patients\/[a-f0-9-]+$/);
  assert.equal(await prisma.patient.count({ where: { lastName: retryName } }), 1);

  const normalName = `${marker}-normal`;
  await fill(page, origin, normalName);
  await page.locator('[name="firstName"]').fill("   ");
  const [invalid] = await Promise.all([post(), button.click()]);
  assert.equal(invalid.status(), 400);
  await page.getByRole("alert").filter({ hasText: "First and last name are required" }).waitFor();
  assert.equal(await page.locator('[name="lastName"]').inputValue(), normalName);
  assert.equal(await prisma.patient.count({ where: { lastName: normalName } }), 0);
  await page.locator('[name="firstName"]').fill("Synthetic");
  await button.click();
  await page.waitForURL(/\/patients\/[a-f0-9-]+$/);
  assert.equal(await prisma.patient.count({ where: { lastName: normalName } }), 1);

  const concurrentName = `${marker}-concurrent`;
  await fill(page, origin, concurrentName);
  const replies = await page.locator('form[action="/api/patients/register"]').evaluate(async (form) =>
    Promise.all([0, 1].map(async () => {
      const reply = await fetch(form.action, { method: "POST", body: new FormData(form) });
      return [reply.status, await reply.json()];
    })),
  );
  assert.equal(replies[0][0], 200);
  assert.deepEqual(replies[0], replies[1]);
  assert.equal(await prisma.patient.count({ where: { lastName: concurrentName } }), 1);
  assert.equal((await fetch(`${origin}${endpoint}`, { method: "POST", body: new FormData() })).status, 403);
  const foreign = await fetch(`${origin}${endpoint}`, {
    method: "POST", body: new FormData(),
    headers: { Cookie: `clinic_session=${signed}`, Origin: "https://unrelated.example.test" },
  });
  assert.equal(foreign.status, 403);
  assert.deepEqual(browserErrors, []);
  console.log("Registration passed after cutover and on the current build. Validation and lost responses preserved entries, retry returned the same patient, concurrent requests created one row, and unauthorized and cross-origin requests were denied.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await browser?.close();
  for (const child of children) child.kill();
  proxy.close();
  await prisma.$disconnect();
});
