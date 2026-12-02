const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const cache = new Map();
let user = { id: "admin-a", role: "ADMIN", clinicId: "clinic-a" };
let csrf = true,
  missing = false,
  failLog = false;
let settings = [],
  logs = [];
const revalidated = [];
const prisma = {
  agencyOfficeSetting: {
    findMany: async ({ where }) => {
      if (missing)
        throw Object.assign(new Error("Missing table"), { code: "P2021" });
      return settings.filter((s) => s.clinicId === where.clinicId);
    },
  },
  $transaction: async (fn) => {
    const before = structuredClone({ settings, logs });
    try {
      return await fn({
        $queryRaw: async () => [],
        agencyOfficeSetting: {
          ...prisma.agencyOfficeSetting,
          upsert: async ({ where, create, update }) => {
            let record = settings.find(
              (s) =>
                s.clinicId === where.clinicId_nameKey.clinicId &&
                s.nameKey === where.clinicId_nameKey.nameKey,
            );
            if (record) Object.assign(record, update);
            else {
              record = { id: String(settings.length), ...create };
              settings.push(record);
            }
            return record;
          },
        },
        activityLog: {
          create: async ({ data }) => {
            if (failLog) throw new Error("Log failed");
            logs.push(data);
          },
        },
      });
    } catch (error) {
      settings = before.settings;
      logs = before.logs;
      throw error;
    }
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
  "next/cache": { revalidatePath: (...args) => revalidated.push(args) },
  "next/navigation": {
    redirect: (url) => {
      throw Object.assign(new Error("Redirect"), { url });
    },
  },
};
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  new Function("require", "module", "exports", code)(
    (name) =>
      mocks[name] ??
      (name.startsWith("@/")
        ? load("src/" + name.slice(2) + ".ts")
        : require(name)),
    module,
    module.exports,
  );
  cache.set(file, module.exports);
  return module.exports;
}
async function main() {
  const catalog = load("src/lib/agency-offices.ts");
  const actions = load("src/app/actions/agency-offices.ts");
  const { AGENCIES } = load("src/data/agencies.ts");
  const run = async (action, name) => {
    const form = new FormData();
    form.set("name", name);
    try {
      await action(form);
      assert.fail("Expected redirect");
    } catch (error) {
      assert.ok(error.url, error.stack);
      return new URL(error.url, "https://clinic.test");
    }
  };
  const add = (name) => run(actions.addAgencyOfficeAction, name);
  const remove = (name) => run(actions.deleteAgencyOfficeAction, name);
  assert.deepEqual(
    (await catalog.getAgencyOffices("clinic-a")).names,
    catalog.agencyChoices([]),
  );
  assert.equal(
    (await add("  New   Office  ")).searchParams.has("error"),
    false,
  );
  assert.ok(
    (await catalog.getAgencyOffices("clinic-a")).names.includes("New Office"),
  );
  assert.ok(
    !(await catalog.getAgencyOffices("clinic-b")).names.includes("New Office"),
  );
  assert.match(
    (await add("new office")).searchParams.get("error"),
    /already exists/,
  );
  assert.equal(logs.length, 1);
  assert.equal((await remove("New Office")).searchParams.has("error"), false);
  assert.ok(
    !(await catalog.getAgencyOffices("clinic-a")).names.includes("New Office"),
  );
  await add("New Office");
  assert.equal(settings.filter((s) => s.nameKey === "new office").length, 1);
  await remove(AGENCIES[0]);
  assert.ok(
    !(await catalog.getAgencyOffices("clinic-a")).names.includes(AGENCIES[0]),
  );
  assert.ok(
    (await catalog.getAgencyOffices("clinic-b")).names.includes(AGENCIES[0]),
  );
  await add(AGENCIES[0].toLowerCase());
  assert.equal(
    settings.filter((s) => s.nameKey === catalog.agencyKey(AGENCIES[0])).length,
    1,
  );
  const snapshot = JSON.stringify({ settings, logs });
  for (const role of [
    "DOCTOR",
    "NURSE",
    "DOCTOR_NURSE",
    "RECORDS",
    "PHARMACIST",
    "SUPPLY_OFFICER",
  ]) {
    user.role = role;
    assert.match(
      (await add("Forbidden")).searchParams.get("error"),
      /Only admins/,
    );
    assert.match(
      (await remove("New Office")).searchParams.get("error"),
      /Only admins/,
    );
  }
  user = null;
  assert.match(
    (await add("Forbidden")).searchParams.get("error"),
    /Only admins/,
  );
  user = { id: "admin-a", role: "ADMIN", clinicId: "clinic-a" };
  csrf = false;
  assert.match((await remove("New Office")).searchParams.get("error"), /CSRF/);
  csrf = true;
  assert.ok((await add(" ")).searchParams.has("error"));
  assert.ok((await add("x".repeat(181))).searchParams.has("error"));
  assert.ok((await remove("Missing office")).searchParams.has("error"));
  assert.equal(JSON.stringify({ settings, logs }), snapshot);
  failLog = true;
  assert.match(
    (await add("Must roll back")).searchParams.get("error"),
    /Log failed/,
  );
  assert.equal(JSON.stringify({ settings, logs }), snapshot);
  failLog = false;
  missing = true;
  assert.equal((await catalog.getAgencyOffices("clinic-a")).ready, false);
  assert.equal(
    (await catalog.getAgencyOffices("clinic-a")).names.length,
    AGENCIES.length,
  );
  assert.match(
    (await add("Migration required")).searchParams.get("error"),
    /migration/,
  );
  missing = false;
  assert.ok(
    revalidated.some(
      ([path, type]) => path === "/patients" && type === "layout",
    ),
  );
  console.log(
    "PASS: admin/CSRF guards, clinic isolation, duplicate normalization, add/delete/restore, atomic audit logs, validation, cache refresh, and pre-migration fallback.",
  );
  if (process.argv.includes("--browser")) await browserChecks();
}

async function browserChecks() {
  const path = require("node:path"),
    os = require("node:os");
  const { chromium } = require("playwright-core");
  const webpack = require("next/dist/compiled/webpack/webpack");
  webpack.init();
  const root = process.cwd();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "clinic-offices-"));
  let browser;
  try {
    fs.writeFileSync(
      path.join(temp, "loader.cjs"),
      `const ts=require(${JSON.stringify(require.resolve("typescript"))});module.exports=s=>ts.transpileModule(s,{compilerOptions:{module:ts.ModuleKind.ESNext,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2020}}).outputText;`,
    );
    fs.writeFileSync(
      path.join(temp, "actions.js"),
      "exports.addAgencyOfficeAction=async data=>window.added=data.get('name');exports.deleteAgencyOfficeAction=async data=>window.removed=data.get('name');",
    );
    fs.writeFileSync(path.join(temp, "csrf.js"), "exports.CsrfField=()=>null;");
    fs.writeFileSync(
      path.join(temp, "entry.js"),
      `
      const React=require('react'),{createRoot}=require('react-dom/client');
      const {AgencyOffices}=require('@/components/settings/agency-offices');
      const {PatientForm}=require('@/components/patients/patient-form');
      const {SatisfactionSurveyModal}=require('@/components/patients/satisfaction-survey-modal');
      createRoot(document.getElementById('root')).render(React.createElement('main',{className:'min-w-0 p-3'},
        React.createElement(AgencyOffices,{ready:true,names:['New Office','A very long agency office name for mobile layout testing '.repeat(3)]}),
        React.createElement(PatientForm,{action:async()=>{},submitLabel:'Save patient',agencyOptions:['New Office'],values:{agency:'Previously deleted office'}}),
        React.createElement(SatisfactionSurveyModal,{action:async()=>{},patientId:'p1',visitId:'v1',serviceAvailed:'RBS Checking',agencyName:'Historical agency',agencyOptions:['New Office'],survey:null})
      ));
    `,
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
            "@/app/actions/agency-offices$": path.join(temp, "actions.js"),
            "@/app/actions/workflow$": path.join(temp, "actions.js"),
            "@/components/security/csrf-field$": path.join(temp, "csrf.js"),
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
    await page.setContent(
      "<html><head><style>" +
        css +
        '</style></head><body><div id="root"></div></body></html>',
    );
    await page.addScriptTag({ path: path.join(temp, "bundle.js") });
    await page.getByRole("heading", { name: "Agencies / Offices" }).waitFor();
    for (const width of [320, 375, 768, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `Office layout overflow at ${width}`,
      );
    }
    const agency = page.locator('select[name="agency"]');
    assert.equal(await agency.inputValue(), "Previously deleted office");
    assert.equal(await agency.locator('option[value="New Office"]').count(), 1);
    await page.getByLabel("Search agencies / offices").fill("does not exist");
    assert.equal(
      await page.getByText("No matching offices.", { exact: true }).count(),
      1,
    );
    await page.getByLabel("Search agencies / offices").fill("");
    await page
      .getByLabel("Agency / Office name", { exact: true })
      .fill("Added in browser");
    await page.getByRole("button", { name: "Add office", exact: true }).click();
    await page.waitForFunction(() => window.added === "Added in browser");
    page.once("dialog", (dialog) => dialog.dismiss());
    await page
      .getByRole("button", { name: "Delete New Office", exact: true })
      .click();
    assert.equal(await page.evaluate(() => window.removed), undefined);
    page.once("dialog", (dialog) => dialog.accept());
    await page
      .getByRole("button", { name: "Delete New Office", exact: true })
      .click();
    await page.waitForFunction(() => window.removed === "New Office");
    assert.deepEqual(errors, []);
    console.log(
      "PASS: mobile office list at 320/375/768/1280px, search, add/delete confirmation, new patient choices, and legacy office preservation.",
    );
  } finally {
    await browser?.close();
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temp).startsWith("clinic-offices-"));
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
