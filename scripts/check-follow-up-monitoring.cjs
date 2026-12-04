const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const ts = require("typescript");
const now = new Date("2026-12-02T03:00:00Z");
let user,
  state,
  csrf = true,
  failLog = false,
  serial = Promise.resolve(),
  revision = 0;
const queries = [];
function reset() {
  user = {
    id: "nurse-a",
    name: "Nurse A",
    role: "NURSE",
    clinicId: "clinic-a",
  };
  csrf = true;
  failLog = false;
  revision = 0;
  const patient = {
    id: "patient-a",
    firstName: "Patient",
    lastName: "Sample",
    middleName: "",
    clinicId: "clinic-a",
    agency: "Office A",
    contactNo: "09123456789",
    patientNumber: "P-1",
    deletedAt: null,
  };
  state = {
    patients: [patient],
    users: [
      { ...user, displayName: "NURSE A, RN", isActive: true, deletedAt: null },
      {
        id: "nurse-b",
        name: "Nurse B",
        role: "NURSE",
        clinicId: "clinic-a",
        isActive: true,
        deletedAt: null,
      },
      {
        id: "foreign-nurse",
        name: "Foreign",
        role: "NURSE",
        clinicId: "clinic-b",
        isActive: true,
        deletedAt: null,
      },
      {
        id: "doctor-a",
        name: "Doctor",
        role: "DOCTOR",
        clinicId: "clinic-a",
        isActive: true,
        deletedAt: null,
      },
    ],
    visits: [
      {
        id: "source",
        patientId: patient.id,
        timeIn: new Date("2026-10-01T01:00:00Z"),
        status: "FOR_FOLLOW_UP",
        nurseOnDuty: "Nurse A",
        deletedAt: null,
      },
    ],
    followUps: [
      {
        id: "follow-a",
        visitId: "source",
        scheduledFor: new Date("2026-12-02T01:00:00Z"),
        status: "SCHEDULED",
        remarks: "Review blood pressure",
        monitoringRemarks: "Contacted patient",
        assignedNurseId: "nurse-a",
        returnVisitId: null,
        createdAt: new Date("2026-10-01T01:00:00Z"),
        updatedAt: now,
        deletedAt: null,
      },
    ],
    logs: [],
  };
  queries.length = 0;
}
function matches(record, where) {
  if (where === null || typeof where !== "object" || where instanceof Date)
    return record === where;
  if (Object.hasOwn(where, "gte") && !(record >= where.gte)) return false;
  if (Object.hasOwn(where, "lt") && !(record < where.lt)) return false;
  if (Object.hasOwn(where, "in") && !where.in.includes(record)) return false;
  if (Object.hasOwn(where, "notIn") && where.notIn.includes(record))
    return false;
  if (Object.hasOwn(where, "not") && matches(record, where.not)) return false;
  if (
    Object.hasOwn(where, "contains") &&
    !String(record ?? "")
      .toLowerCase()
      .includes(where.contains.toLowerCase())
  )
    return false;
  return Object.entries(where).every(([key, value]) => {
    if (["gte", "lt", "in", "notIn", "not", "contains", "mode"].includes(key))
      return true;
    if (key === "AND")
      return (Array.isArray(value) ? value : [value]).every((part) =>
        matches(record, part),
      );
    if (key === "OR") return value.some((part) => matches(record, part));
    return matches(record?.[key], value);
  });
}
function hydrate(item) {
  const visit = state.visits.find((v) => v.id === item.visitId);
  return {
    ...item,
    visit: {
      ...visit,
      patient: state.patients.find((p) => p.id === visit?.patientId),
    },
    assignedNurse:
      state.users.find((n) => n.id === item.assignedNurseId) ?? null,
    returnVisit: state.visits.find((v) => v.id === item.returnVisitId) ?? null,
  };
}
const prisma = {
  $queryRaw: async () => [],
  $transaction(task) {
    const job = serial.then(async () => {
      const before = structuredClone(state);
      try {
        return await task(prisma);
      } catch (error) {
        state = before;
        throw error;
      }
    });
    serial = job.catch(() => {});
    return job;
  },
  patient: {
    findFirst: async ({ where }) =>
      state.patients.find((p) => matches(p, where)) ?? null,
  },
  user: {
    findFirst: async ({ where }) =>
      state.users.find((n) => matches(n, where)) ?? null,
    findMany: async ({ where }) => state.users.filter((n) => matches(n, where)),
  },
  visit: {
    findFirst: async ({ where }) =>
      state.visits.find((v) => matches(v, where)) ?? null,
    create: async ({ data }) => {
      const visit = {
        id: `return-${state.visits.length}`,
        deletedAt: null,
        ...data,
      };
      state.visits.push(visit);
      return {
        ...visit,
        patient: state.patients.find((p) => p.id === data.patientId),
      };
    },
  },
  followUp: {
    findFirst: async ({ where }) =>
      structuredClone(
        state.followUps.map(hydrate).find((f) => matches(f, where)) ?? null,
      ),
    count: async ({ where }) =>
      state.followUps.map(hydrate).filter((f) => matches(f, where)).length,
    findMany: async (args) => {
      queries.push(args);
      let records = state.followUps
        .map(hydrate)
        .filter((f) => matches(f, args.where));
      records.sort(
        (a, b) => a.scheduledFor - b.scheduledFor || a.id.localeCompare(b.id),
      );
      return structuredClone(
        records.slice(
          args.skip ?? 0,
          args.take ? (args.skip ?? 0) + args.take : undefined,
        ),
      );
    },
    update: async ({ where, data }) => {
      const record = state.followUps.find((f) => f.id === where.id);
      Object.assign(record, data, {
        updatedAt: new Date(now.getTime() + ++revision * 1000),
      });
      return structuredClone(record);
    },
  },
  activityLog: {
    create: async ({ data }) => {
      if (failLog) throw new Error("Audit unavailable");
      state.logs.push(data);
      return data;
    },
  },
};
const mocks = {
  "@/lib/prisma": { prisma },
  "@/lib/auth": { getCurrentUser: async () => user },
  "@/lib/csrf": {
    assertValidCsrfToken: async () => {
      if (!csrf) throw new Error("CSRF rejected");
    },
  },
  "@/lib/activity-log": { writeActivityLog: async () => {} },
  "@/lib/service-settings": { requireAvailableServices: async () => {} },
  "next/cache": { revalidatePath: () => {} },
  "next/navigation": {
    redirect: (location) => {
      throw Object.assign(new Error("Redirect"), { location });
    },
  },
};
const cache = new Map();
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  }).outputText;
  new Function("require", "module", "exports", code)(
    (name) => {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (
        [
          "@/lib/follow-up-monitoring",
          "@/lib/date-time",
          "@/lib/action-feedback",
          "@/lib/visit-customer-type",
        ].includes(name)
      )
        return load("src/" + name.slice(2) + ".ts");
      if (name.startsWith("@/") || name.startsWith("next/")) return {};
      return require(name);
    },
    module,
    module.exports,
  );
  cache.set(file, module.exports);
  return module.exports;
}
async function main() {
  reset();
  const lib = load("src/lib/follow-up-monitoring.ts");
  const rbac = load("src/lib/rbac.ts");
  assert.ok(rbac.canAccessPath("RECORDS", "/follow-ups"));
  assert.ok(!rbac.canAccessPath("PHARMACIST", "/follow-ups"));
  const update = load("src/app/actions/follow-ups.ts").updateFollowUpAction;
  const queue = load("src/app/actions/workflow.ts").createVisitAction;
  const run = async (action, values = {}) => {
    const data = new FormData();
    for (const [key, value] of Object.entries({
      followUpId: "follow-a",
      version: state.followUps[0].updatedAt.toISOString(),
      patientId: "patient-a",
      returnTo: "/follow-ups?tab=today&followUpId=follow-a",
      ...values,
    }))
      data.set(key, String(value));
    try {
      await action(data);
      assert.fail("Expected redirect");
    } catch (error) {
      assert.ok(error.location, error.stack);
      return new URL(error.location, "https://clinic.test");
    }
  };
  const error = (result) => result.searchParams.get("error");
  assert.equal(
    lib.followUpDate("2026-12-02T09:00").toISOString(),
    "2026-12-02T01:00:00.000Z",
  );
  for (const invalid of ["bad", "2026-02-30T09:00", "2026-12-02T25:00"])
    assert.throws(() => lib.followUpDate(invalid));
  const today = lib.followUpWhere("clinic-a", "today", "Sample Office", now);
  assert.equal(
    today.scheduledFor.gte.toISOString(),
    "2026-12-01T16:00:00.000Z",
  );
  assert.equal(today.scheduledFor.lt.toISOString(), "2026-12-02T16:00:00.000Z");
  assert.equal(today.visit.patient.clinicId, "clinic-a");
  assert.equal(today.visit.patient.AND.length, 2);
  state.followUps.push(
    ...[
      { id: "start", scheduledFor: today.scheduledFor.gte },
      { id: "upcoming", scheduledFor: today.scheduledFor.lt },
      { id: "overdue", scheduledFor: new Date(today.scheduledFor.gte - 1) },
      { id: "completed", status: "COMPLETED" },
      { id: "cancelled", status: "CANCELLED" },
      { id: "deleted", deletedAt: now },
    ].map((patch) => ({ ...state.followUps[0], ...patch })),
  );
  assert.equal(
    (await lib.getFollowUpMonitoring("clinic-a", "today", "", 1, now)).total,
    2,
  );
  assert.equal(
    (
      await lib.getFollowUpMonitoring(
        "clinic-a",
        "today",
        "Sample, Patient",
        1,
        now,
      )
    ).total,
    2,
  );
  for (const tab of ["upcoming", "overdue", "completed", "cancelled"])
    assert.equal(
      (await lib.getFollowUpMonitoring("clinic-a", tab, "", 1, now)).total,
      1,
    );
  assert.equal(
    (await lib.getFollowUpMonitoring("clinic-b", "today", "", 1, now)).total,
    0,
  );
  assert.equal(
    (await lib.getFollowUpMonitoringDetail("clinic-a", "follow-a")).nurse,
    "NURSE A, RN",
  );
  assert.equal(
    await lib.getFollowUpMonitoringDetail("clinic-b", "follow-a"),
    null,
  );
  const firstNotice = await lib.getDueFollowUpNotices(user, now);
  assert.equal(firstNotice.length, 2);
  assert.ok(
    firstNotice.every(
      (notice) =>
        notice.id.endsWith(":2026-12-02") &&
        notice.href.includes("followUpId="),
    ),
  );
  assert.deepEqual(
    await lib.getDueFollowUpNotices(user, new Date(now.getTime() + 10000)),
    firstNotice,
  );
  assert.ok(
    !queries.at(-1).where.createdAt,
    "Old-created schedules still generate due-day reminders",
  );
  assert.equal(
    (await lib.getDueFollowUpNotices({ ...user, id: "nurse-b" }, now)).length,
    0,
  );
  state.followUps[0].assignedNurseId = null;
  assert.equal(
    (await lib.getDueFollowUpNotices({ ...user, id: "nurse-b" }, now)).length,
    1,
  );
  state.followUps[0].assignedNurseId = "nurse-a";
  state.users[0].isActive = false;
  assert.equal(
    (await lib.getDueFollowUpNotices({ ...user, id: "nurse-b" }, now)).length,
    2,
  );
  state.users[0].isActive = true;
  state.users[0].role = "DOCTOR";
  assert.equal(
    (await lib.getDueFollowUpNotices({ ...user, id: "nurse-b" }, now)).length,
    2,
    "Role-changed assignees must not make nursing reminders disappear",
  );
  assert.ok(
    (await lib.getFollowUpMonitoringDetail("clinic-a", "follow-a"))
      .nurseInactive,
  );
  for (const role of ["DOCTOR", "RECORDS", "PHARMACIST", "SUPPLY_OFFICER"])
    assert.deepEqual(
      await lib.getDueFollowUpNotices({ ...user, role }, now),
      [],
    );
  assert.deepEqual(
    await lib.getDueFollowUpNotices({ ...user, clinicId: "clinic-b" }, now),
    [],
  );
  reset();
  assert.equal(
    error(
      await run(update, {
        operation: "save",
        instructions: "Review labs",
        monitoringRemarks: "Called",
        assignedNurseId: "nurse-b",
      }),
    ),
    null,
  );
  assert.equal(state.followUps[0].remarks, "Review labs");
  assert.equal(state.followUps[0].monitoringRemarks, "Called");
  assert.equal(state.followUps[0].assignedNurseId, "nurse-b");
  assert.equal(
    state.logs[0].metadata.before.instructions,
    "Review blood pressure",
  );
  assert.match(
    error(
      await run(update, {
        operation: "save",
        assignedNurseId: "foreign-nurse",
      }),
    ),
    /active nurse/,
  );
  assert.match(
    error(
      await run(update, { operation: "save", assignedNurseId: "doctor-a" }),
    ),
    /active nurse/,
  );
  assert.match(
    error(await run(update, { operation: "save", version: "stale" })),
    /changed/,
  );
  assert.match(
    error(
      await run(update, {
        operation: "reschedule",
        scheduledFor: "2026-12-03T10:00",
        reason: "",
      }),
    ),
    /Reason/,
  );
  assert.equal(
    error(
      await run(update, {
        operation: "reschedule",
        scheduledFor: "2026-12-03T10:00",
        reason: "Patient unavailable",
      }),
    ),
    null,
  );
  assert.equal(
    state.followUps[0].scheduledFor.toISOString(),
    "2026-12-03T02:00:00.000Z",
  );
  assert.equal((await lib.getDueFollowUpNotices(user, now)).length, 0);
  assert.match(
    error(await run(update, { operation: "cancel", reason: "" })),
    /Reason/,
  );
  assert.equal(
    error(
      await run(update, { operation: "cancel", reason: "No longer required" }),
    ),
    null,
  );
  assert.equal(state.followUps[0].status, "CANCELLED");
  assert.match(error(await run(update, { operation: "complete" })), /already/);
  reset();
  failLog = true;
  const before = JSON.stringify(state);
  assert.match(
    error(await run(update, { operation: "complete" })),
    /Audit unavailable/,
  );
  assert.equal(JSON.stringify(state), before);
  failLog = false;
  assert.equal(error(await run(update, { operation: "complete" })), null);
  assert.equal(state.followUps[0].status, "COMPLETED");
  reset();
  assert.equal(
    error(
      await run(update, {
        operation: "complete",
        instructions: "Review updated labs",
        monitoringRemarks: "Follow-up addressed by phone",
        assignedNurseId: "nurse-b",
      }),
    ),
    null,
  );
  assert.equal(
    state.followUps[0].monitoringRemarks,
    "Follow-up addressed by phone",
    "Completion must retain the latest monitoring details submitted with the action",
  );
  assert.equal(state.followUps[0].remarks, "Review updated labs");
  assert.equal(state.followUps[0].assignedNurseId, "nurse-b");
  reset();
  for (const role of ["RECORDS", "PHARMACIST", "SUPPLY_OFFICER"]) {
    user.role = role;
    assert.match(
      error(await run(update, { operation: "complete" })),
      /clinical staff/,
    );
  }
  user.role = "NURSE";
  csrf = false;
  assert.match(error(await run(update, { operation: "complete" })), /CSRF/);
  csrf = true;
  user.clinicId = "clinic-b";
  assert.match(
    error(await run(update, { operation: "complete" })),
    /not found/,
  );
  reset();
  state.visits[0].status = "CANCELLED";
  assert.match(
    error(await run(update, { operation: "complete" })),
    /not found/,
  );
  reset();
  const staleVersion = state.followUps[0].updatedAt.toISOString();
  const returns = await Promise.all([
    run(queue, { requestTypes: "CONSULTATION", version: staleVersion, visitCustomerType: "Visitor" }),
    run(queue, { requestTypes: "CONSULTATION", version: staleVersion, visitCustomerType: "Visitor" }),
  ]);
  assert.ok(returns.every((result) => !error(result)));
  assert.equal(
    state.visits.length,
    2,
    "Repeated queue submissions create only one return visit",
  );
  assert.equal(state.visits[1].customerType, "Visitor");
  assert.equal(
    state.followUps[0].status,
    "SCHEDULED",
    "Arrival does not complete the follow-up",
  );
  assert.equal(state.followUps[0].returnVisitId, state.visits[1].id);
  assert.equal(state.visits[1].nurseOnDuty, "Nurse A");
  assert.equal(state.logs.length, 1);
  assert.equal(state.logs[0].metadata.followUpId, "follow-a");
  const arrivedSchedule = state.followUps[0].scheduledFor.toISOString();
  assert.match(
    error(
      await run(update, {
        operation: "reschedule",
        scheduledFor: "2026-12-10T09:00",
        reason: "Another appointment",
      }),
    ),
    /already has a return visit/,
  );
  assert.equal(state.followUps[0].scheduledFor.toISOString(), arrivedSchedule);
  state.visits[1].status = "COMPLETED";
  assert.match(
    error(
      await run(update, {
        operation: "reschedule",
        scheduledFor: "2026-12-10T09:00",
        reason: "Another appointment",
      }),
    ),
    /already has a return visit/,
  );
  assert.ok(
    returns.every(
      (result) => result.searchParams.get("visitId") === state.visits[1].id,
    ),
  );
  reset();
  state.users[0].role = "DOCTOR";
  assert.equal(error(await run(queue, { requestTypes: "CONSULTATION" })), null);
  assert.equal(
    state.visits[1].nurseOnDuty,
    null,
    "A role-changed assignee cannot become the return visit's nurse",
  );
  reset();
  assert.equal(
    error(
      await run(queue, {
        requestTypes: "CONSULTATION",
        instructions: "Updated before arrival",
        monitoringRemarks: "Arrived with lab results",
        assignedNurseId: "nurse-b",
      }),
    ),
    null,
  );
  assert.equal(state.visits[1].nurseOnDuty, "Nurse B");
  assert.equal(state.followUps[0].assignedNurseId, "nurse-b");
  assert.equal(
    state.followUps[0].monitoringRemarks,
    "Arrived with lab results",
  );
  assert.equal(state.followUps[0].remarks, "Updated before arrival");
  const existingReturnId = state.followUps[0].returnVisitId;
  assert.equal(error(await run(queue, { requestTypes: "CONSULTATION", version: now.toISOString(), instructions: "Updated before arrival", monitoringRemarks: "Arrived with lab results", assignedNurseId: "nurse-b" })), null);
  assert.equal(state.followUps[0].returnVisitId, existingReturnId);
  assert.equal(state.visits.length, 2);
  assert.match(error(await run(queue, { requestTypes: "CONSULTATION", version: now.toISOString(), monitoringRemarks: "New unsaved notes after another staff queued the visit" })), /changed/);
  assert.equal(state.followUps[0].monitoringRemarks, "Arrived with lab results");
  reset();
  user.role = "RECORDS";
  assert.match(
    error(
      await run(queue, {
        requestTypes: "CONSULTATION",
        monitoringRemarks: "Forged clinical edit",
      }),
    ),
    /Only clinical staff/,
  );
  assert.equal(state.visits.length, 1);
  assert.equal(state.followUps[0].monitoringRemarks, "Contacted patient");
  assert.equal(error(await run(queue, { requestTypes: "CONSULTATION" })), null);
  assert.equal(state.visits[1].nurseOnDuty, "Nurse A");
  reset();
  failLog = true;
  assert.match(
    error(
      await run(queue, {
        requestTypes: "CONSULTATION",
        monitoringRemarks: "Must roll back",
        assignedNurseId: "nurse-b",
      }),
    ),
    /Audit unavailable/,
  );
  assert.equal(state.visits.length, 1);
  assert.equal(state.followUps[0].returnVisitId, null);
  assert.equal(state.followUps[0].monitoringRemarks, "Contacted patient");
  assert.equal(state.followUps[0].assignedNurseId, "nurse-a");
  reset();
  state.visits.push({
    id: "cancelled-return",
    patientId: "patient-a",
    status: "CANCELLED",
    deletedAt: null,
  });
  state.followUps[0].returnVisitId = "cancelled-return";
  assert.equal(
    error(
      await run(update, {
        operation: "reschedule",
        scheduledFor: "2026-12-10T09:00",
        reason: "Patient did not arrive",
      }),
    ),
    null,
  );
  assert.equal(error(await run(queue, { requestTypes: "CONSULTATION" })), null);
  assert.notEqual(state.followUps[0].returnVisitId, "cancelled-return");
  assert.equal(state.visits.length, 3);
  reset();
  state.visits.push({
    id: "open",
    patientId: "patient-a",
    status: "QUEUED",
    deletedAt: null,
  });
  assert.match(
    error(await run(queue, { requestTypes: "CONSULTATION" })),
    /open visit/,
  );
  reset();
  assert.match(
    error(await run(queue, { requestTypes: "CONSULTATION", version: "stale" })),
    /changed/,
  );
  assert.match(
    error(
      await run(queue, { requestTypes: "CONSULTATION", patientId: "foreign" }),
    ),
    /not found/,
  );
  const safeReturn = await run(update, {
    operation: "complete",
    returnTo: "https://evil.test/",
  });
  assert.equal(safeReturn.pathname, "/follow-ups");
  reset();
  const apiPrisma = {
    ...prisma,
    inventoryItem: {
      fields: { reorderLevel: "reorderLevel" },
      findMany: async () => [],
    },
    visit: { ...prisma.visit, findMany: async () => [] },
    referral: { findMany: async () => [] },
    medicineRequest: { findMany: async () => [] },
    activityLog: { ...prisma.activityLog, findMany: async () => [] },
  };
  mocks["@/lib/prisma"] = { prisma: apiPrisma };
  mocks["@/lib/follow-up-monitoring"] = {
    getDueFollowUpNotices: (account) => lib.getDueFollowUpNotices(account, now),
  };
  mocks["next/server"] = {
    NextResponse: { json: (body, options) => ({ body, options }) },
  };
  const api = load("src/app/api/notifications/route.ts");
  const noticeResponse = await api.GET();
  assert.ok(
    noticeResponse.body.notifications.some(
      (notice) => notice.id === "follow-up-due:follow-a:2026-12-02",
    ),
  );
  assert.equal(noticeResponse.options.headers["Cache-Control"], "no-store");
  state.visits[0].status = "CANCELLED";
  state.followUps[0].createdAt = new Date();
  const cancelledNoticeResponse = await api.GET();
  assert.ok(
    !cancelledNoticeResponse.body.notifications.some(
      (notice) =>
        notice.id === "schedule:follow-a" ||
        notice.id.startsWith("follow-up-due:follow-a:"),
    ),
    "Cancelling a source visit must suppress both scheduled and due follow-up notices",
  );
  user = null;
  assert.equal((await api.GET()).options.status, 401);
  delete mocks["@/lib/follow-up-monitoring"];
  mocks["@/lib/prisma"] = { prisma };
  await migrationChecks();
  console.log(
    "PASS: Manila day boundaries/tabs, search/clinic scope, old due schedules, stable nurse reminders, assignment/roles/CSRF, stale edits, reschedule/cancel/complete, atomic logs, and idempotent linked return queuing without automatic completion.",
  );
  if (process.argv.includes("--browser")) await browserChecks(lib);
}

async function migrationChecks() {
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE "Clinic" (id TEXT PRIMARY KEY);
      CREATE TABLE "User" (id TEXT PRIMARY KEY, "clinicId" TEXT, name TEXT, role TEXT);
      CREATE TABLE "Patient" (id TEXT PRIMARY KEY, "clinicId" TEXT);
      CREATE TABLE "Visit" (id TEXT PRIMARY KEY, "patientId" TEXT, "nurseOnDuty" TEXT);
      CREATE TABLE "FollowUp" (id TEXT PRIMARY KEY, "visitId" TEXT, remarks TEXT, status TEXT, "scheduledFor" TIMESTAMP);
      INSERT INTO "Clinic" VALUES ('clinic-a'), ('clinic-b');
      INSERT INTO "Patient" VALUES ('patient-a','clinic-a');
      INSERT INTO "User" VALUES ('nurse-a','clinic-a','Nurse A','NURSE'), ('foreign','clinic-b','Nurse A','NURSE'),
        ('duplicate-1','clinic-a','Same Name','NURSE'),('duplicate-2','clinic-a','Same Name','NURSE');
      INSERT INTO "Visit" VALUES ('original','patient-a','Nurse A'),('unmatched','patient-a','Old Nurse'),('ambiguous','patient-a','Same Name'),('returned','patient-a',NULL);
      INSERT INTO "FollowUp" VALUES ('existing','original','Keep historical instructions','SCHEDULED','2026-12-02'),
        ('unknown','unmatched','Existing completed record','COMPLETED','2026-11-01'),('ambiguous','ambiguous','Do not guess nurse','SCHEDULED','2026-12-02');
    `);
    await db.exec(
      fs.readFileSync(
        "prisma/migrations/20261202010000_follow_up_monitoring/migration.sql",
        "utf8",
      ),
    );
    const rows = (
      await db.query(
        'SELECT id, remarks, status, "assignedNurseId", "monitoringRemarks", "returnVisitId" FROM "FollowUp" ORDER BY id',
      )
    ).rows;
    assert.equal(
      rows.find((row) => row.id === "existing").assignedNurseId,
      "nurse-a",
    );
    assert.equal(
      rows.find((row) => row.id === "existing").remarks,
      "Keep historical instructions",
    );
    assert.equal(rows.find((row) => row.id === "unknown").status, "COMPLETED");
    assert.equal(
      rows.find((row) => row.id === "unknown").assignedNurseId,
      null,
    );
    assert.equal(
      rows.find((row) => row.id === "ambiguous").assignedNurseId,
      null,
    );
    assert.ok(
      rows.every(
        (row) => row.monitoringRemarks === null && row.returnVisitId === null,
      ),
    );
    await db.exec(
      `UPDATE "FollowUp" SET "returnVisitId"='returned' WHERE id='existing';`,
    );
    await assert.rejects(
      db.exec(
        `UPDATE "FollowUp" SET "returnVisitId"='returned' WHERE id='unknown';`,
      ),
    );
    await db.exec(
      `DELETE FROM "User" WHERE id='nurse-a'; DELETE FROM "Visit" WHERE id='returned';`,
    );
    const cleared = (
      await db.query(
        `SELECT "assignedNurseId", "returnVisitId", remarks FROM "FollowUp" WHERE id='existing'`,
      )
    ).rows[0];
    assert.equal(cleared.assignedNurseId, null);
    assert.equal(cleared.returnVisitId, null);
    assert.equal(cleared.remarks, "Keep historical instructions");
    console.log(
      "PASS: additive SQL migration preserves historical text/status, scopes legacy NOD matching, avoids ambiguous assignments, and enforces safe return-visit/nurse relations.",
    );
  } finally {
    await db.close();
  }
}

async function browserChecks(lib) {
  reset();
  const records = await lib.getFollowUpMonitoring(
    "clinic-a",
    "today",
    "",
    1,
    now,
  );
  const sample = {
    ...records.rows[0],
    instructions:
      "Review blood pressure and bring laboratory results. " +
      "LongInstruction".repeat(16),
    remarks: "Contacted patient; confirmed schedule.",
    office: "Office of the Chief Minister - Administrative Management Service",
  };
  const { chromium } = require("playwright-core");
  const webpack = require("next/dist/compiled/webpack/webpack");
  webpack.init();
  const root = process.cwd(),
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "clinic-follow-up-monitor-"));
  let browser;
  try {
    fs.writeFileSync(
      path.join(temp, "loader.cjs"),
      `const ts=require(${JSON.stringify(require.resolve("typescript"))});module.exports=s=>ts.transpileModule(s,{compilerOptions:{module:ts.ModuleKind.ESNext,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2020}}).outputText;`,
    );
    fs.writeFileSync(
      path.join(temp, "actions.js"),
      "const submit=async data=>{window.calls=(window.calls||0)+1;window.payload=Object.fromEntries(data);window.services=data.getAll('requestTypes');await new Promise(resolve=>window.finish=resolve);};exports.updateFollowUpAction=submit;exports.createVisitAction=submit;",
    );
    fs.writeFileSync(
      path.join(temp, "link.js"),
      "const React=require('react');module.exports=({children,...props})=>React.createElement('a',props,children);",
    );
    fs.writeFileSync(path.join(temp, "csrf.js"), "exports.CsrfField=()=>null;");
    fs.writeFileSync(
      path.join(temp, "entry.js"),
      `const React=require('react'),{createRoot}=require('react-dom/client');const {FollowUpMonitor}=require('@/components/patients/follow-up-monitor');const props={rows:[${JSON.stringify(sample)}],nurses:[{id:'nurse-a',name:'Nurse A',label:'NURSE A, RN'},{id:'nurse-b',name:'Nurse B',label:'NURSE B, RN'}],services:[{value:'CONSULTATION',label:'Medical Consultation'},{value:'RBS_CHECKING',label:'RBS Checking'}],canManage:true,canQueue:true,offset:0,returnTo:'/follow-ups?tab=today'};const root=createRoot(document.getElementById('root'));window.renderMonitor=patch=>root.render(React.createElement(FollowUpMonitor,{...props,...patch}));window.renderMonitor({});`,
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
            "@/app/actions/follow-ups$": path.join(temp, "actions.js"),
            "@/components/security/csrf-field$": path.join(temp, "csrf.js"),
            "@/components/navigation/app-link$": path.join(temp, "link.js"),
            "@": path.join(root, "src"),
          },
        },
        module: {
          rules: [{ test: /\.tsx?$/, use: path.join(temp, "loader.cjs") }],
        },
        optimization: { minimize: false },
      });
      compiler.run((error, stats) =>
        compiler.close(() =>
          error || stats.hasErrors()
            ? reject(
                error || Error(stats.toString({ all: false, errors: true })),
              )
            : resolve(),
        ),
      );
    });
    const css = fs
      .readdirSync(".next/static/css")
      .filter((n) => n.endsWith(".css"))
      .map((n) => fs.readFileSync(path.join(".next/static/css", n), "utf8"))
      .join("\n");
    browser = await chromium.launch({
      executablePath:
        process.env.CHROME_PATH ||
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
      headless: true,
    });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.setViewportSize({ width: 375, height: 850 });
    await page.setContent(
      "<html><head><style>" +
        css +
        '</style></head><body><div id="root"></div></body></html>',
    );
    await page.addScriptTag({ path: path.join(temp, "bundle.js") });
    for (const width of [320, 375, 768, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      await page.getByRole("button", { name: /Sample, Patient/ }).click();
      const dialog = page.getByRole("dialog", { name: "Follow-up details" });
      await dialog.waitFor();
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `Follow-up overflow at ${width}`,
      );
      assert.equal(
        await dialog.locator("select[name=assignedNurseId]").inputValue(),
        "nurse-a",
      );
      assert.equal(
        await dialog
          .getByRole("link", { name: "Open original visit" })
          .getAttribute("href"),
        "/patients/patient-a?visitId=source&tab=history",
      );
      await dialog.getByText("Reschedule", { exact: true }).click();
      assert.equal(
        await dialog.getByLabel("New return date and time").inputValue(),
        "2026-12-02T09:00",
      );
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
    }
    await page.getByRole("button", { name: /Sample, Patient/ }).click();
    const dialog = page.getByRole("dialog");
    await dialog
      .getByLabel("Follow-up instructions", { exact: true })
      .fill("Review lab results");
    await dialog.getByLabel("Remarks", { exact: true }).fill("Patient called");
    await dialog
      .getByRole("button", { name: "Save details", exact: true })
      .click();
    await page.waitForFunction(() => window.calls === 1);
    let payload = await page.evaluate(() => window.payload);
    assert.equal(payload.operation, "save");
    assert.equal(payload.instructions, "Review lab results");
    assert.equal(payload.monitoringRemarks, "Patient called");
    assert.equal(payload.assignedNurseId, "nurse-a");
    assert.equal(payload.version, sample.version);
    assert.ok(payload.returnTo.includes("followUpId=follow-a"));
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("dialog").count(), 1);
    await page.evaluate(() => window.finish());
    await page.waitForFunction(
      () => !document.querySelector("form[data-request-pending]"),
    );
    await dialog.getByText("Cancel follow-up", { exact: true }).click();
    await dialog
      .getByLabel("Remarks", { exact: true })
      .fill("Latest note before cancellation");
    await dialog
      .getByRole("button", { name: "Confirm cancellation", exact: true })
      .click();
    assert.equal(
      await page.evaluate(() => window.calls),
      1,
      "Cancellation needs a reason",
    );
    await dialog
      .getByLabel("Reason for cancellation")
      .fill("Patient unavailable");
    await dialog
      .getByRole("button", { name: "Confirm cancellation", exact: true })
      .click();
    await page.waitForFunction(() => window.calls === 2);
    assert.equal(
      (await page.evaluate(() => window.payload)).operation,
      "cancel",
    );
    assert.equal(
      (await page.evaluate(() => window.payload)).monitoringRemarks,
      "Latest note before cancellation",
    );
    await page.evaluate(() => window.finish());
    await page.waitForFunction(
      () => !document.querySelector("form[data-request-pending]"),
    );
    await dialog.getByLabel("RBS Checking", { exact: true }).check();
    await dialog
      .getByLabel("Follow-up instructions", { exact: true })
      .fill("Bring updated results");
    await dialog
      .getByLabel("Remarks", { exact: true })
      .fill("Current arrival note");
    await dialog
      .getByLabel("Assigned nurse", { exact: true })
      .selectOption("nurse-b");
    await dialog
      .getByRole("button", { name: "Queue Patient", exact: true })
      .click();
    await page.waitForFunction(() => window.calls === 3);
    assert.deepEqual(await page.evaluate(() => window.services), [
      "CONSULTATION",
      "RBS_CHECKING",
    ]);
    assert.equal(
      (await page.evaluate(() => window.payload)).patientId,
      "patient-a",
    );
    assert.equal(
      (await page.evaluate(() => window.payload)).followUpId,
      "follow-a",
    );
    payload = await page.evaluate(() => window.payload);
    assert.equal(payload.instructions, "Bring updated results");
    assert.equal(payload.monitoringRemarks, "Current arrival note");
    assert.equal(payload.assignedNurseId, "nurse-b");
    await page.evaluate(() => window.finish());
    await page.waitForFunction(
      () => !document.querySelector("form[data-request-pending]"),
    );
    await dialog
      .getByLabel("Remarks", { exact: true })
      .fill("Addressed by phone");
    await dialog
      .getByRole("button", { name: "Mark Completed", exact: true })
      .click();
    await page.waitForFunction(() => window.calls === 4);
    assert.equal(
      (await page.evaluate(() => window.payload)).monitoringRemarks,
      "Addressed by phone",
    );
    assert.equal(
      (await page.evaluate(() => window.payload)).operation,
      "complete",
    );
    await page.evaluate(() => window.finish());
    await page.waitForFunction(
      () => !document.querySelector("form[data-request-pending]"),
    );
    await page.keyboard.press("Escape");
    await page.emulateMedia({ media: "print" });
    assert.equal(await page.getByRole("table").isVisible(), true);
    assert.equal(
      await page
        .getByRole("button", { name: "Print current page" })
        .isVisible(),
      false,
    );
    await page.emulateMedia({ media: "screen" });
    // A notification can open a record that is not on the visible paginated page.
    await page.evaluate(
      (record) =>
        window.renderMonitor({
          rows: [],
          initialRecord: record,
          key: "deep-link",
        }),
      sample,
    );
    await page.getByRole("dialog").waitFor();
    assert.equal(
      await page
        .getByRole("dialog")
        .getByText(sample.patientName, { exact: true })
        .count(),
      1,
    );
    await page.keyboard.press("Escape");
    await page.evaluate(
      (record) =>
        window.renderMonitor({
          rows: [],
          initialRecord: record,
          canManage: false,
          canQueue: false,
          key: "read-only",
        }),
      sample,
    );
    await page.getByRole("dialog").waitFor();
    assert.equal(
      await page
        .getByRole("button", { name: "Save details", exact: true })
        .count(),
      0,
    );
    assert.equal(
      await page
        .getByRole("button", { name: "Mark Completed", exact: true })
        .count(),
      0,
    );
    await page.keyboard.press("Escape");
    await page.evaluate(
      (record) =>
        window.renderMonitor({
          rows: [],
          initialRecord: {
            ...record,
            returnVisitId: "returned",
            returnVisitStatus: "COMPLETED",
          },
          key: "arrived",
        }),
      sample,
    );
    await page.getByRole("dialog").waitFor();
    assert.equal(
      await page
        .getByRole("dialog")
        .getByText("Reschedule", { exact: true })
        .count(),
      0,
    );
    assert.equal(
      await page
        .getByRole("button", { name: "Queue Patient", exact: true })
        .count(),
      0,
    );
    assert.equal(
      await page
        .getByRole("link", { name: "Open return visit", exact: true })
        .count(),
      1,
    );
    await page.keyboard.press("Escape");
    await page.evaluate(
      (record) =>
        window.renderMonitor({
          rows: [],
          initialRecord: record,
          canManage: false,
          canQueue: true,
          key: "records-queue",
        }),
      sample,
    );
    await page.getByRole("dialog").waitFor();
    await page
      .getByRole("button", { name: "Queue Patient", exact: true })
      .click();
    await page.waitForFunction(() => window.calls === 5);
    payload = await page.evaluate(() => window.payload);
    assert.ok(
      !("instructions" in payload) &&
        !("monitoringRemarks" in payload) &&
        !("assignedNurseId" in payload),
    );
    await page.evaluate(() => window.finish());
    assert.deepEqual(errors, []);
    console.log(
      "PASS: monitoring/detail layouts at 320/375/768/1280px, nurse assignment, save payload, pending close guard, cancellation reason, queue services, print, off-page deep links, and read-only controls.",
    );
  } finally {
    await browser?.close();
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temp).startsWith("clinic-follow-up-monitor-"));
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
