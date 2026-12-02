const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const ts = require("typescript");
let user = { id: "nurse-a", clinicId: "clinic-a", role: "NURSE" },
  csrf = true,
  failLog = false;
let requests = [],
  logs = [];
const inventory = [
  {
    id: "medicine",
    name: "Medicine",
    category: "MEDICINE",
    clinicId: "clinic-a",
    isRequestable: true,
    stock: 100,
    unit: "pcs",
    expirationDate: null,
  },
  {
    id: "supply",
    name: "Supply",
    category: "SUPPLY",
    clinicId: "clinic-a",
    stock: 10,
    unit: "pcs",
  },
  {
    id: "other-clinic",
    name: "Foreign item",
    category: "SUPPLY",
    clinicId: "clinic-b",
  },
  {
    id: "hidden",
    name: "Hidden medicine",
    category: "MEDICINE",
    clinicId: "clinic-a",
    stock: 10,
    isRequestable: false,
  },
  {
    id: "empty",
    name: "Empty medicine",
    category: "MEDICINE",
    clinicId: "clinic-a",
    stock: 0,
    isRequestable: true,
  },
  {
    id: "expired",
    name: "Expired medicine",
    category: "MEDICINE",
    clinicId: "clinic-a",
    stock: 10,
    isRequestable: true,
    expirationDate: new Date("2000-01-01"),
  },
];
const prisma = {
  $transaction: async (fn) => {
    const before = structuredClone({ requests, logs });
    try {
      return await fn(prisma);
    } catch (error) {
      requests = before.requests;
      logs = before.logs;
      throw error;
    }
  },
  inventoryItem: {
    findFirst: async ({ where }) =>
      inventory.find(
        (item) => item.id === where.id && item.clinicId === where.clinicId,
      ),
  },
  medicineRequest: {
    create: async ({ data }) => {
      const item = { id: String(requests.length), ...data };
      requests.push(item);
      return item;
    },
  },
  activityLog: {
    create: async ({ data }) => {
      if (failLog) throw new Error("Audit unavailable");
      logs.push(data);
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
          "@/lib/personal-item-requests",
          "@/lib/date-time",
          "@/lib/action-feedback",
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
function form(lines) {
  const data = new FormData();
  for (const [id, quantity, remarks = ""] of lines) {
    data.append("inventoryItemId", id);
    data.append("quantity", String(quantity));
    data.append("remarks", remarks);
  }
  return data;
}
async function main() {
  const lib = load("src/lib/personal-item-requests.ts");
  const beforeStock = JSON.stringify(inventory);
  await lib.createPersonalItemRequests(
    user,
    form([
      ["medicine", 2, "First"],
      ["supply", 3, "Second"],
    ]),
  );
  assert.deepEqual(
    requests.map((r) => [
      r.inventoryItemId,
      r.quantity,
      r.remarks,
      r.requestedByUserId,
      r.status,
    ]),
    [
      ["medicine", 2, "First", "nurse-a", "REQUESTED"],
      ["supply", 3, "Second", "nurse-a", "REQUESTED"],
    ],
  );
  assert.equal(logs.length, 2);
  const saved = JSON.stringify({ requests, logs });
  for (const id of ["missing", "other-clinic", "hidden", "empty", "expired"]) {
    await assert.rejects(
      lib.createPersonalItemRequests(
        user,
        form([
          ["supply", 1],
          [id, 1],
        ]),
      ),
    );
    assert.equal(
      JSON.stringify({ requests, logs }),
      saved,
      "One invalid item must roll back the complete submission",
    );
  }
  failLog = true;
  await assert.rejects(
    lib.createPersonalItemRequests(user, form([["supply", 1]])),
    /Audit unavailable/,
  );
  assert.equal(JSON.stringify({ requests, logs }), saved);
  failLog = false;
  for (const lines of [
    [],
    [["medicine", 0]],
    [["medicine", 1.5]],
    [["medicine", -1]],
    [["medicine", "NaN"]],
    [["medicine", 2147483648]],
    [["", 1]],
    [
      ["medicine", 1],
      ["medicine", 2],
    ],
    [["medicine", 1, "x".repeat(1001)]],
    Array.from({ length: 31 }, (_, i) => [String(i), 1]),
  ])
    assert.throws(() => lib.personalRequestLines(form(lines)));
  const malformed = form([["medicine", 1]]);
  malformed.append("quantity", "2");
  assert.throws(() => lib.personalRequestLines(malformed));
  const legacy = new FormData();
  legacy.set("inventoryItemId", "supply");
  legacy.set("quantity", "1");
  await lib.createPersonalItemRequests(user, legacy);
  assert.equal(requests.at(-1).remarks, null);
  assert.equal(
    JSON.stringify(inventory),
    beforeStock,
    "Requests must not change stock before release",
  );
  const action = load("src/app/actions/workflow.ts").createItemRequestAction;
  for (const role of [
    "ADMIN",
    "DOCTOR",
    "NURSE",
    "DOCTOR_NURSE",
    "PHARMACIST",
    "SUPPLY_OFFICER",
  ]) {
    user.role = role;
    await assert.rejects(
      action(
        form([
          ["supply", 1],
          ["medicine", 2],
        ]),
      ),
      (e) => e.location === "/item-requests?view=my",
    );
    assert.equal(requests.at(-1).requestedByUserId, user.id);
  }
  const count = requests.length;
  user.role = "RECORDS";
  await assert.rejects(action(form([["supply", 1]])), (e) =>
    e.location.includes("error="),
  );
  csrf = false;
  user.role = "NURSE";
  await assert.rejects(action(form([["supply", 1]])), (e) =>
    e.location.includes("error="),
  );
  csrf = true;
  user = null;
  await assert.rejects(action(form([["supply", 1]])), (e) =>
    e.location.includes("error="),
  );
  assert.equal(requests.length, count);
  console.log(
    "PASS: multi-item payloads, atomic requests/logs, clinic isolation, availability, invalid/duplicate lines, legacy single requests, requester identity, unchanged stock, roles, and CSRF.",
  );
  if (process.argv.includes("--browser")) await browserChecks();
}
async function browserChecks() {
  const { chromium } = require("playwright-core");
  const webpack = require("next/dist/compiled/webpack/webpack");
  webpack.init();
  const root = process.cwd(),
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "clinic-personal-requests-"));
  let browser;
  try {
    fs.writeFileSync(
      path.join(temp, "loader.cjs"),
      `const ts=require(${JSON.stringify(require.resolve("typescript"))});module.exports=s=>ts.transpileModule(s,{compilerOptions:{module:ts.ModuleKind.ESNext,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2020}}).outputText;`,
    );
    fs.writeFileSync(
      path.join(temp, "actions.js"),
      "exports.createItemRequestAction=async data=>{window.calls=(window.calls||0)+1;window.lines={ids:data.getAll('inventoryItemId'),quantities:data.getAll('quantity'),remarks:data.getAll('remarks')};await new Promise(resolve=>window.finish=resolve)};",
    );
    fs.writeFileSync(path.join(temp, "csrf.js"), "exports.CsrfField=()=>null;");
    fs.writeFileSync(
      path.join(temp, "entry.js"),
      `const React=require('react'),{createRoot}=require('react-dom/client');const {ItemRequestModal}=require('@/components/item-requests/item-request-modal');createRoot(document.getElementById('root')).render(React.createElement(ItemRequestModal,{inventoryOptions:Array.from({length:30},(_,i)=>({id:'item-'+i,name:'Inventory item '+i+' with a long descriptive name',category:'SUPPLY',dosage:null,brandName:null,expirationDate:null,stock:100,unit:'pcs'}))}));`,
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
    await page
      .getByRole("button", { name: "New Request", exact: true })
      .click();
    await page.getByRole("button", { name: "Add item", exact: true }).click();
    const selects = page.locator('select[name="inventoryItemId"]');
    await selects.nth(0).selectOption("item-0");
    await selects.nth(1).selectOption("item-1");
    await page.waitForFunction(
      () =>
        document
          .querySelectorAll('select[name="inventoryItemId"]')[1]
          .querySelector('option[value="item-0"]').disabled,
    );
    await page.locator('input[name="quantity"]').nth(0).fill("2");
    await page.locator('input[name="quantity"]').nth(1).fill("5");
    await page.locator('textarea[name="remarks"]').nth(0).fill("First remarks");
    await page
      .locator('textarea[name="remarks"]')
      .nth(1)
      .fill("Second remarks");
    await page.getByRole("button", { name: "Add item", exact: true }).click();
    await page
      .getByRole("button", { name: "Remove item 3", exact: true })
      .click();
    assert.equal(await selects.count(), 2);
    await page.getByRole("searchbox").nth(0).fill("nothing matches");
    assert.equal(await selects.nth(0).inputValue(), "item-0");
    await page.getByRole("searchbox").nth(0).fill("");
    for (const width of [320, 375, 768, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `Request modal overflow at ${width}`,
      );
    }
    await page
      .getByRole("button", { name: "Submit Request", exact: true })
      .click();
    await page.waitForFunction(() => window.calls === 1);
    assert.deepEqual(await page.evaluate(() => window.lines), {
      ids: ["item-0", "item-1"],
      quantities: ["2", "5"],
      remarks: ["First remarks", "Second remarks"],
    });
    assert.equal(
      await page.getByRole("button", { name: "Submitting..." }).isDisabled(),
      true,
    );
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("dialog").count(), 1);
    await page.evaluate(() => window.finish());
    await page
      .getByRole("button", { name: "Submit Request", exact: true })
      .waitFor();
    for (let i = 2; i < 30; i++)
      await page.getByRole("button", { name: "Add item", exact: true }).click();
    assert.equal(await selects.count(), 30);
    assert.equal(
      await page
        .getByRole("button", { name: "Add item", exact: true })
        .isDisabled(),
      true,
    );
    assert.deepEqual(errors, []);
    console.log(
      "PASS: add/remove/search, distinct items, per-item payload, submit guard, 30-item cap, and no horizontal overflow at 320/375/768/1280px.",
    );
  } finally {
    await browser?.close();
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temp).startsWith("clinic-personal-requests-"));
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
