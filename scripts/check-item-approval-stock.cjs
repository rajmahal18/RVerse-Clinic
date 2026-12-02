const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  ts = require("typescript");
let item,
  request,
  locked = false,
  user = { id: "pharmacist-a", role: "PHARMACIST", clinicId: "clinic-a" },
  csrf = true;
let successLogs = [];
let failAudit = false;
function reset(stock = 5, reorderLevel = 5, category = "MEDICINE") {
  item = {
    id: "batch-a",
    clinicId: "clinic-a",
    name: "Medicine A",
    stock,
    reorderLevel,
    category,
    unit: "pcs",
    deletedAt: null,
  };
  request = {
    id: "request-a",
    visitId: null,
    inventoryItemId: item.id,
    itemName: item.name,
    quantity: 2,
    status: "REQUESTED",
    inventoryItem: { ...item, stock: 999 },
  };
  locked = false;
  successLogs = [];
  failAudit = false;
}
const prisma = {
  activityLog: { create: async ({ data }) => {
    if (failAudit) throw new Error("Audit unavailable");
    successLogs.push(data);
  } },
  $transaction: async (fn) => {
    const before = structuredClone(request);
    try {
      return await fn(prisma);
    } catch (error) {
      request = before;
      throw error;
    }
  },
  $queryRaw: async () => {
    locked = true;
    return [];
  },
  medicineRequest: {
    findUnique: async () => structuredClone(request),
    update: async ({ data }) => Object.assign(request, data),
  },
  inventoryItem: {
    findFirst: async ({ where }) => {
      if (where.id)
        assert.ok(locked, "Batch must be locked before the stock read");
      return item &&
        (!where.id || where.id === item.id) &&
        (!where.name || where.name === item.name) &&
        where.clinicId === item.clinicId &&
        !item.deletedAt
        ? structuredClone(item)
        : null;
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
  "@/lib/activity-log": {
    writeActivityLog: async (data) => {
      if (data.status !== "FAILED") successLogs.push(data);
    },
  },
  "@/lib/visit-cancellation": {
    getLockedMedicineRequest: async () => structuredClone(request),
  },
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
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  new Function("require", "module", "exports", code)(
    (name) => {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (["@/lib/item-approval", "@/lib/action-feedback"].includes(name))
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
  const { itemApprovalStockError, itemApprovalStockWarning } = load(
    "src/lib/item-approval.ts",
  );
  const action = load("src/app/actions/workflow.ts").resolveItemRequestAction;
  const run = async (decision = "APPROVE") => {
    const form = new FormData();
    form.set("requestId", request.id);
    form.set("decision", decision);
    try {
      await action(form);
      assert.fail("Expected redirect");
    } catch (error) {
      assert.ok(error.location, error.stack);
      return new URL(error.location, "https://clinic.test").searchParams.get(
        "error",
      );
    }
  };
  for (const stock of [1, 4, 5]) {
    reset(stock);
    request.quantity = 1;
    assert.match(itemApprovalStockWarning(item), /Low medicine stock/);
    assert.equal(await run(), null);
    assert.equal(request.status, "APPROVED");
    assert.equal(successLogs.length, 1);
    assert.equal(item.stock, stock);
  }
  reset(0);
  for (const decision of ["APPROVE", "REJECT"]) {
    reset(10); failAudit = true;
    assert.match(await run(decision), /Audit unavailable/);
    assert.equal(request.status, "REQUESTED", "Approval/rejection must roll back if its audit log fails");
    assert.equal(successLogs.length, 0);
  }
  reset(0);
  assert.match(await run(), /Insufficient stock/);
  reset(10);
  request.quantity = 11;
  assert.match(await run(), /Insufficient stock/);
  reset(6);
  assert.equal(itemApprovalStockWarning(item), null);
  assert.equal(await run(), null);
  assert.equal(request.status, "APPROVED");
  assert.equal(item.stock, 6);
  assert.equal(successLogs.length, 1);
  reset(6);
  request.quantity = 6;
  assert.equal(await run(), null);
  reset(5);
  assert.equal(await run("REJECT"), null);
  assert.equal(request.status, "REJECTED");
  reset(1, 5, "SUPPLY");
  request.quantity = 1;
  assert.equal(
    await run(),
    null,
    "Low-stock threshold applies to medicine only",
  );
  reset(1, 5, "SUPPLY");
  assert.match(await run(), /Insufficient stock/);
  reset();
  item.deletedAt = new Date();
  assert.match(await run(), /no longer available/);
  reset();
  item.clinicId = "clinic-b";
  assert.match(await run(), /no longer available/);
  reset();
  item = null;
  assert.match(await run(), /no longer available/);
  reset(10);
  request.inventoryItemId = null;
  request.inventoryItem = null;
  request.visit = { patient: { clinicId: "clinic-a" } };
  assert.equal(await run(), null);
  assert.equal(
    request.inventoryItemId,
    "batch-a",
    "Legacy requests pin the checked batch",
  );
  reset(5);
  request.inventoryItemId = null;
  request.inventoryItem = null;
  request.visit = { patient: { clinicId: "clinic-a" } };
  assert.equal(await run(), null);
  reset(10);
  request.status = "APPROVED";
  assert.match(await run(), /no longer pending/);
  reset(10);
  user.role = "NURSE";
  assert.match(await run(), /permission/);
  user.role = "PHARMACIST";
  csrf = false;
  assert.match(await run(), /CSRF/);
  csrf = true;
  for (const role of ["ADMIN", "PHARMACIST", "SUPPLY_OFFICER"]) {
    reset(10);
    user.role = role;
    assert.equal(await run(), null);
  }
  assert.equal(
    itemApprovalStockError(null, 1),
    "The requested inventory batch is no longer available.",
  );
  assert.match(itemApprovalStockError(item, 0), /positive whole/);

  // Verify both the list and selected-request controls keep Reject enabled.
  const React = require("react"),
    { renderToStaticMarkup } = require("react-dom/server");
  let selected = null;
  mocks["@/components/navigation/view-retention"] = {
    useRetainedViewState: () => [selected, () => {}],
  };
  mocks["@/components/security/csrf-field"] = { CsrfField: () => null };
  mocks["@/components/ui/form-feedback"] = { FormFeedback: () => null };
  mocks["@/components/ui/button"] = {
    Button: ({ children, ...props }) =>
      React.createElement("button", props, children),
  };
  mocks["@/app/actions/workflow"] = {
    resolveItemRequestAction: () => {},
    releaseItemRequestAction: () => {},
  };
  const { ItemRequestList } = load(
    "src/components/item-requests/item-request-list.tsx",
  );
  const row = {
    id: "request-a",
    itemName: "Medicine A",
    quantity: 2,
    status: "REQUESTED",
    approvalBlockedReason:
      "Insufficient stock. Only 1 pcs remain; 2 requested.",
    approvalWarning: "Low medicine stock: 1 pcs remaining; reorder level 5.",
    patientName: "Patient",
    requestedBy: "Nurse",
    frequency: "",
    duration: "",
    dosage: "",
    brandName: "",
    remarks: "",
    createdAt: "Today",
    resolvedAt: "",
  };
  const rendered = [];
  for (const blocked of [true, false])
    for (const selectedId of [null, row.id]) {
      selected = selectedId;
      const html = renderToStaticMarkup(
        React.createElement(ItemRequestList, {
          requests: [
            {
              ...row,
              approvalBlockedReason: blocked
                ? row.approvalBlockedReason
                : undefined,
            },
          ],
          historyView: false,
          canResolveRequests: true,
        }),
      );
      const approves = html.match(/<button[^>]*value="APPROVE"[^>]*>/g) ?? [];
      rendered.push({ html, blocked });
      assert.equal(approves.length, selectedId ? 2 : 1);
      assert.ok(
        approves.every((button) => button.includes('disabled=""') === blocked),
      );
      assert.ok(html.includes("Reject"));
      assert.ok(
        html.includes(
          blocked ? row.approvalBlockedReason : row.approvalWarning,
        ),
      );
    }
  console.log(
    "PASS: low/zero/insufficient stock, reorder boundaries, fresh locked reads, approval without stock deduction, rejection, legacy batches, tenant/status/role/CSRF guards, and list/detail approval controls.",
  );
  if (process.argv.includes("--browser")) {
    const { chromium } = require("playwright-core");
    const browser = await chromium.launch({
      executablePath:
        process.env.CHROME_PATH ||
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
      headless: true,
    });
    try {
      const css = fs
        .readdirSync(".next/static/css")
        .filter((name) => name.endsWith(".css"))
        .map((name) =>
          fs.readFileSync(path.join(".next/static/css", name), "utf8"),
        )
        .join("\n");
      const page = await browser.newPage();
      for (const { html, blocked } of rendered)
        for (const width of [320, 375, 768, 1280]) {
          await page.setViewportSize({ width, height: 850 });
          await page.setContent(
            `<html><head><style>${css}</style></head><body>${html}</body></html>`,
          );
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            `Approval warning overflow at ${width}`,
          );
          for (const button of await page
            .getByRole("button", { name: "Approve", exact: true })
            .all())
            assert.equal(await button.isDisabled(), blocked);
          for (const button of await page
            .getByRole("button", { name: "Reject", exact: true })
            .all())
            assert.ok(await button.isEnabled());
        }
      console.log(
        "PASS: low-stock list/details warnings and approval/rejection controls at 320/375/768/1280px.",
      );
    } finally {
      await browser.close();
    }
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
