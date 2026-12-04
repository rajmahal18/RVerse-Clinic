const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const cache = new Map();
let role = "ADMIN";
let reportData;
let dataCalls = 0;
const mocks = {
  "@/app/actions/survey-corrections": {
    correctSurveyAnswerAction: async () => ({ ok: true }),
  },
  "next/link": ({ children, ...props }) =>
    React.createElement("a", props, children),
  "next/navigation": {
    redirect: (location) => {
      throw Object.assign(new Error("redirect"), { location });
    },
  },
  "@/lib/auth": {
    getCurrentUser: async () => (role ? { role, clinicId: "clinic-a" } : null),
  },
  "@/components/layout/app-shell": {
    AppShell: ({ children }) => React.createElement("main", null, children),
  },
  "@/lib/monthly-report-data": {
    getAccomplishmentReports: async (clinicId, range) => {
      assert.equal(clinicId, "clinic-a");
      dataCalls++;
      return { ...reportData, label: range.label };
    },
    getMonthlyReports: async (clinicId, month, thresholds) => {
      assert.equal(clinicId, "clinic-a");
      assert.equal(month, "2026-10");
      dataCalls++;
      return reportData;
    },
  },
};
function load(filename, overrides = {}) {
  if (!Object.keys(overrides).length && cache.has(filename))
    return cache.get(filename);
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  new Function("require", "module", "exports", code)(
    (name) => {
      if (Object.hasOwn(overrides, name)) return overrides[name];
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name.startsWith("@/")) {
        const base = path.join("src", name.slice(2));
        return load(
          fs.existsSync(base + ".tsx") ? base + ".tsx" : base + ".ts",
        );
      }
      return require(name);
    },
    module,
    module.exports,
  );
  if (!Object.keys(overrides).length) cache.set(filename, module.exports);
  return module.exports;
}
const date = (value) => new Date(value);
function visit(id, patientId, options = {}) {
  const timeIn = date("2026-10-07T01:00:00Z");
  return {
    id,
    patientId,
    status: "COMPLETED",
    deletedAt: null,
    timeIn,
    timeOut: date("2026-10-07T01:30:00Z"),
    bloodPressure: "140/90",
    rbs: "200",
    chiefComplaint: "Cough; Other: Headache; cough",
    requests: [{ type: "CONSULTATION" }, { type: "VACCINATION" }],
    medicines: [],
    vaccinations: [],
    referrals: [],
    followUps: [],
    satisfactionSurvey: null,
    patient: {
      firstName: "Sample",
      lastName: patientId,
      patientNumber: patientId,
      gender: "FEMALE",
      agency: "Profile agency must not be inferred",
    },
    ...options,
  };
}
function survey(id, options = {}) {
  return {
    id,
    surveyDate: date("2026-10-08T00:00:00Z"),
    createdAt: date("2026-10-08T02:00:00Z"),
    customerType: null,
    agencyName: null,
    respondentSex: null,
    respondentAge: null,
    cc1: "1. I know what a CC is and I saw this office's CC.",
    cc2: "1. Easy to see",
    cc3: "1. Helped very much",
    sqd0: "N/A",
    sqd1: "Agree",
    sqd2: null,
    sqd3: null,
    sqd4: null,
    sqd5: null,
    sqd6: null,
    sqd7: null,
    sqd8: null,
    ...options,
  };
}
const section = (report, tab, id) =>
  report[tab].find((section) => section.id === id);
const row = (report, tab, id, first) =>
  section(report, tab, id).rows.find((row) => row.cells[0] === first);
async function main() {
  const lib = load("src/lib/monthly-reports.ts");
  assert.equal(
    lib.reportMonth("2026-10").start.toISOString(),
    "2026-09-30T16:00:00.000Z",
  );
  assert.equal(
    lib.reportMonth("2026-10").end.toISOString(),
    "2026-10-31T16:00:00.000Z",
  );
  assert.equal(
    lib.reportMonth("2024-02").end.toISOString(),
    "2024-02-29T16:00:00.000Z",
  );
  for (const value of ["2026-00", "2026-13", "abc", "2026-1"])
    assert.throws(() => lib.reportMonth(value));
  for (const value of ["-1", "0", "Infinity", "abc", "2001"])
    assert.throws(() => lib.reportThresholds({ rbs: value }));
  const visits = [
    visit("a1", "a", {
      satisfactionSurvey: survey("s1", {
        respondentAge: 19,
        respondentSex: "Female",
        customerType: "Employee",
        agencyName: "DOH",
      }),
    }),
    visit("a2", "a", {
      timeOut: date("2026-10-07T02:00:00Z"),
      vaccinations: [{}],
      chiefComplaint: "COUGH",
      bloodPressure: "120/80",
      rbs: "100",
      satisfactionSurvey: survey("s2", {
        surveyDate: date("2026-10-09T00:00:00Z"),
        respondentAge: 20,
        respondentSex: "Male",
        customerType: "Employee",
        clientType: "Government",
        agencyName: "doh",
      }),
    }),
    visit("b1", "b", {
      timeOut: null,
      bloodPressure: "120/90",
      rbs: "11.1 mmol/L",
      patient: {
        firstName: "Sample",
        lastName: "b",
        patientNumber: "P-TEST-CODE-ONLY",
        gender: "MALE",
        agency: null,
      },
      satisfactionSurvey: survey("s3", {
        respondentAge: 34,
        customerType: "Dependent",
      }),
    }),
    visit("c1", "c", {
      status: "IN_PROGRESS",
      timeOut: null,
      bloodPressure: "140/70",
      rbs: "200 mg/dL",
      medicines: [{ status: "RECEIVED" }],
      satisfactionSurvey: survey("s4", {
        respondentAge: 35,
        respondentSex: "Female",
        agencyName: "DOH",
      }),
    }),
    visit("q1", "q", { status: "QUEUED" }),
    visit("cancelled", "x", {
      status: "CANCELLED",
      satisfactionSurvey: survey("cx"),
    }),
    visit("deleted", "y", {
      deletedAt: new Date(),
      satisfactionSurvey: survey("dy"),
    }),
    visit("before", "z", { timeIn: date("2026-09-30T15:59:59Z") }),
    visit("end", "z", { timeIn: date("2026-10-31T16:00:00Z") }),
  ];
  const priorVisitSurvey = visit("prior", "d", {
    timeIn: date("2026-09-01T00:00:00Z"),
    timeOut: date("2026-09-01T00:45:00Z"),
    satisfactionSurvey: survey("s5", {
      surveyDate: null,
      createdAt: date("2026-10-10T01:00:00Z"),
      respondentAge: 65,
    }),
  });
  const futureSurvey = visit("future-survey", "e", {
    satisfactionSurvey: survey("future", {
      surveyDate: date("2026-11-01T00:00:00Z"),
    }),
  });
  reportData = lib.buildMonthlyReports(
    visits,
    [...visits, priorVisitSurvey, futureSurvey],
    "2026-10",
  );
  assert.deepEqual(reportData.summary, {
    visits: 5,
    completedVisits: 3,
    completedPatients: 2,
    averageMinutes: 45,
    surveys: 5,
    surveyPatients: 4,
    undatedSurveys: 1,
    withoutAvailedService: 0,
  });
  assert.deepEqual(
    row(
      reportData,
      "accomplishment",
      "requested",
      "Medical Consultation",
    ).cells.slice(1),
    [2, 2, 1, 0, 3],
  );
  // Client example: 15 people, with one male patient returning for RBS.
  const rbsVisits = Array.from({ length: 15 }, (_, index) => visit(`rbs-${index}`, `person-${index}`, {
    patient: { firstName: "Patient", lastName: String(index), patientNumber: `RBS-${index}`, gender: index < 5 ? "FEMALE" : "MALE", agency: null },
    requests: [{ type: "RBS_CHECKING" }, { type: "RBS_CHECKING" }],
  }));
  rbsVisits.push({ ...rbsVisits[14], id: "rbs-return", timeIn: date("2026-10-08T01:00:00Z") });
  const rbsReport = lib.buildMonthlyReports(rbsVisits, [], "2026-10");
  const rbsGender = row(rbsReport, "accomplishment", "requested", "RBS Checking");
  assert.deepEqual(rbsGender.cells, ["RBS Checking", 15, 5, 11, 0, 16]);
  assert.deepEqual(row(rbsReport, "accomplishment", "catered", "RBS Checking").cells,
    ["RBS Checking", 15, 16]);
  assert.equal(rbsGender.details.length, 16);
  const repeatDetails = rbsGender.details.filter((detail) => detail.href.includes("/patients/person-14?"));
  assert.equal(repeatDetails.length, 2);
  assert.notEqual(repeatDetails[0].href, repeatDetails[1].href);
  assert.deepEqual(repeatDetails.map((detail) => detail.value), ["Male", "Male"]);
  assert.ok(rbsGender.details.every((detail) => ["Female", "Male", "Other / unspecified"].includes(detail.value)));
  const unknownVisit = visit("rbs-unknown", "unknown", {
    patient: { firstName: "Unknown", lastName: "Gender", patientNumber: "RBS-U", gender: "OTHER", agency: null },
    requests: [{ type: "RBS_CHECKING" }],
  });
  const withExcluded = lib.buildMonthlyReports([
    ...rbsVisits, unknownVisit,
    { ...unknownVisit, id: "rbs-cancelled", status: "CANCELLED" },
    { ...unknownVisit, id: "rbs-deleted", deletedAt: new Date() },
    { ...unknownVisit, id: "rbs-outside", timeIn: date("2026-11-01T00:00:00Z") },
    { ...unknownVisit, id: "rbs-queued", status: "QUEUED" },
    { ...unknownVisit, id: "rbs-ongoing", status: "IN_PROGRESS" },
    { ...rbsVisits[14], id: "rbs-repeat-queued", status: "QUEUED" },
    { ...unknownVisit, id: "rbs-followup", status: "FOR_FOLLOW_UP" },
  ], [], "2026-10");
  assert.deepEqual(row(withExcluded, "accomplishment", "requested", "RBS Checking").cells,
    ["RBS Checking", 16, 5, 11, 1, 17]);
  for (const report of [rbsReport, withExcluded, reportData]) {
    assert.deepEqual(section(report, "satisfaction", "survey-gender"), {
      ...section(report, "accomplishment", "requested"),
      id: "survey-gender",
      csvBreakdown: "people",
    });
  }
  const genderCsv = lib.reportCsv("Accomplishment", rbsReport.label, rbsReport.accomplishment);
  assert.ok(genderCsv.includes("Male (visits)"));
  assert.equal(section(rbsReport, "accomplishment", "requested").columns.at(-1), "Completed visits");
  assert.ok(genderCsv.includes('"Completed visits"'));
  assert.equal(row(withExcluded, "accomplishment", "requested", "RBS Checking").details.length, 17);
  assert.equal(row(withExcluded, "accomplishment", "requested", "RBS Checking").details.at(-1).value, "Other / unspecified");
  const partiallyCancelled = lib.buildMonthlyReports([{
    ...unknownVisit,
    requests: [
      { type: "CONSULTATION" },
      {
        type: "RBS_CHECKING",
        remarks: load("src/lib/service-state.ts").cancellationRemarks({
          reason: "Declined", by: "Nurse", userId: "nurse", at: "2026-10-07T01:10:00Z", previousRemarks: null,
        }),
      },
    ],
  }], [], "2026-10");
  for (const [tab, id] of [["accomplishment", "requested"], ["satisfaction", "survey-gender"]]) {
    assert.deepEqual(section(partiallyCancelled, tab, id).rows.map((item) => item.cells),
      [["Medical Consultation", 1, 0, 0, 1, 1]]);
  }
  for (const tab of ["accomplishment", "satisfaction"]) {
    for (const id of tab === "accomplishment" ? ["requested"] : ["survey-gender", "agencies"]) {
      assert.ok(section(reportData, tab, id).rows.every((item) =>
        item.details.every((detail) => ["Female", "Male", "Other / unspecified"].includes(detail.value))));
    }
  }
  const genderOnlyCsv = lib.reportCsv("Gender distribution", rbsReport.label,
    [section(rbsReport, "accomplishment", "requested")]);
  assert.ok(!genderOnlyCsv.includes("RBS-"));
  assert.ok(genderCsv.includes('"RBS Checking","15","5","11","0","16"'));
  assert.deepEqual(
    row(reportData, "accomplishment", "catered", "Medical Consultation").cells,
    ["Medical Consultation", 2, 3],
  );
  assert.deepEqual(
    row(reportData, "accomplishment", "catered", "Provision of Vaccine").cells,
    ["Provision of Vaccine", 1, 1],
  );
  assert.ok(
    section(reportData, "accomplishment", "turnaround").description.includes(
      "1 visit is excluded because the times are missing or incorrect.",
    ),
  );
  const vitals = section(reportData, "accomplishment", "vitals").rows;
  const { formatDisplayDate, formatTime } = load("src/lib/date-time.ts");
  const turnaround = section(reportData, "accomplishment", "turnaround");
  assert.deepEqual(turnaround.columns, ["Patient", "Date", "Time in (PHT)", "Time out (PHT)", "Turnaround"]);
  assert.deepEqual(turnaround.rows.find((item) => item.id === "a1").cells.slice(1),
    [formatDisplayDate(visits[0].timeIn), formatTime(visits[0].timeIn), formatTime(visits[0].timeOut), "30.0 min"]);
  assert.equal(turnaround.rows.find((item) => item.id === "b1").cells[3], "Missing");
  // Time-in is October 31 in Manila, while time-out is November 1.
  const overnightVisit = visit("overnight", "night-patient", {
    timeIn: date("2026-10-31T15:30:00Z"), timeOut: date("2026-10-31T17:00:00Z"),
  });
  const overnightReport = lib.buildMonthlyReports([overnightVisit], [], "2026-10");
  const overnight = section(overnightReport, "accomplishment", "turnaround");
  assert.deepEqual(overnight.rows[0].cells.slice(1),
    [formatDisplayDate(overnightVisit.timeIn), formatTime(overnightVisit.timeIn), formatTime(overnightVisit.timeOut), "90.0 min"]);
  assert.notEqual(overnight.rows[0].cells[1], formatDisplayDate(overnightVisit.timeOut));
  assert.equal(overnightReport.summary.averageMinutes, 90);
  assert.equal(overnight.rows[0].details.find((detail) => detail.label === "Date").value, formatDisplayDate(overnightVisit.timeIn));
  const turnaroundCsv = lib.reportCsv("Turnaround", overnightReport.label, [overnight]);
  assert.ok(turnaroundCsv.includes('"Date","Time in (PHT)","Time out (PHT)"'));
  assert.ok(!turnaroundCsv.includes(formatDisplayDate(overnightVisit.timeOut)));
  assert.deepEqual(vitals[0].cells.slice(1), [3, 3, 3]);
  assert.deepEqual(vitals[1].cells.slice(1), [2, 2, 2]);
  assert.equal(vitals[2].cells[1], 2);
  assert.deepEqual(
    row(reportData, "accomplishment", "complaints", "Cough").cells.slice(1),
    [3, 4],
  );
  assert.equal(
    section(reportData, "accomplishment", "complaints").rows.length,
    2,
  );
  assert.deepEqual(
    row(
      reportData,
      "satisfaction",
      "survey-gender",
      "Medical Consultation",
    ).cells.slice(1),
    [2, 2, 1, 0, 3],
  );
  const ages = section(reportData, "satisfaction", "survey-age").rows.filter(
    (r) => r.cells[0] === "Medical Consultation",
  );
  assert.deepEqual(
    ages.map((r) => r.cells[2]),
    [0, 2, 1, 0, 1, 0],
  );
  assert.equal(
    ages.reduce((n, r) => n + r.cells[2], 0),
    4,
  );
  const satisfactionCsv = lib.reportCsv("CSM", reportData.label, reportData.satisfaction);
  assert.ok(!satisfactionCsv.includes("P-TEST-CODE-ONLY"));
  assert.ok(!satisfactionCsv.includes("Breakdown / details"));
  assert.ok(!satisfactionCsv.includes("Age 34"));
  assert.ok(satisfactionCsv.includes('"Service requested","Age range","Patient","Age","Gender","Customer type","Client type","Agency / Office"'));
  assert.ok(satisfactionCsv.includes('"Medical Consultation","20–34","a, Sample","20","Male","Employee","Government","doh"'));
  assert.ok(satisfactionCsv.includes('"Medical Consultation","20–34","b, Sample","34","Other / unspecified","Dependent","",""'));
  assert.ok(satisfactionCsv.includes('"Question","Answer","Responses"'));
  assert.ok(satisfactionCsv.includes(',"N/A","5"'));
  assert.deepEqual(
    row(reportData, "satisfaction", "customer-type", "Employee").cells.slice(1),
    [1, 2],
  );
  assert.deepEqual(
    row(reportData, "satisfaction", "agencies", "DOH").cells.slice(1),
    [2, 1, 1, 0, 3],
  );
  assert.equal(
    row(reportData, "satisfaction", "agencies", "Did not specify").cells[1],
    2,
  );
  const responses = section(reportData, "satisfaction", "responses").rows;
  const naRespondents = responses
    .find((r) => r.id === "sqd0")
    .details.find((d) => d.label === "N/A").respondents;
  assert.equal(naRespondents.length, 5);
  assert.ok(
    naRespondents.every(
      (person) =>
        person.label && person.value && person.href.startsWith("/patients/"),
    ),
  );
  assert.deepEqual(
    responses
      .find((r) => r.id === "sqd0")
      .details.find((d) => d.label === "Strongly Agree").respondents,
    [],
  );
  assert.equal(responses.find((r) => r.id === "sqd0").cells[1], 5);
  assert.equal(
    responses
      .find((r) => r.id === "sqd0")
      .details.find((d) => d.label === "N/A").value,
    "5 responses",
  );
  assert.equal(
    responses
      .find((r) => r.id === "sqd0")
      .details.find((d) => d.label === "Strongly Agree").value,
    "0 responses",
  );
  assert.deepEqual(
    responses.find((r) => r.id === "sqd2").cells.slice(1),
    [0, 5],
  );
  const allAges = [19, 20, 34, 35, 49, 50, 64, 65, null].map((age, index) =>
    visit("age" + index, "age" + index, {
      satisfactionSurvey: survey("age-s" + index, { respondentAge: age }),
    }),
  );
  const ageBoundary = lib.buildMonthlyReports([], allAges, "2026-10");
  assert.deepEqual(
    section(ageBoundary, "satisfaction", "survey-age")
      .rows.filter((r) => r.cells[0] === "Medical Consultation")
      .map((r) => r.cells[2]),
    [1, 2, 2, 2, 1, 1],
  );
  const strange = lib.buildMonthlyReports(
    [
      visit("bad", "bad", {
        timeOut: date("2026-10-07T00:00:00Z"),
        bloodPressure: "unknown",
        rbs: "9".repeat(400),
        requests: [],
      }),
    ],
    [],
    "2026-10",
  );
  assert.equal(strange.summary.averageMinutes, null);
  assert.equal(
    section(strange, "accomplishment", "vitals").rows[0].cells[1],
    0,
  );
  assert.equal(
    section(strange, "accomplishment", "vitals").rows[1].cells[1],
    0,
  );
  assert.equal(
    section(strange, "accomplishment", "catered").rows.length,
    0,
    "No automatic consultation fallback",
  );
  assert.equal(
    section(strange, "accomplishment", "requested").rows[0].cells[0],
    "No service specified",
  );
  const strict = lib.buildMonthlyReports(visits, [], "2026-10", {
    systolic: 160,
    diastolic: 100,
    rbs: 250,
  });
  assert.equal(section(strict, "accomplishment", "vitals").rows[0].cells[1], 0);
  assert.equal(section(strict, "accomplishment", "vitals").rows[1].cells[1], 0);
  const empty = lib.buildMonthlyReports([], [], "2026-10");
  assert.equal(empty.summary.averageMinutes, null);
  assert.equal(empty.summary.surveys, 0);
  const csv = lib.reportCsv("Monthly", "October", [
    {
      title: "Test",
      description: 'line "quoted"',
      columns: ["Value"],
      rows: [
        {
          id: "x",
          cells: [' =HYPERLINK("x")'],
          details: [{ label: "@formula", value: "safe, value" }],
        },
      ],
    },
  ]);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.ok(csv.includes("' =HYPERLINK"));
  assert.ok(csv.includes("'@formula"));
  assert.ok(csv.includes('"safe, value"'));
  const queries = [];
  const prisma = {
    visit: {
      findMany: (query) => {
        queries.push(query);
        return Promise.resolve([]);
      },
    },
    $transaction: async (operations, options) => {
      assert.equal(options.isolationLevel, "RepeatableRead");
      return Promise.all(operations);
    },
  };
  const data = load("src/lib/monthly-report-data.ts", {
    "@/lib/prisma": { prisma },
  });
  await data.getMonthlyReports("clinic-a", "2026-10", lib.defaultThresholds);
  assert.equal(queries.length, 2);
  for (const query of queries) {
    assert.equal(query.where.patient.clinicId, "clinic-a");
    assert.equal(query.where.deletedAt, null);
    assert.equal(query.where.status.not, "CANCELLED");
    assert.equal(query.select.progressNotes, undefined);
  }
  assert.equal(
    queries[0].where.timeIn.gte.toISOString(),
    "2026-09-30T16:00:00.000Z",
  );
  assert.equal(
    queries[1].where.satisfactionSurvey.is.OR[0].surveyDate.lt.toISOString(),
    "2026-10-31T16:00:00.000Z",
  );
  const { accomplishmentRange } = load("src/lib/report-period.ts");
  // Exercise the real archive middleware: query mocks alone miss its in-place
  // relation changes, which must never accumulate across report requests.
  const { archiveFilter } = load("src/lib/archive-filter.ts");
  const reportQueries = [];
  const middlewarePrisma = {
    visit: {
      findMany: (args) => archiveFilter(
        { model: "Visit", action: "findMany", args },
        async (params) => {
          reportQueries.push(JSON.stringify(params.args));
          return [];
        },
      ),
    },
    $transaction: (operations) => Promise.all(operations),
  };
  const isolatedData = load("src/lib/monthly-report-data.ts", {
    "@/lib/prisma": { prisma: middlewarePrisma },
  });
  const monthlyRange = accomplishmentRange({ month: "2026-10" });
  for (let attempt = 0; attempt < 10; attempt++) {
    await isolatedData.getMonthlyReports("clinic-a", "2026-10", lib.defaultThresholds);
    await isolatedData.getAccomplishmentReports("clinic-a", monthlyRange, lib.defaultThresholds);
  }
  for (let index = 3; index < reportQueries.length; index++) {
    assert.equal(reportQueries[index], reportQueries[index % 3],
      "Archive predicates must stay identical across repeated report opens");
  }
  console.log("PASS: real archive middleware does not accumulate nested predicates across report opens or tabs.");
  const { safeReportReturnTo, reportPatientHref } = load("src/lib/report-navigation.ts");
  for (const unsafe of ["https://example.com/reports/monthly", "//example.com/reports/monthly", "/reports/monthly/../accounts", "/reports/monthly-other", "/patients"]) assert.equal(safeReportReturnTo(unsafe), undefined);
  const originReport = "/reports/monthly?period=weekly&date=2026-10-08&tab=accomplishment&systolic=150";
  const patientLink = new URL(reportPatientHref("/patients/p1?visitId=v1&tab=history", originReport), "https://clinic.local");
  assert.equal(patientLink.searchParams.get("visitId"), "v1");
  assert.equal(patientLink.searchParams.get("returnTo"), originReport);
  const daily = accomplishmentRange({ period: "daily", date: "2026-10-08" });
  assert.equal(daily.start.toISOString(), "2026-10-07T16:00:00.000Z");
  assert.equal(daily.end.toISOString(), "2026-10-08T16:00:00.000Z");
  const weekly = accomplishmentRange({ period: "weekly", date: "2027-01-03" });
  assert.equal(weekly.key, "2026-12-28");
  assert.equal(weekly.end.toISOString(), "2027-01-03T16:00:00.000Z");
  assert.equal(
    accomplishmentRange({ period: "weekly", date: "2026-12-28" }).key,
    weekly.key,
  );
  const yearly = accomplishmentRange({ period: "yearly", year: "2024" });
  assert.equal((yearly.end - yearly.start) / 86400000, 366);
  for (const invalid of [
    { period: "bad" },
    { period: "daily", date: "2026-02-30" },
    { period: "weekly", date: "invalid" },
    { period: "yearly", year: "2200" },
    { period: "monthly", month: "2026-13" },
  ])
    assert.throws(() => accomplishmentRange(invalid));
  const periodVisits = [
    visit("before", "a", { timeIn: new Date(daily.start.getTime() - 1) }),
    visit("start", "b", { timeIn: daily.start }),
    visit("last", "b", { timeIn: new Date(daily.end.getTime() - 1) }),
    visit("end", "c", { timeIn: daily.end }),
  ];
  const dailyReport = lib.buildMonthlyReports(
    periodVisits,
    [],
    daily.key,
    lib.defaultThresholds,
    daily,
  );
  assert.equal(dailyReport.summary.visits, 2);
  assert.equal(dailyReport.summary.completedPatients, 1);
  assert.equal(dailyReport.label, daily.label);
  const allTime = accomplishmentRange({ period: "all-time" });
  assert.equal(
    lib.buildMonthlyReports(
      periodVisits,
      [],
      allTime.key,
      lib.defaultThresholds,
      allTime,
    ).summary.visits,
    4,
  );
  await data.getAccomplishmentReports("clinic-a", daily, lib.defaultThresholds);
  assert.equal(queries[2].where.patient.clinicId, "clinic-a");
  assert.equal(queries[2].where.timeIn.gte, daily.start);
  await data.getAccomplishmentReports(
    "clinic-a",
    allTime,
    lib.defaultThresholds,
  );
  assert.equal(queries[3].where.timeIn, undefined);
  assert.equal(queries[3].where.status.not, "CANCELLED");
  assert.equal(queries[3].where.deletedAt, null);
  console.log(
    "PASS: daily/weekly/yearly/all-time periods, Manila boundaries, Monday–Sunday across years, leap year, invalid dates, exclusive range ends, distinct patients, and scoped queries.",
  );
  const completedService = visit("summary-a", "patient-a", {
    timeIn: date("2026-10-07T16:00:00Z"),
    patient: { ...visits[0].patient, birthDate: date("2006-10-08T00:00:00Z"), agency: "Office A" },
    nurseOnDuty: "Nurse A",
    customerType: "Visitor",
    satisfactionSurvey: survey("summary-survey", { customerType: "Employee" }),
    requests: [{ type: "CS_211_MEDICAL_CERTIFICATE" }, { type: "REGULAR_MEDICAL_CERTIFICATE" }, { type: "MEDICINES" }],
    medicines: [{ status: "RECEIVED" }, { status: "RECEIVED" }],
  });
  const serviceFixtures = [
    completedService,
    {
      ...completedService, id: "summary-b", nurseOnDuty: null, customerType: null,
      satisfactionSurvey: survey("summary-legacy", { customerType: "Dependent" }),
      requests: [{ type: "BLOOD_WITHDRAWAL_AUTHORIZATION" }, { type: "MEDICINES" }],
      medicines: [{ status: "REQUESTED" }],
    },
    { ...completedService, id: "summary-c", status: "IN_PROGRESS" },
    {
      ...completedService, id: "summary-d", medicines: [],
      requests: [{
        type: "BLOOD_WITHDRAWAL_AUTHORIZATION",
        remarks: load("src/lib/service-state.ts").cancellationRemarks({
          reason: "Cancelled", by: "Staff", userId: "staff", at: "2026-10-07T16:05:00Z", previousRemarks: null,
        }),
      }],
    },
  ];
  const summaryData = load("src/lib/monthly-service-summary-data.ts", {
    "@/lib/prisma": { prisma: { visit: { findMany: async ({ where }) => {
      assert.deepEqual(where, {
        patient: { clinicId: "clinic-a", deletedAt: null }, deletedAt: null, status: "COMPLETED",
        timeIn: { gte: monthlyRange.start, lt: monthlyRange.end },
      });
      return serviceFixtures;
    } } } },
  });
  const serviceSummary = await summaryData.getMonthlyServiceSummary("clinic-a", "2026-10");
  assert.deepEqual(serviceSummary.totals, [0, 1, 1, 0, 0, 0, 1, 0]);
  const serviceRow = (sectionId, label) => serviceSummary.sections
    .find(({ id }) => id === sectionId).rows.find((row) => row.label === label).counts;
  assert.deepEqual(serviceRow("nurse", "Nurse A"), [0, 1, 1, 0, 0, 0, 0, 0]);
  assert.equal(serviceRow("nurse", "Not assigned")[6], 1);
  assert.equal(serviceRow("customer", "Visitor")[1], 1);
  assert.equal(serviceRow("customer", "Dependent")[6], 1);
  assert.deepEqual(serviceRow("gender", "Female"), serviceSummary.totals);
  assert.deepEqual(serviceRow("age", "20–34"), serviceSummary.totals);
  assert.deepEqual(serviceRow("office", "Visitor / Dependent / Did not specify"), serviceSummary.totals);
  for (const { rows } of serviceSummary.sections) {
    assert.deepEqual(serviceSummary.totals.map((_, column) => rows.reduce((sum, row) => sum + row.counts[column], 0)), serviceSummary.totals);
  }
  mocks["@/lib/monthly-service-summary-data"] = summaryData;
  const Page = load("src/app/reports/monthly/page.tsx").default;
  const rendered = {};
  for (const tab of ["summary", "accomplishment", "satisfaction"]) {
    rendered[tab] = renderToStaticMarkup(
      await Page({ searchParams: Promise.resolve({ month: "2026-10", tab }) }),
    );
    assert.ok(rendered[tab].includes("October 2026"));
  }
  const beforeCalls = dataCalls;
  const invalid = renderToStaticMarkup(
    await Page({ searchParams: Promise.resolve({ month: "2026-13" }) }),
  );
  assert.ok(invalid.includes('role="alert"'));
  assert.equal(dataCalls, beforeCalls);
  for (const period of ["daily", "weekly", "yearly", "all-time"]) {
    const html = renderToStaticMarkup(
      await Page({
        searchParams: Promise.resolve({
          month: "2026-10",
          period,
          date: "2026-10-08",
          year: "2026",
        }),
      }),
    );
    const expected = accomplishmentRange({
      period,
      date: "2026-10-08",
      year: "2026",
    });
    assert.ok(html.includes(expected.label));
    assert.ok(
      html.includes(
        period === "all-time"
          ? "All Time Accomplishment Report"
          : `${period[0].toUpperCase() + period.slice(1)} Accomplishment Report`,
      ),
    );
    assert.ok(html.includes(`name="period" value="${period}"`));
  }
  role = "PHARMACIST";
  await assert.rejects(
    Page({ searchParams: Promise.resolve({ month: "2026-10" }) }),
    (e) => e.location === "/reports",
  );
  role = null;
  await assert.rejects(
    Page({ searchParams: Promise.resolve({ month: "2026-10" }) }),
    (e) => e.location === "/login",
  );
  role = "ADMIN";
  await surveyActionChecks();
  if (process.argv.includes("--browser"))
    await browserChecks(rendered, reportData, serviceSummary);
  console.log(
    "PASS: Manila month boundaries, distinct vs repeat patients, service delivery evidence, turnaround exclusions, threshold flags, top complaints, all survey/age/customer/agency breakdowns, tenant-scoped queries, role guards, and safe CSV.",
  );
}

async function surveyActionChecks() {
  let existing = null;
  let csrf = true;
  let writes = 0;
  let clinicId = "clinic-a";
  const prisma = {
    $transaction: async (callback) => callback(prisma),
    $queryRaw: async () => [],
    activityLog: { create: async () => ({}) },
    visit: {
      update: async () => ({}),
      findUniqueOrThrow: async () => ({
        status: "IN_PROGRESS",
        requests: [],
        medicines: [],
        vaccinations: [],
        referrals: [],
        followUps: [],
      }),
      findUnique: async () => ({
        id: "visit-a",
        patientId: "patient-a",
        status: "IN_PROGRESS",
        deletedAt: null,
        patient: { clinicId, firstName: "Sample", lastName: "Patient" },
      }),
    },
    medicineRequest: { count: async () => 0 },
    clientSatisfactionSurvey: {
      findUnique: async () => existing,
      upsert: async ({ create, update }) => {
        writes++;
        existing = {
          id: "survey-a",
          ...(existing ? { ...existing, ...update } : create),
          updatedAt: new Date(),
        };
        return existing;
      },
    },
  };
  const actions = load("src/app/actions/workflow.ts", {
    "@/lib/prisma": { prisma },
    "@/lib/csrf": {
      assertValidCsrfToken: async () => {
        if (!csrf) throw new Error("Invalid CSRF");
      },
    },
    "@/lib/activity-log": { writeActivityLog: async () => {} },
    "next/cache": { revalidatePath() {} },
    "@/lib/daily-summary": {},
  });
  async function submit(extra = {}) {
    const data = new FormData();
    const values = {
      patientId: "patient-a",
      visitId: "visit-a",
      surveyDate: "2026-10-08",
      officeVisited: "Clinic",
      clientType: "Citizen",
      serviceAvailed: "Medical Consultation",
      customerType: "Employee",
      agencyName: "DOH",
      respondentSex: "Female",
      respondentAge: "35",
    };
    for (const key of [
      "cc1",
      "cc2",
      "cc3",
      "sqd0",
      "sqd1",
      "sqd2",
      "sqd3",
      "sqd4",
      "sqd5",
      "sqd6",
      "sqd7",
      "sqd8",
    ])
      values[key] = "Agree";
    Object.assign(values, extra);
    for (const [key, value] of Object.entries(values)) data.set(key, value);
    try {
      await actions.submitSatisfactionSurveyAction(data);
      assert.fail("Expected redirect");
    } catch (error) {
      if (!error.location) throw error;
      return error.location;
    }
  }
  assert.equal(await submit(), "/patients/patient-a");
  assert.equal(existing.clientType, "Citizen");
  assert.equal(existing.customerType, "Employee");
  assert.equal(existing.agencyName, "DOH");
  assert.equal(existing.respondentAge, 35);
  const savedVersion = existing.updatedAt.toISOString();
  const savedWrites = writes;
  assert.ok((await submit({ surveyVersion: "2020-01-01T00:00:00.000Z" })).includes("error="));
  assert.equal(writes, savedWrites, "A stale survey must not overwrite corrected answers");
  assert.equal(await submit({ surveyVersion: savedVersion }), "/patients/patient-a");
  assert.equal(
    await submit({ customerType: "Dependent" }),
    "/patients/patient-a",
  );
  assert.equal(existing.customerType, "Dependent");
  assert.equal(
    await submit({
      customerType: "",
      agencyName: "",
      respondentAge: "",
      respondentSex: "",
    }),
    "/patients/patient-a",
  );
  assert.equal(existing.customerType, null);
  assert.equal(existing.agencyName, null);
  assert.equal(existing.respondentAge, null);
  assert.equal(existing.respondentSex, null);
  const before = writes;
  assert.ok((await submit({ customerType: "Government" })).includes("error="));
  assert.equal(writes, before);
  assert.ok((await submit({ agencyName: "x".repeat(181) })).includes("error="));
  assert.equal(writes, before);
  assert.ok((await submit({ respondentAge: "-1" })).includes("error="));
  assert.equal(writes, before);
  csrf = false;
  assert.ok((await submit()).includes("error="));
  csrf = true;
  assert.equal(writes, before);
  clinicId = "clinic-b";
  assert.ok((await submit()).includes("error="));
  clinicId = "clinic-a";
  assert.equal(writes, before);
  role = "PHARMACIST";
  assert.ok((await submit()).includes("error="));
  role = "ADMIN";
  assert.equal(writes, before);
  console.log(
    "PASS: survey customer/agency fields persist separately, clearing demographics preserves unknowns, validation, CSRF, tenant isolation, and unauthorized writes.",
  );
}

async function browserChecks(rendered, reportData, serviceSummary) {
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({
    executablePath:
      process.env.CHROME_PATH ||
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
  });
  try {
    const css = process.env.CLINIC_LAYOUT_CSS ? fs.readFileSync(process.env.CLINIC_LAYOUT_CSS, "utf8") : fs
      .readdirSync(".next/static/css")
      .filter((name) => name.endsWith(".css"))
      .map((name) =>
        fs.readFileSync(path.join(".next/static/css", name), "utf8"),
      )
      .join("\n");
    const page = await browser.newPage();
    for (const [tab, html] of Object.entries(rendered))
      for (const width of [320, 375, 768, 1280]) {
        await page.setViewportSize({ width, height: 850 });
        await page.setContent(
          `<!doctype html><html><head><style>${css}</style></head><body>${html}</body></html>`,
        );
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          `${tab} overflow at ${width}`,
        );
      }
    await page.emulateMedia({ media: "print" });
    assert.equal(
      await page.getByRole("button", { name: "Print / PDF" }).isVisible(),
      false,
    );
    assert.equal(await page.locator("#responses table").isVisible(), true);
    assert.equal(await page.locator("#survey-age table").isVisible(), true);
    assert.equal(
      await page.locator("#responses .report-mobile-rows").isVisible(),
      false,
    );
    assert.ok(
      await page
        .getByText("Strongly Agree", { exact: true })
        .first()
        .isVisible(),
    );
    const pdf = await page.pdf({ format: "A4", printBackground: true });
    assert.ok(pdf.length > 5000);
    console.log(
      "PASS: all monthly report tabs at 320/375/768/1280px, print tables and response breakdowns, and PDF generation.",
    );
    await interactionChecks(browser, css, reportData, serviceSummary);
  } finally {
    await browser.close();
  }
}

async function interactionChecks(browser, css, reportData, serviceSummary) {
  const os = require("node:os");
  const webpack = require("next/dist/compiled/webpack/webpack");
  webpack.init();
  const workspace = process.cwd();
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "clinic-monthly-interactions-"),
  );
  try {
    const fixture = {
      id: "many",
      title: "Patient detail test",
      description: "Test report pagination and exports.",
      columns: ["Patient", "Visits"],
      rows: Array.from({ length: 25 }, (_, index) => ({
        id: "p" + index,
        cells: ["Patient " + String(index + 1).padStart(2, "0"), 1],
        details: [
          {
            label: "Patient " + (index + 1),
            value: "Recorded visit",
            href: "/patients/p" + index + "?visitId=v" + index,
          },
        ],
      })),
    };
    const loader = path.join(tempRoot, "loader.cjs");
    fs.writeFileSync(
      loader,
      `const ts=require(${JSON.stringify(require.resolve("typescript"))});module.exports=source=>ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2020}}).outputText;`,
    );
    fs.writeFileSync(
      path.join(tempRoot, "link.js"),
      'const React=require("react");module.exports=({children,...props})=>React.createElement("a",props,children);',
    );
    fs.writeFileSync(
      path.join(tempRoot, "entry.js"),
      `
      const React=require('react');const {createRoot}=require('react-dom/client');
      const {ReportTable}=require(${JSON.stringify(path.join(workspace, "src/components/reports/report-table.tsx"))});
      const {ReportExport}=require(${JSON.stringify(path.join(workspace, "src/components/reports/report-export.tsx"))});
      const {AccomplishmentFilters}=require(${JSON.stringify(path.join(workspace, "src/components/reports/accomplishment-filters.tsx"))});
      const {ReportViewRetention}=require(${JSON.stringify(path.join(workspace, "src/components/reports/report-view-retention.tsx"))});
      const {MonthlyServiceSummaryView}=require(${JSON.stringify(path.join(workspace, "src/components/reports/monthly-service-summary.tsx"))});
      const section=${JSON.stringify(fixture)};window.print=()=>{window.printedTitle=document.title};
      const retaining=location.hostname==='clinic.test';const returnTo=location.pathname+location.search;const storageKey='retention-fixture:'+returnTo;
      if(retaining)section.rows[24].details=[{label:'N/A',value:'1 response',respondents:[{label:'Respondent 25',value:'PN25',href:'/patients/p24?visitId=v24'}]}];
      const root=document.getElementById('root');
      createRoot(root).render(root.hasAttribute('data-summary')
        ? React.createElement(MonthlyServiceSummaryView,{summary:${JSON.stringify(serviceSummary)}})
        : React.createElement('div',{className:'monthly-report-screen mx-auto min-w-0 max-w-5xl p-4 pb-28'},retaining?React.createElement(ReportViewRetention,{storageKey}):null,React.createElement(AccomplishmentFilters,{period:'monthly',date:'2026-10-08',month:'2026-10',year:'2026',thresholds:{systolic:140,diastolic:90,rbs:200}}),React.createElement(ReportExport,{title:'Monthly test',month:'October 2026',sections:[section],filename:'monthly-test-2026-10'}),React.createElement(ReportTable,{section,retentionKey:retaining?storageKey+':many':undefined,returnTo:retaining?returnTo:undefined})));
    `,
    );
    fs.writeFileSync(
      path.join(tempRoot, "survey-action.js"),
      "exports.correctSurveyAnswerAction=async()=>({ok:true});",
    );
    await new Promise((resolve, reject) => {
      const compiler = webpack.webpack({
        mode: "production",
        context: workspace,
        entry: path.join(tempRoot, "entry.js"),
        output: { path: tempRoot, filename: "bundle.js" },
        resolve: {
          modules: [path.join(workspace, "node_modules")],
          alias: {
            "@/app/actions/survey-corrections$": path.join(
              tempRoot,
              "survey-action.js",
            ),
            "@": path.join(workspace, "src"),
            "next/link$": path.join(tempRoot, "link.js"),
          },
          extensions: [".tsx", ".ts", ".js"],
        },
        module: { rules: [{ test: /\.tsx?$/, use: loader }] },
        optimization: { minimize: false },
      });
      compiler.run((error, stats) =>
        compiler.close(() =>
          error || stats.hasErrors()
            ? reject(
                error ||
                  new Error(stats.toString({ all: false, errors: true })),
              )
            : resolve(),
        ),
      );
    });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width: 320, height: 850 });
    await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><div id="root" data-summary></div></body></html>`);
    await page.addScriptTag({ path: path.join(tempRoot, "bundle.js") });
    await page.getByRole("button", { name: "Customer type" }).click();
    await page.getByLabel("Service", { exact: true }).selectOption({ label: "Authorization to withdraw blood" });
    const mobileTable = page.getByRole("table", { name: "Customer type by service" });
    assert.deepEqual(await mobileTable.getByRole("row", { name: "Dependent 1", exact: true }).getByRole("cell").allTextContents(), ["1"]);
    assert.equal(await mobileTable.getByRole("row", { name: "Visitor 0", exact: true }).count(), 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    for (const width of [320, 375, 768, 1280]) {
      await page.emulateMedia({ media: "screen" });
      await page.setViewportSize({ width, height: 850 });
      await page.setContent(
        `<!doctype html><html><head><title>Original report title</title><style>${css}</style></head><body><div id="root"></div></body></html>`,
      );
      await page.addScriptTag({ path: path.join(tempRoot, "bundle.js") });
      await page
        .getByRole("combobox", { name: "Period", exact: true })
        .waitFor();
      for (const period of [
        "daily",
        "weekly",
        "yearly",
        "all-time",
        "monthly",
      ]) {
        await page
          .getByRole("combobox", { name: "Period", exact: true })
          .selectOption(period);
        const values = await page
          .locator('form[action="/reports/monthly"]')
          .evaluate((form) => Object.fromEntries(new FormData(form)));
        assert.equal(values.period, period);
        assert.equal(values.systolic, "140");
        if (period === "daily" || period === "weekly")
          assert.equal(values.date, "2026-10-08");
        if (period === "yearly") assert.equal(values.year, "2026");
        if (period === "monthly") assert.equal(values.month, "2026-10");
        if (period === "all-time") assert.equal(values.date, undefined);
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        );
      }
      await page.getByLabel("Search Patient detail test").waitFor();
      assert.equal(
        await page.getByRole("button", { name: /^Patient 25/ }).count(),
        0,
      );
      await page.getByRole("button", { name: /^Patient 01/ }).click();
      await page.getByRole("dialog").waitFor();
      assert.equal(
        await page.evaluate(() => document.body.style.overflow),
        "hidden",
      );
      assert.equal(
        await page.getByRole("dialog").getByRole("link").getAttribute("href"),
        "/patients/p0?visitId=v0",
      );
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      assert.equal(await page.evaluate(() => document.body.style.overflow), "");
      await page.getByLabel("Search Patient detail test").fill("Patient 25");
      assert.equal(
        await page.getByRole("button", { name: /^Patient 25/ }).count(),
        1,
      );
      assert.equal(
        await page.getByRole("button", { name: /^Patient 01/ }).count(),
        0,
      );
      const downloadPromise = page.waitForEvent("download");
      await page.getByRole("button", { name: "CSV", exact: true }).click();
      const download = await downloadPromise;
      assert.equal(download.suggestedFilename(), "monthly-test-2026-10.csv");
      const csv = fs.readFileSync(await download.path(), "utf8");
      assert.ok(csv.includes("Patient 01"));
      assert.ok(
        csv.includes("Patient 25"),
        "CSV must include all rows, independent of screen search or pagination",
      );
      await page.emulateMedia({ media: "print" });
      assert.equal(await page.locator("#many .monthly-report-row").count(), 25);
      assert.equal(
        await page.locator("#many .monthly-report-row").first().isVisible(),
        true,
      );
      assert.equal(
        await page.locator("#many .monthly-report-row").last().isVisible(),
        true,
      );
      assert.equal(
        await page
          .getByRole("button", { name: "CSV", exact: true })
          .isVisible(),
        false,
      );
      await page.emulateMedia({ media: "screen" });
      await page.getByLabel("Search Patient detail test").fill("");
      await page.getByRole("button", { name: /Show more/ }).click();
      assert.equal(
        await page.getByRole("button", { name: /^Patient 25/ }).count(),
        1,
      );
      await page.getByRole("button", { name: "Print / PDF" }).click();
      assert.equal(
        await page.evaluate(() => window.printedTitle),
        "monthly-test-2026-10",
      );
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    }
    const bundle = fs.readFileSync(path.join(tempRoot, "bundle.js"), "utf8");
    await page.route("http://clinic.test/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/bundle.js")
        return route.fulfill({
          contentType: "application/javascript",
          body: bundle,
        });
      if (url.pathname.startsWith("/patients/"))
        return route.fulfill({
          contentType: "text/html",
          body: `<a href="${url.searchParams.get("returnTo") || "/patients"}">Back to report</a>`,
        });
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><head><style>${css}</style></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>`,
      });
    });
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      const reportUrl = `http://clinic.test/reports/monthly?period=weekly&date=2026-10-08&tab=accomplishment&systolic=150&test=${width}`;
      await page.goto(reportUrl);
      await page.getByRole("button", { name: /Show more/ }).click();
      await page.getByLabel("Search Patient detail test").fill("Patient");
      // Changing search resets pagination, then expanding it must also survive navigation.
      await page.getByRole("button", { name: /Show more/ }).click();
      await page.getByRole("button", { name: /^Patient 25/ }).click();
      await page.getByRole("dialog").locator("summary").click();
      await page
        .getByRole("link", { name: "Respondent 25", exact: true })
        .click();
      await page.waitForURL("**/patients/p24?**");
      assert.equal(
        new URL(page.url()).searchParams.get("returnTo"),
        new URL(reportUrl).pathname + new URL(reportUrl).search,
      );
      await page.goBack();
      await page.getByRole("dialog").waitFor();
      assert.equal(
        await page.getByLabel("Search Patient detail test").inputValue(),
        "Patient",
      );
      assert.equal(
        await page.getByRole("button", { name: /^Patient 25/ }).count(),
        1,
      );
      assert.equal(
        await page.getByRole("dialog").locator("details").getAttribute("open"),
        "",
      );
      await page
        .getByRole("link", { name: "Respondent 25", exact: true })
        .click();
      await page
        .getByRole("link", { name: "Back to report", exact: true })
        .click();
      await page.getByRole("dialog").waitFor();
      assert.equal(page.url(), reportUrl);
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      const scrollY = await page.evaluate(() => {
        window.scrollTo(0, 450);
        return window.scrollY;
      });
      assert.ok(scrollY > 0);
      await page.waitForFunction(
        ({ key, expected }) => Number(sessionStorage.getItem(key)) === expected,
        {
          key: `retention-fixture:${new URL(reportUrl).pathname + new URL(reportUrl).search}:scroll`,
          expected: scrollY,
        },
      );
      await page.goto("http://clinic.test/patients/p0");
      await page.goBack();
      await page.waitForFunction(
        (expected) => Math.abs(window.scrollY - expected) < 3,
        scrollY,
      );
      assert.equal(
        await page.getByLabel("Search Patient detail test").inputValue(),
        "Patient",
      );
      await page.goto(reportUrl.replace("period=weekly", "period=daily"));
      await page.getByLabel("Search Patient detail test").waitFor();
      assert.equal(
        await page.getByLabel("Search Patient detail test").inputValue(),
        "",
      );
      assert.equal(
        await page.getByRole("button", { name: /^Patient 25/ }).count(),
        0,
      );
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    }
    console.log(
      "PASS: browser Back and in-app report return retain search, Show more, selected row, expanded answers, URL filters, and scroll; separate report periods start with independent state.",
    );
    assert.deepEqual(errors, []);
    await page.close();
    console.log(
      "PASS: hydrated report search/pagination, patient modal/links, Escape/scroll recovery, complete CSV/print despite filtered screen, and no overflow at 320/375/768/1280px.",
    );
  } finally {
    const resolved = path.resolve(tempRoot);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(
      path.basename(resolved).startsWith("clinic-monthly-interactions-"),
    );
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
