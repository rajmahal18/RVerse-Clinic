export function parseMeasurements(formData: FormData) {
  const heightRaw = String(formData.get("heightValue") ?? "").trim();
  const weightRaw = String(formData.get("weightValue") ?? "").trim();
  const heightUnit = String(formData.get("heightUnit") ?? "cm");
  const weightUnit = String(formData.get("weightUnit") ?? "kg");

  const heightValue = heightRaw ? Number(heightRaw) : null;
  const weightValue = weightRaw ? Number(weightRaw) : null;
  if (heightValue !== null && (!(heightValue > 0) || !Number.isFinite(heightValue))) {
    throw new Error("Height must be greater than zero.");
  }
  if (weightValue !== null && (!(weightValue > 0) || !Number.isFinite(weightValue))) {
    throw new Error("Weight must be greater than zero.");
  }

  return {
    heightCm: heightValue === null ? null : heightUnit === "ft" ? heightValue * 30.48 : heightValue,
    weightKg: weightValue === null ? null : weightUnit === "lbs" ? weightValue * 0.45359237 : weightValue,
  };
}

export type VaccineHistoryEntry = {
  vaccine: string;
  dose: string;
  date: string;
};

export function maintenanceLines(value: string | null | undefined) {
  return (value ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[•*-]\s+/, "").trim())
    .filter(Boolean);
}

export function vaccineHistoryEntries(value: unknown): VaccineHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is VaccineHistoryEntry =>
    Boolean(
      row &&
      typeof row === "object" &&
      typeof row.vaccine === "string" &&
      typeof row.dose === "string" &&
      typeof row.date === "string",
    ),
  );
}

export function parseVaccineHistory(value: FormDataEntryValue | null) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value ?? "[]"));
  } catch {
    throw new Error("Invalid vaccine history.");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length > 100 ||
    vaccineHistoryEntries(parsed).length !== parsed.length
  )
    throw new Error("Enter up to 100 valid vaccine history entries.");
  return vaccineHistoryEntries(parsed)
    .map((row) => {
      const entry = {
        vaccine: row.vaccine.trim(),
        dose: row.dose.trim(),
        date: row.date.trim(),
      };
      if (!entry.vaccine && (entry.dose || entry.date))
        throw new Error("Enter a vaccine name for each history entry.");
      if (entry.date && !isValidDateKey(entry.date))
        throw new Error("Enter a valid vaccination date.");
      return entry;
    })
    .filter((entry) => entry.vaccine);
}

export const previousMedicalDetailSections = [
  {
    title: "Previous consultation",
    fields: [
      { name: "previousPhysician", label: "Previous physician", kind: "text" },
      { name: "previousClinic", label: "Clinic / Facility", kind: "text" },
      { name: "previousVisitDate", label: "Date of previous visit", kind: "date" },
      { name: "previousVisitReason", label: "Reason for previous visit", kind: "text" },
    ],
  },
  {
    title: "Health history",
    fields: [
      { name: "surgeries", label: "Surgeries", kind: "text" },
      { name: "smoking", label: "Smoking", kind: "yesNo" },
      { name: "exercise", label: "Exercise", kind: "yesNo" },
      { name: "familyHistory", label: "Family history", kind: "text" },
    ],
  },
] as const;

const previousMedicalDetailFields = previousMedicalDetailSections.flatMap<
  (typeof previousMedicalDetailSections)[number]["fields"][number]
>(
  (section) => section.fields,
);

export type PreviousMedicalDetails = Partial<
  Record<(typeof previousMedicalDetailFields)[number]["name"], string>
>;

export function readPreviousMedicalDetails(value: unknown): PreviousMedicalDetails {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const details: PreviousMedicalDetails = {};
  for (const { name } of previousMedicalDetailFields) {
    const field = record[name];
    if (typeof field === "string" && field) details[name] = field;
  }
  return details;
}

export function parsePreviousMedicalDetails(formData: FormData, existing?: unknown) {
  const details = readPreviousMedicalDetails(existing);
  for (const { name, label, kind } of previousMedicalDetailFields) {
    if (!formData.has(name)) continue;
    const input = formData.get(name);
    if (typeof input !== "string") throw new Error(`Invalid value for ${label}.`);
    const value = input.trim();
    if (!value) {
      delete details[name];
      continue;
    }
    if (value.length > 500) throw new Error(`${label} must be 500 characters or fewer.`);
    if (kind === "yesNo" && value !== "Yes" && value !== "No")
      throw new Error(`Select Yes, No, or Unknown for ${label}.`);
    if (kind === "date" && !isValidDateKey(value))
      throw new Error("Enter a valid previous visit date.");
    details[name] = value;
  }
  return details;
}

function isValidDateKey(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
}
