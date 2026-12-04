const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { chromium } = require("playwright-core");

const cache = new Map();
const mocks = {
  "next/link": ({ children, ...props }) => React.createElement("a", props, children),
  "next/image": ({ src, priority, ...props }) => React.createElement("img", {
    ...props, src: `data:image/png;base64,${fs.readFileSync(path.join("public", src)).toString("base64")}`,
  }),
  "next/navigation": { useSearchParams: () => new URLSearchParams(), usePathname: () => "/patients", useRouter: () => ({ replace() {} }) },
  "@/app/actions/workflow": { loginAction: "/login", logoutAction: "/logout" },
  "@/components/security/csrf-field": { CsrfField: () => null },
};
function load(filename) {
  if (cache.has(filename)) return cache.get(filename);
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  new Function("require", "module", "exports", code)((name) => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name.startsWith("@/")) {
      const base = path.join("src", name.slice(2));
      return load(fs.existsSync(`${base}.tsx`) ? `${base}.tsx` : `${base}.ts`);
    }
    if (name.startsWith(".")) {
      const base = path.join(path.dirname(filename), name);
      return load(fs.existsSync(`${base}.tsx`) ? `${base}.tsx` : `${base}.ts`);
    }
    return require(name);
  }, module, module.exports);
  cache.set(filename, module.exports);
  return module.exports;
}

async function main() {
  const chrome = process.env.CHROME_PATH || [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/usr/bin/google-chrome", "/usr/bin/chromium",
  ].find((filename) => fs.existsSync(filename));
  if (!chrome) throw new Error("Set CHROME_PATH to an installed Chromium browser.");
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const css = process.env.CLINIC_LAYOUT_CSS ? fs.readFileSync(process.env.CLINIC_LAYOUT_CSS, "utf8") : fs.readdirSync(".next/static/css").filter((name) => name.endsWith(".css"))
      .map((name) => fs.readFileSync(path.join(".next/static/css", name), "utf8")).join("\n");
    const page = await browser.newPage();
    const render = async (element, width, height = 900) => {
      await page.setViewportSize({ width, height });
      await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>${renderToStaticMarkup(element)}</body></html>`);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.evaluate(() => Promise.all(Array.from(document.images).map((image) => image.decode().catch(() => {}))));
    };
    const assertNoOverflow = async (label) => {
      const dimensions = await page.evaluate(() => ({ width: window.innerWidth, document: document.documentElement.scrollWidth }));
      assert.ok(dimensions.document <= dimensions.width, `${label}: ${JSON.stringify(dimensions)}`);
    };
    const Login = load("src/app/login/page.tsx").default;
    const Shell = load("src/components/layout/app-shell-client.tsx").AppShellClient;
    const { PatientForm } = load("src/components/patients/patient-form.tsx");
    const { parsePreviousMedicalDetails } = load("src/lib/patient-medical-info.ts");
    for (const width of [320, 375, 1280]) {
      await render(React.createElement("main", { className: "p-3 md:p-8" },
        React.createElement(PatientForm, { action: async () => {}, submitLabel: "Create Patient" })), width);
      await assertNoOverflow(`Registration ${width}`);
      const consultation = page.getByRole("group", { name: /Previous consultation/ });
      await consultation.getByLabel("Previous physician").fill("Dr. Sample");
      await consultation.getByLabel("Date of previous visit").fill("2025-10-13");
      await page.getByLabel("Exercise").selectOption("No");
      const entries = await page.locator("form").evaluate((form) => Array.from(new FormData(form)));
      const registration = new FormData();
      for (const [name, value] of entries) registration.append(name, value);
      assert.deepEqual(parsePreviousMedicalDetails(registration),
        { previousPhysician: "Dr. Sample", previousVisitDate: "2025-10-13", exercise: "No" });
    }
    const assertSingleLineRegion = async () => {
      const regions = await page.locator("[data-clinic-region]").evaluateAll((elements) => elements
        .filter((element) => { const rect = element.getBoundingClientRect(); return rect.width && rect.x >= 0; })
        .map((element) => ({ height: element.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(element).lineHeight), right: element.getBoundingClientRect().left + element.scrollWidth })));
      for (const region of regions) {
        assert.ok(region.height <= region.lineHeight + 1, "Region name must stay on one line");
        assert.ok(region.right <= page.viewportSize().width, "Region name must fit the viewport");
      }
    };
    for (const width of [320, 375, 768, 1024, 1280]) {
      await render(React.createElement(Login), width);
      await assertNoOverflow(`Login ${width}`);
      await assertSingleLineRegion();
      assert.equal(await page.getByRole("button", { name: "Sign In", exact: true }).count(), 1);
      assert.equal(await page.getByText("Create account", { exact: true }).count(), 0);
      await render(React.createElement(Shell, {
        role: "ADMIN", userInitials: "SA", medicineExpiry: { expired: 0, expiringSoon: 0 },
      }, React.createElement("div", { style: { minHeight: "2400px" } }, "Patient Profile")), width);
      await assertNoOverflow(`Shell ${width}`);
      assert.equal(await page.getByRole("link", { name: "Change password", exact: true }).getAttribute("href"), "/change-password");
      await assertSingleLineRegion();
      const visibleLogos = await page.locator('img[alt="Bangsamoro seal"]').evaluateAll((images) => images
        .filter((image) => image.getBoundingClientRect().width && image.getBoundingClientRect().x >= 0)
        .map((image) => ({ width: image.getBoundingClientRect().width, text: image.parentElement.lastElementChild.getBoundingClientRect().width })));
      assert.ok(visibleLogos.some((logo) => logo.width >= 32 && logo.text >= 70), `Logo too small at ${width}`);
      await page.evaluate(async () => {
        window.scrollTo(0, 500);
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      assert.ok(Math.abs((await page.locator("header").boundingBox()).y) <= 1, `Header must stay pinned while scrolling at ${width}px`);
      await page.evaluate(() => window.scrollTo(0, 0));
      if (width < 1024) {
        await page.locator('aside[aria-label="Mobile navigation"]').evaluate((drawer) => { drawer.style.transform = "none"; });
        await assertNoOverflow(`Open mobile menu ${width}`);
        await assertSingleLineRegion();
      }
    }

    // Short tablet viewports must reach the bottom menu in both navigation modes.
    const touchSession = await page.context().newCDPSession(page);
    for (const [width, height] of [[375, 667], [768, 600], [1024, 600], [1180, 600], [1280, 600]]) {
      await render(React.createElement(Shell, {
        role: "ADMIN", userInitials: "SA", medicineExpiry: { expired: 0, expiringSoon: 0 },
      }, React.createElement("div", { style: { minHeight: "2400px" } }, "Patient Profile")), width, height);
      const drawer = page.locator('aside[aria-label="Mobile navigation"]');
      if (width < 1024) {
        // Static rendering has no React handlers; reproduce the open drawer and body lock.
        await drawer.evaluate((element) => {
          element.style.transition = "none";
          element.style.transform = "none";
          element.setAttribute("aria-hidden", "false");
          document.body.style.overflow = "hidden";
        });
      }
      const scroller = width < 1024 ? drawer.locator("div.overflow-y-auto") : page.locator("aside").first();
      const bounds = await scroller.boundingBox();
      assert.ok(bounds && bounds.y + bounds.height <= height + 1, `Navigation must fit viewport at ${width}x${height}`);
      assert.ok(await scroller.evaluate((element) => element.scrollHeight > element.clientHeight), `Expected overflowing navigation at ${width}x${height}`);
      // Let the drawer's open state reach the compositor before sending wheel input.
      await scroller.hover();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.mouse.wheel(0, 1500);
      await page.waitForFunction((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 1, await scroller.elementHandle(), { timeout: 5000 })
        .catch(() => assert.fail(`Wheel must reach the bottom of navigation at ${width}x${height}`));
      const lastLink = scroller.locator("nav a").last();
      const lastBounds = await lastLink.boundingBox();
      assert.ok(lastBounds.y >= bounds.y && lastBounds.y + lastBounds.height <= bounds.y + bounds.height + 1, `Last menu must be reachable at ${width}x${height}`);
      await scroller.evaluate((element) => { element.scrollTop = 0; });
      const x = Math.round(bounds.x + bounds.width / 2);
      const startY = Math.round(bounds.y + bounds.height - 40);
      await touchSession.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: startY }] });
      for (let step = 1; step <= 8; step++) {
        await touchSession.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: Math.round(startY - step * (bounds.height - 80) / 8) }] });
      }
      await touchSession.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForFunction((element) => element.scrollTop > 0, await scroller.elementHandle(), { timeout: 5000 })
        .catch(() => assert.fail(`Touch must scroll navigation at ${width}x${height}`));
      await assertNoOverflow(`Scrollable navigation ${width}x${height}`);
      assert.equal(await page.evaluate(() => window.scrollY), 0, "Navigation scroll must not move the page");
    }
    await touchSession.detach();

    // Render actual form templates with synthetic data; no patient database is used.
    mocks["@/lib/date-time"] = { formatLongDate: () => "October 5, 2026" };
    const Form = load("src/components/clinic-forms/form-templates.tsx").ClinicFormTemplate;
    const data = {
      patient: { fullName: "Sample Patient", ageSex: "33/F", shortBirthDate: "08/03/1993", allergy: "None", designation: "Administrative Officer", officeDivision: "Office Division" },
      clinic: { address: "Clinic office address", email: "clinic@example.gov" },
      issued: { ordinalDay: "5th", month: "October", year: "2026" },
      signatory: { nurseName: "CLINIC NURSE", nursePosition: "The Clinic Nurse", physicianName: "CLINIC PHYSICIAN", physicianPosition: "Medical Officer V" },
      patientFormCode: "TC202609-0001", medicineLog: [], visits: [], vaccinations: [], selectedVisit: null, latestVisit: null,
    };
    for (const count of [0, 30, 31, 61]) {
      data.medicineLog = Array.from({ length: count }, (_, index) => ({ id: `row-${index}`, date: "10/05/2026", timeRequested: "10:45 AM", item: "Paracetamol 500 mg", quantity: "30", releasedBy: "Clinic Staff", receivedBy: "Patient", timeReceived: "10:48 AM" }));
      await render(React.createElement("main", { className: "clinic-print-screen" }, React.createElement(Form, { form: "medicine-log", data })), 375);
      await assertNoOverflow(`Medicine Log ${count}`);
      const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
      const pages = pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length;
      assert.equal(pages, Math.max(1, Math.ceil(count / 30)), `Medicine Log print pages for ${count} records`);
    }
    await render(React.createElement("main", { className: "clinic-print-screen" }, React.createElement(Form, { form: "medical-allowance", data })), 1280);
    assert.ok((await page.locator(".allowance-underline").textContent()).includes("SAMPLE PATIENT"));
    assert.equal(await page.locator(".clinic-revision").textContent(), data.patientFormCode);
    const allowancePdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
    assert.equal(allowancePdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length, 1);
    for (const form of ["employee-information", "assessment-monitoring", "daily-patient-summary", "medical-certificate", "referral-form", "doctors-order", "client-satisfaction-survey"]) {
      await render(React.createElement("main", { className: "clinic-print-screen" }, React.createElement(Form, { form, data })), 1280);
      assert.ok(await page.locator(".clinic-form-page").count(), `Existing form failed to render: ${form}`);
    }
    const employeeData = {
      ...data,
      latestVisit: { date: "12/01/2026", reason: "Current clinic complaint", medicines: [] },
      patient: {
        ...data.patient,
        previousMedicalDetails: {
          previousPhysician: "Dr. Sample", previousClinic: "Sample Clinic",
          previousVisitDate: "2025-10-13", previousVisitReason: "Consultation",
          surgeries: "None", exercise: "No", familyHistory: "Grandparent with diabetes",
        },
      },
    };
    await render(React.createElement("main", { className: "clinic-print-screen" }, React.createElement(Form, { form: "employee-information", data: employeeData })), 1280);
    const additionalInfo = await page.locator(".employee-additional-box").textContent();
    for (const value of Object.values(employeeData.patient.previousMedicalDetails)) assert.ok(additionalInfo.includes(value));
    assert.ok(!additionalInfo.includes("Current clinic complaint"));
    assert.ok(!additionalInfo.includes("12/01/2026"));
    assert.match(additionalInfo, /Smoking:\s*Exercise: No/);
    data.selectedVisit = {
      shortDate: "11/20/2026", timeIn: "09:00 AM", timeOut: "09:30 AM",
      chiefComplaint: "Cough and fever", nurseNotes: "Patient alert and ambulatory.\nReports cough for two days. Vital signs recorded; referred for consultation.",
      bloodPressure: "120/80", rbs: "100", temperature: "37.5", services: "Medical Consultation, Provision of Medicine",
      nurseOnDuty: "Clinic Nurse", progressNotes: "Patient examined. Monitor symptoms.", treatmentPlan: "Rest and follow-up as advised.",
      medicineLog: data.medicineLog.slice(0, 5),
    };
    for (const width of [320, 375, 1280]) {
      await render(React.createElement("main", { className: "clinic-print-screen" }, React.createElement(Form, { form: "daily-patient-summary", data })), width);
      await assertNoOverflow(`Daily summary with Nurse Notes ${width}`);
      const headers = await page.locator(".assessment-table th").allTextContents();
      assert.equal(headers[headers.indexOf("Chief Complaint") + 1], "Nurse Notes");
      assert.equal(await page.locator(".daily-nurse-notes").textContent(), data.selectedVisit.nurseNotes);
      const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
      assert.equal(pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length, 1, `Daily summary must print on one page at ${width}`);
    }
    await render(React.createElement("main", { className: "patient-qr-screen" },
      React.createElement("div", { className: "no-print" }, "Print controls"),
      React.createElement("img", { className: "patient-qr-sticker", src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(fs.readFileSync("docs/generated-previews/patient-qr-label.svg", "utf8"))}` })
    ), 320);
    await assertNoOverflow("QR label preview");
    await page.emulateMedia({ media: "print" });
    assert.equal(await page.locator(".no-print").isVisible(), false);
    const sticker = await page.locator(".patient-qr-sticker").boundingBox();
    assert.ok(Math.abs(sticker.width - 30 * 96 / 25.4) < 1, "QR print width must stay 30 mm");
    assert.ok(Math.abs(sticker.height - 34 * 96 / 25.4) < 1, "QR print height must stay 34 mm");
    const qrPdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
    assert.equal(qrPdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length, 1);
    console.log("PASS: login/header/open menu at 320/375/768/1024/1280 px; wheel/touch navigation scroll at mobile/tablet/desktop sizes; single-line region name; Medicine Log PDFs; existing forms; allowance/code; actual-size QR print.");
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
