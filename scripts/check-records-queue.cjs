const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

// Exercise the real query/action code with synthetic users and database mocks.
// No live database or session is accessed.
function load(filename, mocks) {
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  new Function("require", "module", "exports", code)((name) => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name.startsWith("@/") || name.startsWith("next/")) return {};
    return require(name);
  }, module, module.exports);
  return module.exports;
}

async function main() {
  let user = { id: "records-user", name: "Records Staff", role: "RECORDS", clinicId: "clinic-a" };
  let patientExists = true;
  let openVisit = null;
  let queuePatients = [];
  const queries = [];
  const creates = [];
  const logs = [];
  const prisma = {
    $transaction: async (task) => task(prisma),
    $queryRaw: async () => [],
    activityLog: { create: async ({ data }) => logs.push(data) },
    patient: {
      count: async () => 0,
      findMany: async (query) => { queries.push(query); return queuePatients; },
      findFirst: async (query) => {
        assert.equal(query.where.clinicId, user.clinicId);
        return patientExists ? { id: "patient-a" } : null;
      },
    },
    visit: {
      findFirst: async () => openVisit,
      create: async (query) => {
        creates.push(query);
        return { id: "visit-a", patient: { clinicId: user.clinicId, lastName: "Sample", firstName: "Patient" } };
      },
    },
  };
  const mocks = {
    "@/lib/prisma": { prisma },
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/date-time": { ...load("src/lib/date-time.ts", {}), getDayRange: () => ({ start: new Date("2026-10-06T00:00:00Z"), end: new Date("2026-10-07T00:00:00Z") }) },
    "@/lib/patient-medical-info": load("src/lib/patient-medical-info.ts", {}),
    "@/lib/visit-customer-type": load("src/lib/visit-customer-type.ts", {}),
    "@/lib/service-state": { closedWithoutService: () => false },
    "@/lib/csrf": { assertValidCsrfToken: async () => {} },
    "@/lib/service-settings": { requireAvailableServices: async () => {} },
    "@/lib/activity-log": { writeActivityLog: async (log) => logs.push(log) },
    "@/lib/action-feedback": { getActionErrorMessage: (error) => error.message, appendActionFeedback: (path, type, message) => `${path}?${type}=${encodeURIComponent(message)}` },
    "next/cache": { revalidatePath() {} },
    "next/navigation": { redirect: (path) => { throw Object.assign(new Error("redirect"), { path }); } },
  };
  const view = load("src/lib/patient-view.ts", mocks);
  function matches(row, where) {
    return Object.entries(where).every(([key, value]) => {
      if (key === "OR") return value.some((part) => matches(row, part));
      if (key === "AND") return value.every((part) => matches(row, part));
      if (value && typeof value === "object" && "contains" in value)
        return String(row[key] ?? "").toLowerCase().includes(value.contains.toLowerCase());
      return row[key] === value;
    });
  }
  const sample = { firstName: "Juan", middleName: "Santos", lastName: "Dela Cruz", patientNumber: "OLD-001", contactNo: "09123456789", agency: "Office A" };
  for (const [search, expected] of [
    ["Juan Dela Cruz", true], ["Dela Cruz, Juan", true], ["  juan   santos dela cruz  ", true],
    ["Dela Cruz", true], ["Juan Reyes", false], ["Maria Dela Cruz", false],
    ["OLD-001", true], ["0912345", true], ["Office A", true],
  ]) {
    queries.length = 0;
    await view.getPatientTableRows(undefined, 1, 25, search);
    assert.equal(queries[0].take, 25, "Ordinary search must paginate in the database");
    assert.equal(matches(sample, queries[0].where), expected, `Patient Records search: ${search}`);
  }
  for (const clinicId of ["clinic-a", "clinic-b"]) {
    user.clinicId = clinicId;
    queries.length = 0;
    await view.getTodaysPatientQueueSections(2, 3, 25, "Sample");
    assert.equal(queries.length, 2);
    for (const query of queries) {
      assert.equal(query.where.clinicId, clinicId, "Both queues must use the signed-in clinic");
      assert.ok(query.where.OR.length, "Search must remain active");
    }
  }
  const queuePatient = (id, hour, status, lastName = id) => ({
    id, patientNumber: id, firstName: "Sample", lastName, gender: "FEMALE",
    birthDate: new Date("1990-01-01"), createdAt: new Date("2026-01-01"),
    visits: [{ id: `visit-${id}`, timeIn: new Date(`2026-10-06T${hour}:00:00Z`), status, requests: [] }],
  });
  queuePatients = [queuePatient("old", "01", "IN_PROGRESS"), queuePatient("middle", "02", "QUEUED"),
    queuePatient("new", "03", "COMPLETED"), queuePatient("tie-a", "04", "QUEUED", "Same"), queuePatient("tie-b", "04", "CANCELLED", "Same")];
  const expected = ["tie-b", "tie-a", "new", "middle", "old"];
  let sorted = await view.getTodaysPatientQueueSections(1, 1, 25);
  assert.deepEqual(sorted.todaysQueue.rows.map(row => row.id), expected);
  assert.deepEqual(sorted.previousQueue.rows.map(row => row.id), ["old", "middle", "tie-a", "new", "tie-b"], "Previous queue priority stays unchanged");
  assert.deepEqual(queries.at(-1).include.visits.orderBy, [{ timeIn: "desc" }, { id: "desc" }]);
  queuePatients.reverse();
  queuePatients.find(patient => patient.id === "new").visits[0].status = "IN_PROGRESS";
  sorted = await view.getTodaysPatientQueueSections(1, 1, 25, "Sample");
  assert.deepEqual(sorted.todaysQueue.rows.map(row => row.id), expected, "Arrival order is stable across query order, search, and status changes");
  queuePatients = Array.from({ length: 21 }, (_, index) => queuePatient(`paged-${String(index).padStart(2, "0")}`, String(index).padStart(2, "0"), "QUEUED"));
  const firstPage = await view.getTodaysPatientQueueSections(1, 1, 10);
  const secondPage = await view.getTodaysPatientQueueSections(1, 2, 10);
  const thirdPage = await view.getTodaysPatientQueueSections(1, 3, 10);
  assert.deepEqual([...firstPage.todaysQueue.rows, ...secondPage.todaysQueue.rows, ...thirdPage.todaysQueue.rows].map(row => row.id), [...queuePatients].reverse().map(patient => patient.id));
  queuePatients = [];
  user = null;
  queries.length = 0;
  const empty = await view.getTodaysPatientQueueSections();
  assert.equal(queries.length, 0, "Unauthenticated requests must not query patients");
  assert.equal(empty.todaysQueue.totalCount, 0);
  assert.equal(empty.previousQueue.totalCount, 0);

  const actions = load("src/app/actions/workflow.ts", mocks);
  const form = new FormData();
  form.set("patientId", "patient-a");
  form.set("requestTypes", "CONSULTATION");
  for (const role of ["RECORDS", "ADMIN", "DOCTOR", "NURSE", "DOCTOR_NURSE"]) {
    user = { id: "user-a", name: "Sample Staff", role, clinicId: "clinic-a" };
    creates.length = 0;
    await assert.rejects(actions.createVisitAction(form), (error) => {
      assert.equal(error.path, "/patients/patient-a");
      return true;
    });
    assert.equal(creates.length, 1);
    assert.equal(creates[0].data.status, "QUEUED");
    assert.equal(creates[0].data.nurseOnDuty, ["RECORDS", "ADMIN", "DOCTOR"].includes(role) ? null : user.name);
  }
  for (const role of ["PHARMACIST", "SUPPLY_OFFICER"]) {
    user.role = role;
    creates.length = 0;
    await assert.rejects(actions.createVisitAction(form), (error) => error.path.includes("permission"));
    assert.equal(creates.length, 0);
  }
  user.role = "RECORDS";
  patientExists = false;
  await assert.rejects(actions.createVisitAction(form), (error) => error.path.includes("not%20found"));
  assert.equal(creates.length, 0, "Patients outside the clinic must not be queued");
  patientExists = true;
  openVisit = { id: "existing-visit" };
  await assert.rejects(actions.createVisitAction(form), (error) => error.path.includes("open%20visit"));
  assert.equal(creates.length, 0, "Existing open visits must still prevent duplicate appointments");
  assert.ok(logs.some((log) => log.action === "Queue visit" && log.status !== "FAILED"));
  console.log("PASS: Patient Records full-name, surname-first, contact and legacy-code search; both queues scoped by clinic; unauthenticated handling; Records NOD unassigned; clinical roles preserved; unauthorized roles, foreign patients, and duplicate appointments blocked.");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
