import { revalidatePath } from "next/cache";
import { PatientGender, Prisma } from "@prisma/client";
import { getCurrentUser } from "@/lib/auth";
import { assertValidCsrfToken } from "@/lib/csrf";
import { canAccessPath } from "@/lib/rbac";
import { parseAppDateInput } from "@/lib/date-time";
import { parseMeasurements, parsePreviousMedicalDetails, parseVaccineHistory } from "@/lib/patient-medical-info";
import { writeActivityLog } from "@/lib/activity-log";
import { prisma } from "@/lib/prisma";

const responseHeaders = { "Cache-Control": "no-store" };

function problem(error: string, status: number) {
  return Response.json({ error }, { status, headers: responseHeaders });
}

function registered(id: string) {
  return Response.json({ path: `/patients/${id}` }, { headers: responseHeaders });
}

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user || !canAccessPath(user.role, "/patients/new")) {
    return problem("Your session or access has changed. Check Patient Records in another tab before trying again here.", 403);
  }
  const audit = { clinicId: user.clinicId, userId: user.id, module: "Patient Records", action: "Create patient" };

  let formData: FormData;
  try {
    formData = await request.formData();
    await assertValidCsrfToken(formData);
  } catch {
    return problem("The form session could not be verified. Check Patient Records in another tab before trying again here.", 403);
  }

  const id = formData.get("registrationId");
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    return problem("This registration form is out of date. Check Patient Records before opening a new form.", 400);
  }
  const findRegistration = () => prisma.patient.findUnique({
    where: { id, clinicId: user.clinicId },
    select: { id: true },
  });

  // Look up the original result before validating a retry. The database's
  // primary key also arbitrates concurrent requests for the same form.
  if (await findRegistration()) return registered(id);

  let data: Prisma.PatientUncheckedCreateInput;
  try {
    const field = (key: string) => {
      const value = formData.get(key);
      if (value !== null && typeof value !== "string") throw new Error("Invalid registration details.");
      return value?.trim() || null;
    };
    const firstName = field("firstName");
    const lastName = field("lastName");
    if (!firstName || !lastName) throw new Error("First and last name are required.");
    const birthDate = parseAppDateInput(field("birthDate") ?? "");
    if (Number.isNaN(birthDate.getTime())) throw new Error("Enter a valid birth date.");
    const gender = field("gender");
    if (!Object.values(PatientGender).some((value) => value === gender)) {
      throw new Error("Select a valid gender.");
    }
    data = {
      id,
      clinicId: user.clinicId,
      patientNumber: `P-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
      lastName,
      firstName,
      middleName: field("middleName"),
      birthDate,
      gender: gender as PatientGender,
      address: field("address"),
      contactNo: field("contactNo"),
      agency: field("agency"),
      designation: field("designation"),
      civilStatus: field("civilStatus"),
      ...parseMeasurements(formData),
      primaryContact: field("primaryContact"),
      primaryContactNo: field("primaryContactNo"),
      medicalHistory: field("medicalHistory"),
      previousMedicalDetails: parsePreviousMedicalDetails(formData),
      vaccineHistory: field("vaccineHistory"),
      ...(formData.has("vaccineHistoryEntries") ? { vaccineHistoryEntries: parseVaccineHistory(formData.get("vaccineHistoryEntries")) } : {}),
      allergy: field("allergy"),
      maintenance: field("maintenance"),
      additionalMedicalInformation: field("additionalMedicalInformation"),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Check the registration details.";
    await writeActivityLog({ ...audit, status: "FAILED", description: message });
    return problem(message, 400);
  }

  try {
    await prisma.patient.create({ data, select: { id: true } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      if (await findRegistration()) return registered(id);
    }
    await writeActivityLog({ ...audit, status: "FAILED", description: "The registration save could not be confirmed." });
    return problem("The save could not be confirmed. Retry this same form or check Patient Records in another tab.", 503);
  }

  await writeActivityLog({
    ...audit,
    entityType: "Patient",
    entityId: id,
    description: `Created patient record for ${data.lastName}, ${data.firstName}.`,
  });
  revalidatePath("/patients");
  return registered(id);
}
