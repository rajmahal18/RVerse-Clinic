const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
function load(file, mocks = {}, stubImports = false) {
  const m = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  new Function("require", "module", "exports", code)(
    (id) =>
      id in mocks
        ? mocks[id]
        : id === "@/lib/password-policy"
          ? load("src/lib/password-policy.ts")
          : stubImports && id.startsWith("@/")
            ? {}
            : require(id),
    m,
    m.exports,
  );
  return m.exports;
}
const passwords = load("src/lib/password.ts");
let state, user, csrf, failLog, cleared, onLock;
function reset() {
  csrf = true;
  failLog = false;
  cleared = false;
  onLock = null;
  state = {
    users: [
      {
        id: "admin",
        clinicId: "a",
        name: "Admin",
        email: "admin@test",
        role: "ADMIN",
        isActive: true,
        deletedAt: null,
        sessionVersion: 1,
        mustChangePassword: false,
        passwordHash: passwords.hashPassword("AdminPassword1!"),
      },
      {
        id: "staff",
        clinicId: "a",
        name: "Staff",
        email: "staff@test",
        role: "NURSE",
        isActive: true,
        deletedAt: null,
        sessionVersion: 2,
        mustChangePassword: false,
        passwordHash: passwords.hashPassword("OldPassword1!"),
      },
      { id: "foreign", clinicId: "b", isActive: true, deletedAt: null },
    ],
    logs: [],
  };
  user = { ...state.users[0] };
}
const matches = (item, where) =>
  Object.entries(where).every(([key, value]) => item[key] === value);
const tx = {
  $queryRaw: async () => {
    if (onLock) {
      const hook = onLock;
      onLock = null;
      hook();
    }
    return [];
  },
  user: {
    findFirst: async ({ where }) =>
      state.users.find((u) => matches(u, where)) || null,
    update: async ({ where, data }) => {
      const u = state.users.find((u) => u.id === where.id);
      Object.assign(u, data, { sessionVersion: u.sessionVersion + 1 });
      return u;
    },
  },
  activityLog: {
    count: async ({ where }) =>
      state.logs.filter(
        (l) =>
          l.action === where.action &&
          l.userId === where.userId &&
          l.status === where.status,
      ).length,
    create: async ({ data }) => {
      if (failLog) throw new Error("Audit unavailable");
      state.logs.push(data);
    },
  },
};
const prisma = {
  ...tx,
  $transaction: async (fn) => {
    const before = structuredClone(state);
    try {
      return await fn(tx);
    } catch (e) {
      state = before;
      throw e;
    }
  },
};
const auth = {
  getCurrentUser: async (options) =>
    user && (!user.mustChangePassword || options?.allowPasswordChange)
      ? user
      : null,
  clearAuthCookie: async () => {
    cleared = true;
  },
};
const actions = load("src/app/actions/password-recovery.ts", {
  "@/lib/auth": auth,
  "@/lib/prisma": { prisma },
  "@/lib/password": passwords,
  "@/lib/csrf": {
    assertValidCsrfToken: async () => {
      if (!csrf) throw new Error("CSRF rejected");
    },
  },
  "@/lib/action-feedback": { getActionErrorMessage: (e) => e.message },
  "next/cache": { revalidatePath() {} },
  "next/navigation": {
    redirect: (url) => {
      throw Object.assign(new Error(decodeURIComponent(url)), {
        redirect: url,
      });
    },
  },
});
function form(values) {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
}
const resetForm = () =>
  form({ userId: "staff", adminPassword: "AdminPassword1!" });
async function main() {
  assert.equal(
    passwords.verifyPassword(
      "AnyPassword1!",
      "scrypt:0123456789abcdef0123456789abcdef:zz",
    ),
    false,
    "Malformed stored hashes must never accept a password",
  );
  const validHash = passwords.hashPassword("ValidPassword1!");
  for (const invalid of [
    null,
    "",
    "scrypt:salt:garbage",
    validHash.slice(0, -2),
    validHash + ".extra",
    validHash + ":extra",
    validHash.replace("scrypt", "other"),
  ])
    assert.equal(passwords.verifyPassword("ValidPassword1!", invalid), false);
  assert.equal(passwords.verifyPassword("ValidPassword1!", validHash), true);
  assert.equal(passwords.verifyPassword("WrongPassword1!", validHash), false);
  const priorNow = Date.now;
  reset();
  try {
    let clock = Date.parse("2027-03-31T23:59:59+08:00");
    Date.now = () => clock;
    onLock = () => {
      clock = Date.parse("2027-04-01T00:00:00+08:00");
    };
    const response = await actions.resetStaffPasswordAction(resetForm());
    assert.ok(
      response.error,
      "Admin becoming overdue while waiting for the lock must not reset a password",
    );
    assert.equal(state.users[1].sessionVersion, 2);
  } finally {
    Date.now = priorNow;
  }
  const policy = load("src/lib/password-policy.ts");
  const legacy = {
    createdAt: new Date("2020-01-01T00:00:00+08:00"),
    passwordChangedAt: null,
  };
  assert.equal(
    policy.passwordChangeDueAt(legacy).toISOString(),
    "2027-03-31T16:00:00.000Z",
  );
  assert.equal(
    policy.isPasswordChangeDue(
      legacy,
      new Date("2027-03-31T23:59:59.999+08:00"),
    ),
    false,
  );
  assert.equal(
    policy.isPasswordChangeDue(legacy, new Date("2027-04-01T00:00:00+08:00")),
    true,
  );
  assert.equal(
    policy.isPasswordChangeDue(legacy, new Date("2026-12-31T23:59:59+08:00")),
    false,
  );
  assert.equal(
    policy
      .passwordChangeDueAt({
        ...legacy,
        passwordChangedAt: new Date("2026-12-20T10:00:00+08:00"),
      })
      .toISOString(),
    "2027-03-31T16:00:00.000Z",
  );
  assert.equal(
    policy
      .passwordChangeDueAt({ createdAt: new Date("2027-02-10T09:30:00+08:00") })
      .toISOString(),
    "2027-05-10T01:30:00.000Z",
  );
  assert.equal(
    policy
      .passwordChangeDueAt({
        passwordChangedAt: new Date("2027-03-31T09:30:00+08:00"),
      })
      .toISOString(),
    "2027-06-30T01:30:00.000Z",
  );
  assert.equal(
    policy
      .passwordChangeDueAt({
        passwordChangedAt: new Date("2027-11-30T09:30:00+08:00"),
      })
      .toISOString(),
    "2028-02-29T01:30:00.000Z",
  );
  const own = (values = {}) =>
    actions.changeOwnPasswordAction(
      form({
        currentPassword: "OldPassword1!",
        password: "MyNewPassword2!",
        confirmPassword: "MyNewPassword2!",
        ...values,
      }),
    );
  reset();
  user = null;
  await assert.rejects(own(), /session expired/);
  reset();
  user = { ...state.users[1] };
  csrf = false;
  await assert.rejects(own(), /CSRF/);
  reset();
  user = { ...state.users[1] };
  await assert.rejects(
    own({ password: "weak", confirmPassword: "weak" }),
    /at least 9/,
  );
  await assert.rejects(own({ confirmPassword: "different" }), /do.not.match/);
  await assert.rejects(own({ currentPassword: "" }), /Enter your current/);
  await assert.rejects(
    own({ password: "OldPassword1!", confirmPassword: "OldPassword1!" }),
    /different from your current/,
  );
  await assert.rejects(own({ currentPassword: "wrong" }), /incorrect/);
  assert.equal(state.users[1].sessionVersion, 2);
  assert.equal(cleared, false);
  for (let i = 0; i < 4; i++)
    await assert.rejects(own({ currentPassword: "wrong" }), /incorrect/);
  await assert.rejects(own(), /Too many/);
  reset();
  user = { ...state.users[1] };
  failLog = true;
  await assert.rejects(own(), /Audit/);
  assert.ok(
    passwords.verifyPassword("OldPassword1!", state.users[1].passwordHash),
  );
  assert.equal(state.users[1].sessionVersion, 2);
  assert.equal(cleared, false);
  reset();
  user = { ...state.users[1] };
  state.users[1].sessionVersion++;
  await assert.rejects(own(), /session expired/);
  reset();
  user = { ...state.users[1] };
  state.users[1].mustChangePassword = true;
  await assert.rejects(own(), /session expired/);
  reset();
  user = { ...state.users[1] };
  state.users[1].isActive = false;
  await assert.rejects(own(), /session expired/);
  reset();
  user = { ...state.users[1] };
  state.users[1].clinicId = "foreign";
  await assert.rejects(own(), /session expired/);
  for (const role of [
    "ADMIN",
    "DOCTOR",
    "NURSE",
    "DOCTOR_NURSE",
    "PHARMACIST",
    "SUPPLY_OFFICER",
    "RECORDS",
  ]) {
    reset();
    state.users[1].role = role;
    user = { ...state.users[1] };
    const otherHash = state.users[0].passwordHash;
    await assert.rejects(own({ userId: "admin" }), (e) =>
      e.redirect.startsWith("/login?message="),
    );
    assert.equal(state.users[0].passwordHash, otherHash);
    assert.equal(state.users[1].sessionVersion, 3);
    assert.ok(state.users[1].passwordChangedAt instanceof Date);
    assert.equal(cleared, true);
    assert.ok(
      passwords.verifyPassword("MyNewPassword2!", state.users[1].passwordHash),
    );
    assert.ok(
      !passwords.verifyPassword("OldPassword1!", state.users[1].passwordHash),
    );
    assert.ok(!JSON.stringify(state.logs).includes("MyNewPassword2!"));
    assert.ok(!JSON.stringify(state.logs).includes("OldPassword1!"));
  }
  console.log(
    "PASS: self-service password change for all roles, current-password verification, CSRF, validation, rate limit, account identity, stale/reset/deactivated session rejection, audit rollback, and session revocation.",
  );
  reset();
  csrf = false;
  assert.match(
    (await actions.resetStaffPasswordAction(resetForm())).error,
    /CSRF/,
  );
  reset();
  user.role = "NURSE";
  assert.match(
    (await actions.resetStaffPasswordAction(resetForm())).error,
    /Only administrators/,
  );
  reset();
  assert.match(
    (await actions.resetStaffPasswordAction(form({ userId: "admin" }))).error,
    /another administrator/,
  );
  reset();
  assert.match(
    (
      await actions.resetStaffPasswordAction(
        form({ userId: "foreign", adminPassword: "AdminPassword1!" }),
      )
    ).error,
    /active account/,
  );
  reset();
  state.users[1].isActive = false;
  assert.match(
    (await actions.resetStaffPasswordAction(resetForm())).error,
    /active account/,
  );
  reset();
  for (let i = 0; i < 5; i++)
    assert.match(
      (
        await actions.resetStaffPasswordAction(
          form({ userId: "staff", adminPassword: "wrong" }),
        )
      ).error,
      /verification failed/,
    );
  assert.match(
    (await actions.resetStaffPasswordAction(resetForm())).error,
    /Too many/,
  );
  reset();
  failLog = true;
  const old = state.users[1].passwordHash;
  assert.ok((await actions.resetStaffPasswordAction(resetForm())).error);
  assert.equal(state.users[1].passwordHash, old);
  assert.equal(state.users[1].sessionVersion, 2);
  reset();
  const result = await actions.resetStaffPasswordAction(resetForm());
  assert.ok(result.password);
  assert.ok(passwords.isStrongPassword(result.password));
  const staff = state.users[1];
  assert.ok(passwords.verifyPassword(result.password, staff.passwordHash));
  assert.ok(!passwords.verifyPassword("OldPassword1!", staff.passwordHash));
  assert.equal(staff.sessionVersion, 3);
  assert.equal(staff.mustChangePassword, true);
  assert.ok(staff.temporaryPasswordExpiresAt > new Date());
  assert.ok(!JSON.stringify(state.logs).includes(result.password));
  user = { ...staff };
  const change = (values) =>
    actions.changeTemporaryPasswordAction(form(values));
  await assert.rejects(
    change({ password: "weak", confirmPassword: "weak" }),
    /at least 9/,
  );
  await assert.rejects(
    change({ password: "NewPassword1!", confirmPassword: "different" }),
    /do.not.match/,
  );
  await assert.rejects(
    change({ password: result.password, confirmPassword: result.password }),
    /different from/,
  );
  state.users[1].temporaryPasswordExpiresAt = new Date(0);
  await assert.rejects(
    change({ password: "NewPassword1!", confirmPassword: "NewPassword1!" }),
    /expired/,
  );
  state.users[1].temporaryPasswordExpiresAt = new Date(Date.now() + 86400000);
  user.sessionVersion = 2;
  await assert.rejects(
    change({ password: "NewPassword1!", confirmPassword: "NewPassword1!" }),
    /expired/,
  );
  user.sessionVersion = 3;
  failLog = true;
  await assert.rejects(
    change({ password: "NewPassword1!", confirmPassword: "NewPassword1!" }),
    /Audit/,
  );
  assert.equal(state.users[1].mustChangePassword, true);
  assert.equal(cleared, false);
  failLog = false;
  await assert.rejects(
    change({ password: "NewPassword1!", confirmPassword: "NewPassword1!" }),
    (e) => e.redirect.startsWith("/login?message="),
  );
  assert.equal(state.users[1].mustChangePassword, false);
  assert.equal(state.users[1].temporaryPasswordExpiresAt, null);
  assert.equal(state.users[1].sessionVersion, 4);
  assert.ok(state.users[1].passwordChangedAt instanceof Date);
  assert.ok(
    passwords.verifyPassword("NewPassword1!", state.users[1].passwordHash),
  );
  assert.equal(cleared, true);
  await assert.rejects(
    change({ password: "OtherPassword1!", confirmPassword: "OtherPassword1!" }),
    /expired/,
  );
  // Real auth reader rejects restricted/expired users and stale versions, including API callers.
  reset();
  let cookie;
  const realAuth = load("src/lib/auth.ts", {
    "next/headers": {
      cookies: async () => ({ get: () => ({ value: cookie }) }),
    },
    "@/lib/auth-constants": { AUTH_COOKIE_NAME: "test" },
    "@/lib/security-config": {
      getAuthSecret: () => "isolated-test-secret",
      AUTH_COOKIE_SECURE: false,
    },
    "@/lib/prisma": { prisma },
  });
  const { createHmac } = require("node:crypto");
  const sign = (payload) => {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return (
      body +
      "." +
      createHmac("sha256", "isolated-test-secret")
        .update(body)
        .digest("base64url")
    );
  };
  const validPayload = {
    userId: "staff",
    email: "staff@test",
    role: "NURSE",
    sessionVersion: 2,
    exp: Date.now() + 60000,
  };
  assert.equal(
    realAuth.verifySessionToken(sign({ ...validPayload, exp: undefined })),
    null,
    "Node must reject missing expiry",
  );
  assert.equal(
    realAuth.verifySessionToken(sign({ ...validPayload, exp: Date.now() })),
    null,
    "Node must reject exact-expiry tokens",
  );
  cookie = realAuth.createSessionToken({
    userId: "staff",
    email: "staff@test",
    role: "NURSE",
    sessionVersion: 2,
  });
  assert.ok(await realAuth.getCurrentUser());
  state.users[1].mustChangePassword = true;
  state.users[1].temporaryPasswordExpiresAt = new Date(Date.now() + 86400000);
  assert.equal(await realAuth.getCurrentUser(), null);
  assert.ok(await realAuth.getCurrentUser({ allowPasswordChange: true }));
  state.users[1].temporaryPasswordExpiresAt = new Date(0);
  assert.equal(
    await realAuth.getCurrentUser({ allowPasswordChange: true }),
    null,
  );
  state.users[1].sessionVersion++;
  assert.equal(
    await realAuth.getCurrentUser({ allowPasswordChange: true }),
    null,
  );
  const edge = load("src/lib/auth-edge.ts", {
    "@/lib/auth-constants": { AUTH_COOKIE_NAME: "test" },
    "@/lib/security-config": { getAuthSecret: () => "isolated-test-secret" },
  });
  const fixedNow = Date.now;
  try {
    Date.now = () => Date.parse("2026-12-02T09:00:00+08:00");
    const base = { ...validPayload, exp: Date.now() + 60000 };
    for (const invalid of [
      { exp: undefined },
      { exp: null },
      { exp: "never" },
      { exp: Date.now() },
      { exp: Date.now() - 1 },
      { sessionVersion: -1 },
      { sessionVersion: 1.5 },
      { userId: 42 },
      { email: [] },
    ]) {
      const token = sign({ ...base, ...invalid });
      assert.equal(realAuth.verifySessionToken(token), null);
      assert.equal(await edge.verifyMiddlewareSession(token), null);
    }
    assert.equal(realAuth.verifySessionToken(sign(base) + ".extra"), null);
    assert.equal(
      await edge.verifyMiddlewareSession(sign(base) + ".extra"),
      null,
    );
    assert.ok(realAuth.verifySessionToken(sign(base)));
    assert.ok(await edge.verifyMiddlewareSession(sign(base)));
  } finally {
    Date.now = fixedNow;
  }
  await loginChecks(realAuth);
  cookie = realAuth.createSessionToken({
    userId: "staff",
    email: "staff@test",
    role: "NURSE",
    sessionVersion: 3,
    mustChangePassword: true,
  });
  const restricted = await edge.verifyMiddlewareSession(cookie);
  assert.equal(restricted.mustChangePassword, true);
  const rbac = load("src/lib/rbac.ts");
  const { middleware } = load("src/middleware.ts", {
    "next/server": {
      NextResponse: {
        redirect: (url) => ({ location: url.pathname }),
        next: () => ({ headers: { set() {} }, cookies: { set() {} } }),
      },
    },
    "@/lib/auth-edge": {
      AUTH_COOKIE_NAME: "test",
      verifyMiddlewareSession: async () => restricted,
    },
    "@/lib/csrf-constants": { CSRF_COOKIE_NAME: "csrf" },
    "@/lib/rbac": rbac,
    "@/lib/security-config": { AUTH_COOKIE_SECURE: false },
  });
  const request = (pathname) => ({
    nextUrl: { pathname },
    url: "http://localhost" + pathname,
    cookies: { get: () => ({ value: cookie }) },
    headers: new Headers(),
  });
  assert.equal(
    (await middleware(request("/patients"))).location,
    "/change-password",
  );
  assert.equal(
    (await middleware(request("/accounts"))).location,
    "/change-password",
  );
  assert.equal(
    (await middleware(request("/change-password"))).location,
    undefined,
  );
  restricted.mustChangePassword = false;
  restricted.passwordChangeDueAt = Date.now() - 1;
  assert.equal(
    (await middleware(request("/patients"))).location,
    "/change-password",
  );
  assert.equal(
    (await middleware(request("/change-password"))).location,
    undefined,
  );
  reset();
  const originalNow = Date.now;
  try {
    Date.now = () => Date.parse("2027-04-01T00:00:00+08:00");
    state.users[1].createdAt = legacy.createdAt;
    cookie = realAuth.createSessionToken({
      userId: "staff",
      email: "staff@test",
      role: "NURSE",
      sessionVersion: 2,
    });
    assert.equal(await realAuth.getCurrentUser(), null);
    const due = await realAuth.getCurrentUser({ allowPasswordChange: true });
    assert.equal(due.passwordChangeRequired, true);
    assert.equal(due.mustChangePassword, false);
    state.users[1].passwordChangedAt = new Date(Date.now());
    assert.equal(
      (await realAuth.getCurrentUser()).passwordChangeRequired,
      false,
    );
  } finally {
    Date.now = originalNow;
  }
  console.log(
    "PASS: January 1, 2027 baseline, April 1 first expiry, exact Manila boundaries, calendar months/end-of-month/leap-year handling, new-account cycles, active-session middleware and server/API enforcement.",
  );
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  try {
    await db.exec(
      'CREATE TABLE "User" (id TEXT PRIMARY KEY, "passwordHash" TEXT); INSERT INTO "User" VALUES (\'legacy\',\'preserved\');',
    );
    await db.exec(
      fs.readFileSync(
        "prisma/migrations/20261202020000_password_recovery/migration.sql",
        "utf8",
      ),
    );
    await db.exec(
      fs.readFileSync(
        "prisma/migrations/20261202030000_password_rotation/migration.sql",
        "utf8",
      ),
    );
    const rows = (await db.query('SELECT * FROM "User"')).rows;
    assert.equal(rows[0].passwordChangedAt, null);
    assert.equal(rows[0].mustChangePassword, false);
    assert.equal(rows[0].temporaryPasswordExpiresAt, null);
    assert.equal(rows[0].passwordHash, "preserved");
  } finally {
    await db.close();
  }
  console.log(
    "PASS: reset roles/clinic/CSRF/admin verification/rate limit, random secret hashing, expiry, revoked sessions, forced change, stale session rejection, audit rollback, no credential logs, and additive migration preserving legacy accounts.",
  );
  if (process.argv.includes("--browser")) await browserChecks();
}
async function loginChecks(realAuth) {
  let account,
    issued,
    limited = false,
    csrfOk = true;
  const attempts = [],
    logs = [];
  const login = load(
    "src/app/actions/workflow.ts",
    {
      "next/cache": { revalidatePath() {} },
      "next/headers": { headers: async () => new Headers() },
      "next/navigation": {
        redirect: (url) => {
          throw Object.assign(new Error(decodeURIComponent(url)), {
            redirect: url,
          });
        },
      },
      "@/lib/auth": {
        getCurrentUser: async () => null,
        createSessionToken: realAuth.createSessionToken,
        setAuthCookie: async (token) => {
          issued = token;
        },
      },
      "@/lib/password": passwords,
      "@/lib/prisma": {
        prisma: {
          user: {
            findUnique: async () => (account ? structuredClone(account) : null),
          },
          loginAttempt: {
            count: async () => (limited ? 5 : 0),
            create: async ({ data }) => {
              attempts.push(data);
            },
          },
        },
      },
      "@/lib/csrf": {
        assertValidCsrfToken: async () => {
          if (!csrfOk) throw Error("CSRF rejected");
        },
      },
      "@/lib/security-config": { TRUST_PROXY_HEADERS: false },
      "@/lib/login-next": load("src/lib/login-next.ts"),
      "@/lib/action-feedback": {
        getActionErrorMessage: (e) => e.message,
        appendActionFeedback: (url, key, value) =>
          url + "&" + key + "=" + encodeURIComponent(value),
      },
      "@/lib/activity-log": {
        writeActivityLog: async (data) => logs.push(data),
      },
    },
    true,
  ).loginAction;
  const authenticate = async (password, expected, next = "/reports") => {
    issued = null;
    await assert.rejects(
      login(form({ email: "staff@test", password, next })),
      (e) =>
        e.redirect === expected ||
        decodeURIComponent(e.redirect || "").includes(expected),
    );
    return issued ? realAuth.verifySessionToken(issued) : null;
  };
  const before = Date.now;
  try {
    let clock = Date.parse("2027-03-31T23:59:59+08:00");
    Date.now = () => clock;
    reset();
    account = {
      ...state.users[1],
      createdAt: new Date("2020-01-01"),
      passwordChangedAt: null,
    };
    assert.equal(
      (await authenticate("OldPassword1!", "/reports")).mustChangePassword,
      false,
    );
    clock = Date.parse("2027-04-01T00:00:00+08:00");
    const due = await authenticate("OldPassword1!", "/change-password");
    assert.ok(due.passwordChangeDueAt <= clock);
    account.passwordChangedAt = new Date(clock);
    assert.ok(
      (await authenticate("OldPassword1!", "/reports")).passwordChangeDueAt >
        clock,
    );
    await authenticate("OldPassword1!", "/dashboard", "https://outside.test");
    account.mustChangePassword = true;
    account.temporaryPasswordExpiresAt = new Date(clock + 60000);
    assert.equal(
      (await authenticate("OldPassword1!", "/change-password"))
        .mustChangePassword,
      true,
    );
    account.temporaryPasswordExpiresAt = new Date(clock);
    assert.equal(
      await authenticate("OldPassword1!", "Invalid email or password"),
      null,
    );
    assert.equal(attempts.at(-1).success, false);
    account.mustChangePassword = false;
    account.isActive = false;
    assert.equal(
      await authenticate("OldPassword1!", "Invalid email or password"),
      null,
    );
    account.isActive = true;
    assert.equal(
      await authenticate("wrong", "Invalid email or password"),
      null,
    );
    const previousHash = account.passwordHash;
    account.passwordHash = "scrypt:0123456789abcdef0123456789abcdef:zz";
    assert.equal(
      await authenticate("AnyPassword1!", "Invalid email or password"),
      null,
    );
    account.passwordHash = previousHash;
    limited = true;
    assert.equal(await authenticate("OldPassword1!", "Too many failed"), null);
    limited = false;
    csrfOk = false;
    assert.equal(await authenticate("OldPassword1!", "CSRF rejected"), null);
    assert.ok(!JSON.stringify(logs).includes("OldPassword1!"));
  } finally {
    Date.now = before;
  }
  console.log(
    "PASS: actual login action before/at policy cutoff, refreshed password age, temporary expiry, disabled/wrong credentials, CSRF/rate limits, safe redirects, and signed policy claims.",
  );
}

async function browserChecks() {
  const path = require("node:path"),
    os = require("node:os");
  const root = process.cwd(),
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "clinic-password-review-"));
  const webpack = require("next/dist/compiled/webpack/webpack");
  webpack.init();
  let browser;
  try {
    fs.writeFileSync(
      path.join(temp, "loader.cjs"),
      `const ts=require(${JSON.stringify(require.resolve("typescript"))});module.exports=s=>ts.transpileModule(s,{compilerOptions:{module:ts.ModuleKind.ESNext,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2020}}).outputText;`,
    );
    fs.writeFileSync(
      path.join(temp, "actions.js"),
      `exports.resetStaffPasswordAction=async data=>{window.calls=(window.calls||0)+1;window.payload=Object.fromEntries(data);await new Promise(r=>window.finish=r);return {password:'Aa1!TestTemporaryPassword123',expiresAt:new Date(Date.now()+86400000).toISOString()};};`,
    );
    fs.writeFileSync(
      path.join(temp, "csrf.js"),
      `const React=require('react');exports.CsrfField=()=>React.createElement('input',{type:'hidden',name:'csrfToken',value:'test-csrf'});`,
    );
    fs.writeFileSync(
      path.join(temp, "entry.js"),
      `const React=require('react'),{createRoot}=require('react-dom/client'),{AccountList}=require('@/components/accounts/account-list');const root=createRoot(document.getElementById('root'));window.renderReset=()=>root.render(React.createElement(AccountList,{key:Math.random(),users:[{id:'staff',name:'Test Staff',email:'staff@test',role:'NURSE',isActive:true,displayName:''}]}));window.renderReset();`,
    );
    fs.writeFileSync(
      path.join(temp, "retention.js"),
      "exports.useRetainedViewState=(key,initial)=>require('react').useState(initial);",
    );
    fs.writeFileSync(
      path.join(temp, "record.js"),
      "exports.RecordAction=()=>null;",
    );
    await new Promise((resolve, reject) => {
      const compiler = webpack.webpack({
        mode: "production",
        context: root,
        entry: path.join(temp, "entry.js"),
        output: { path: temp, filename: "bundle.js" },
        resolve: {
          modules: [path.join(root, "node_modules")],
          extensions: [".tsx", ".ts", ".js"],
          alias: {
            "@/app/actions/workflow$": path.join(temp, "actions.js"),
            "@/components/navigation/view-retention$": path.join(
              temp,
              "retention.js",
            ),
            "@/components/admin/record-action$": path.join(temp, "record.js"),
            "@/app/actions/password-recovery$": path.join(temp, "actions.js"),
            "@/components/security/csrf-field$": path.join(temp, "csrf.js"),
            "@": path.join(root, "src"),
          },
        },
        module: {
          rules: [{ test: /\.tsx?$/, use: path.join(temp, "loader.cjs") }],
        },
        optimization: { minimize: false },
      });
      compiler.run((e, stats) =>
        compiler.close(() =>
          e || stats.hasErrors()
            ? reject(e || Error(stats.toString({ all: false, errors: true })))
            : resolve(),
        ),
      );
    });
    const css = fs
      .readdirSync(".next/static/css")
      .filter((n) => n.endsWith(".css"))
      .map((n) => fs.readFileSync(path.join(".next/static/css", n), "utf8"))
      .join("\n");
    const { chromium } = require("playwright-core");
    browser = await chromium.launch({
      executablePath:
        process.env.CHROME_PATH ||
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
      headless: true,
    });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.setContent(
      `<html><head><style>${css}</style></head><body><div class="mx-auto w-full max-w-xl p-4" id="root"></div></body></html>`,
    );
    await page.addScriptTag({ path: path.join(temp, "bundle.js") });
    for (const width of [320, 375, 768, 1280]) {
      await page.setViewportSize({ width, height: 667 });
      await page.evaluate(() => window.renderReset());
      if (width < 1024)
        await page.getByRole("button", { name: /Test Staff/ }).click();
      else await page.getByLabel("Open Test Staff account").click();
      await page
        .getByLabel("Your administrator password")
        .fill("AdminPassword1!");
      await page.getByRole("checkbox").check();
      await page
        .getByRole("button", { name: "Generate temporary password" })
        .click();
      await page.waitForFunction(() => window.finish);
      assert.equal(
        await page.getByRole("button", { name: "Resetting..." }).isDisabled(),
        true,
      );
      assert.equal(
        await page
          .getByRole("button", { name: "Close account details" })
          .isDisabled(),
        true,
        "Closing must be blocked until the one-time result is available",
      );
      await page
        .locator("div.fixed.inset-0")
        .click({ position: { x: 2, y: 2 } });
      assert.equal(
        await page.getByRole("dialog").count(),
        1,
        "Backdrop must not discard an in-flight reset",
      );
      assert.equal((await page.evaluate(() => window.payload)).userId, "staff");
      await page.evaluate(() => {
        window.finish();
        window.finish = null;
      });
      await page.getByRole("button", { name: "Copy password" }).waitFor();
      assert.ok(
        await page
          .getByText("Aa1!TestTemporaryPassword123", { exact: true })
          .isVisible(),
      );
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await page.getByRole("button", { name: "Dismiss password" }).click();
      assert.equal(
        await page
          .getByText("Aa1!TestTemporaryPassword123", { exact: true })
          .count(),
        0,
      );
      assert.equal(
        await page.getByLabel("Your administrator password").inputValue(),
        "",
      );
      const bounds = await page.getByRole("dialog").boundingBox();
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 668);
      await page.getByRole("button", { name: "Close account details" }).click();
    }
    const React = require("react");
    const { renderToStaticMarkup } = require("react-dom/server");
    let forced = false,
      overdue = false;
    const passwordPage = load("src/app/change-password/page.tsx", {
      "next/navigation": {
        redirect: (url) => {
          throw new Error(url);
        },
      },
      "@/lib/auth": {
        getCurrentUser: async () => ({
          email: "staff@test",
          mustChangePassword: forced,
          passwordChangeRequired: overdue,
        }),
      },
      "@/app/actions/password-recovery": {
        changeOwnPasswordAction: "/self-change",
        changeTemporaryPasswordAction: "/temporary-change",
      },
      "@/app/actions/workflow": { logoutAction: "/logout" },
      "@/components/navigation/app-link": {
        default: ({ children, ...props }) =>
          React.createElement("a", props, children),
        __esModule: true,
      },
      "@/components/ui/form-feedback": { FormFeedback: () => null },
      "@/components/security/csrf-field": { CsrfField: () => null },
      "@/components/ui/button": {
        Button: ({ variant, children, ...props }) =>
          React.createElement("button", props, children),
      },
    }).default;
    for (const mode of [
      [false, false],
      [true, false],
      [false, true],
    ]) {
      [forced, overdue] = mode;
      const html = renderToStaticMarkup(
        await passwordPage({ searchParams: Promise.resolve({}) }),
      );
      await page.setContent(
        `<html><head><style>${css}</style></head><body>${html}</body></html>`,
      );
      for (const width of [320, 375, 768, 1280]) {
        await page.setViewportSize({ width, height: 667 });
        assert.equal(
          await page.getByLabel("Current password", { exact: true }).count(),
          forced ? 0 : 1,
        );
        assert.equal(
          await page.locator("form").first().getAttribute("action"),
          forced ? "/temporary-change" : "/self-change",
        );
        assert.equal(
          await page
            .getByLabel("New password", { exact: true })
            .getAttribute("autocomplete"),
          "new-password",
        );
        assert.equal(
          await page.getByRole("link", { name: "Back to dashboard" }).count(),
          forced || overdue ? 0 : 1,
        );
        assert.equal(await page.getByRole("status").count(), overdue ? 1 : 0);
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        );
      }
    }
    assert.deepEqual(errors, []);
    console.log(
      "PASS: reset confirmation, pending state, one-time display/dismissal, cleared admin input and no overflow at 320/375/768/1280px.",
    );
  } finally {
    await browser?.close();
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temp).startsWith("clinic-password-review-"));
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
