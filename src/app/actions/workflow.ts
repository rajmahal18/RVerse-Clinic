"use server";
import { createPersonalItemRequests } from "@/lib/personal-item-requests";
import { isPasswordChangeDue, passwordChangeDueAt } from "@/lib/password-policy";
import { requireApprovalStock } from "@/lib/item-approval";
import { followUpDate, lockedFollowUp, requireFollowUpNurse, isAvailableFollowUpNurse, followUpClinicalRoles, followUpDetailFields, followUpDetailChanges } from "@/lib/follow-up-monitoring";
import { closedWithoutService, closedWithoutServiceLabel } from "@/lib/service-state";
import { manageRecordAction } from "@/app/actions/record-management";
import { cancelVisitService, requireActiveMedicineVisit, requireActiveServiceVisit, getLockedMedicineRequest } from "@/lib/visit-cancellation";
import { requireAvailableServices, requireServiceForVisit } from "@/lib/service-settings";
import { getAvailedServiceLabels } from "@/lib/clinic-services";
import { parsePreviousMedicalDetails, parseVaccineHistory, readPreviousMedicalDetails } from "@/lib/patient-medical-info";
import { parseVisitCustomerType } from "@/lib/visit-customer-type";

import {
  InventoryCategory,
  LabResultType,
  Prisma,
  RequestType,
  UserRole,
  VisitStatus,
} from "@prisma/client";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { clearAuthCookie, createSessionToken, getCurrentUser, setAuthCookie } from "@/lib/auth";
import { appendActionFeedback, getActionErrorMessage } from "@/lib/action-feedback";
import { writeActivityLog } from "@/lib/activity-log";
import { assertValidCsrfToken } from "@/lib/csrf";
import { formatDateKey, parseAppDateInput } from "@/lib/date-time";
import { getLabFieldKeys, getLabResultType, labTypeLabels } from "@/lib/lab-results";
import { hashPassword, isStrongPassword, verifyPassword } from "@/lib/password";
import { prisma } from "@/lib/prisma";
import { TRUST_PROXY_HEADERS } from "@/lib/security-config";
import { safeLoginNext } from "@/lib/login-next";
import { parseDiagnosisSelections, diagnosisStatusLabels } from "@/lib/diagnoses";
import { buildDailySummary, validSummaryDate } from "@/lib/daily-summary";
import {
  canEditVisitField,
  visitFields,
  vitalFields,
  requireVital,
  validVital,
} from "@/lib/visit-fields";

const MAIN_CLINIC_ID = "main-clinic";
const LOGIN_ATTEMPT_WINDOW_MINUTES = 15;
const LOGIN_ATTEMPT_LIMIT = 5;

function requiredString(formData: FormData, key: string) {
  const value = String(formData.get(key) ?? "").trim();

  if (!value) {
    throw new Error(`${key} is required.`);
  }

  return value;
}

function optionalString(formData: FormData, key: string) {
  const value = String(formData.get(key) ?? "").trim();
  return value || null;
}

function unchangedFields(record: object, data: object) {
  const stored = record as Record<string, unknown>;
  const comparable = (value: unknown) => value instanceof Date ? value.getTime() : value ?? null;
  return Object.entries(data).every(([key, value]) => comparable(stored[key]) === comparable(value));
}

function parseMeasurements(formData: FormData) {
  const heightRaw = optionalString(formData, "heightValue");
  const weightRaw = optionalString(formData, "weightValue");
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

function requiredPositiveInteger(formData: FormData, key: string, label: string) {
  const raw = requiredString(formData, key);
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive whole number.`);
  }
  return value;
}

function parseMedicineSchedule(formData: FormData) {
  const frequencyMode = requiredString(formData, "frequencyMode");
  const frequencyLabels: Record<string, string> = {
    ONCE_DAILY: "Once daily",
    TWICE_DAILY: "Twice daily",
    THREE_TIMES_DAILY: "Three times daily",
    FOUR_TIMES_DAILY: "Four times daily",
    AS_NEEDED: "As needed",
  };
  let frequency = frequencyLabels[frequencyMode];
  if (frequencyMode === "EVERY_N_HOURS") {
    frequency = `Every ${requiredPositiveInteger(formData, "frequencyHours", "Hour interval")} hours`;
  } else if (frequencyMode === "OTHER") {
    frequency = requiredString(formData, "frequencyOther");
  } else if (!frequency) {
    throw new Error("Select a valid medicine frequency.");
  }

  const durationMode = requiredString(formData, "durationMode");
  const terminalDurations: Record<string, string> = {
    UNTIL_FINISHED: "Until finished",
    AS_NEEDED: "As needed",
  };
  let duration = terminalDurations[durationMode];
  if (["DAYS", "WEEKS", "MONTHS"].includes(durationMode)) {
    const value = requiredPositiveInteger(formData, "durationValue", "Duration");
    const unit = durationMode.toLowerCase();
    duration = `${value} ${value === 1 ? unit.slice(0, -1) : unit}`;
  } else if (!duration) {
    throw new Error("Select a valid medicine duration.");
  }

  return { frequency, duration };
}

function parseDate(value: string) {
  const parsed = parseAppDateInput(value);

  if (Number.isNaN(parsed.getTime())) {
    throw new Error("Invalid date value.");
  }

  return parsed;
}

async function ensureClinic() {
  return prisma.clinic.upsert({
    where: { id: MAIN_CLINIC_ID },
    update: {},
    create: {
      id: MAIN_CLINIC_ID,
      name: "The Clinic",
      address: "",
      contact: "",
      email: "",
    },
  });
}

async function getClientIpAddress() {
  if (!TRUST_PROXY_HEADERS) {
    return "unknown";
  }

  const headerStore = await headers();
  const forwardedFor = headerStore.get("x-forwarded-for")?.split(",")[0]?.trim();
  const realIp = headerStore.get("x-real-ip")?.trim();

  return forwardedFor || realIp || "unknown";
}

async function isLoginRateLimited(email: string, ipAddress: string) {
  const since = new Date(Date.now() - LOGIN_ATTEMPT_WINDOW_MINUTES * 60 * 1000);
  const attemptScopes: Prisma.LoginAttemptWhereInput[] = [{ email }];
  if (ipAddress !== "unknown") {
    attemptScopes.push({ ipAddress });
  }
  const failedAttempts = await prisma.loginAttempt.count({
    where: {
      success: false,
      createdAt: {
        gte: since,
      },
      OR: attemptScopes,
    },
  });

  return failedAttempts >= LOGIN_ATTEMPT_LIMIT;
}

async function recordLoginAttempt(email: string, ipAddress: string, success: boolean) {
  await prisma.loginAttempt.create({
    data: {
      email,
      ipAddress,
      success,
    },
  });
}

async function getCurrentStaffName() {
  const user = await requireRole([UserRole.ADMIN, UserRole.DOCTOR, UserRole.NURSE, UserRole.DOCTOR_NURSE]);

  return user.name;
}

async function requireRole(allowedRoles: UserRole[]) {
  const user = await getCurrentUser();

  if (!user || !allowedRoles.includes(user.role)) {
    throw new Error("You do not have permission to perform this action.");
  }

  return user;
}

type PrismaClientLike = typeof prisma | Prisma.TransactionClient;
const pendingMedicineDecisionMessage = "Medicine request is still awaiting pharmacist approval or rejection.";

function isClosedVisitStatus(status: VisitStatus) {
  return status === VisitStatus.COMPLETED || status === VisitStatus.CANCELLED;
}

async function requireSatisfactionSurveyForCompletion(client: PrismaClientLike, visitId: string) {
  const survey = await client.clientSatisfactionSurvey.findUnique({ where: { visitId } });
  const requiredAnswers = ["cc1", "cc2", "cc3", "sqd0", "sqd1", "sqd2", "sqd3", "sqd4", "sqd5", "sqd6", "sqd7", "sqd8"] as const;
  if (!survey || requiredAnswers.some((key) => !survey[key]?.trim())) {
    throw new Error("Complete all required Client Satisfaction Measurement Survey questions before completing this service.");
  }
}

async function requireNoPendingMedicineDecision(client: PrismaClientLike, visitId: string) {
  const pendingCount = await client.medicineRequest.count({
    where: { visitId, status: "REQUESTED" },
  });
  if (pendingCount > 0) {
    throw new Error(pendingMedicineDecisionMessage);
  }
}

async function requireVisitReadyForCompletion(client: PrismaClientLike, visitId: string) {
  await requireSatisfactionSurveyForCompletion(client, visitId);
  await requireNoPendingMedicineDecision(client, visitId);
  const medicines = await client.medicineRequest.findMany({ where: { visitId }, select: { status: true } });
  if (medicines.some((medicine) => medicine.status === "APPROVED" || medicine.status === "RELEASED")) {
    throw new Error("Approved medicine requests must be released and received before completing the visit.");
  }
}

async function getVisitForPatient(
  client: PrismaClientLike,
  patientId: string,
  visitId: string,
) {
  const visit = await client.visit.findUnique({
    where: { id: visitId },
    include: {
      patient: true,
    },
  });

  if (!visit || visit.deletedAt || visit.patientId !== patientId) {
    throw new Error("The selected visit was not found for this patient.");
  }

  const user = await getCurrentUser();
  if (!user || visit.patient.clinicId !== user.clinicId)
    throw new Error("The selected visit was not found.");
  return visit;
}

async function ensureOpenVisitForPatient(
  client: PrismaClientLike,
  patientId: string,
  visitId: string,
  options: { allowQueued?: boolean } = {}
) {
  const visit = await getVisitForPatient(client, patientId, visitId);

  if (isClosedVisitStatus(visit.status)) {
    throw new Error("This visit is already closed.");
  }

  if (!options.allowQueued && visit.status === VisitStatus.QUEUED) {
    throw new Error("Start the visit before adding this record.");
  }

  return visit;
}

async function getMedicineRequestForPatient(client: PrismaClientLike, patientId: string, medicineRequestId: string) {
  const request = await client.medicineRequest.findUnique({
    where: { id: medicineRequestId },
    include: {
      visit: {
        include: {
          patient: true,
        },
      },
    },
  });

  if (!request || !request.visit || request.visit.patientId !== patientId) {
    throw new Error("Medicine request not found for this patient.");
  }

  return request;
}

function isRequestType(value: string): value is RequestType {
  return value in RequestType;
}

function selectedRequestTypes(formData: FormData) {
  const values = formData.getAll("requestTypes").map(String);
  const legacyValue = formData.get("requestType");
  if (!values.length && legacyValue) values.push(String(legacyValue));
  return [...new Set(values.filter(isRequestType))];
}

function isVisitStatus(value: string): value is VisitStatus {
  return value in VisitStatus;
}

function isUserRole(value: string): value is UserRole {
  return value in UserRole;
}

function isInventoryCategory(value: string): value is InventoryCategory {
  return value in InventoryCategory;
}

function inventoryCategoryLabel(category: InventoryCategory) {
  const labels: Record<InventoryCategory, string> = {
    MEDICINE: "Medicine",
    VACCINE: "Vaccine",
    SUPPLY: "Medical supply",
    OFFICE_SUPPLY: "Office supply",
    EQUIPMENT: "Medical equipment",
    AMBULANCE_SUPPLY: "Ambulance supplies",
  };
  return labels[category];
}

function formatLogDate(value: Date) {
  return formatDateKey(value);
}

function getChangedFields(
  before: Record<string, string | null>,
  after: Record<string, string | null>
) {
  return Object.fromEntries(
    Object.entries(after)
      .filter(([key, value]) => (before[key] ?? null) !== (value ?? null))
      .map(([key, value]) => [
        key,
        {
          before: before[key] ?? null,
          after: value ?? null,
        },
      ])
  );
}

async function runAction<T>(
  formData: FormData,
  failurePath: string,
  module: string,
  action: string,
  task: () => Promise<T>,
  entity?: { type?: string; id?: string | null },
) {
  try {
    await assertValidCsrfToken(formData);
    const result = await task();
    const draftKey = optionalString(formData, "draftKey");
    const visitId = optionalString(formData, "visitId");
    const user = await getCurrentUser();
    if (draftKey && visitId && user)
      await prisma.formDraft.updateMany({
        where: { userId: user.id, visitId, key: draftKey }, data: { values: {} },
      }).catch(() => {});
    return result;
  } catch (error) {
    const message = getActionErrorMessage(error);

    await writeActivityLog({
      module,
      action,
      status: "FAILED",
      entityType: entity?.type,
      entityId: entity?.id,
      description: message,
    });

    redirect(appendActionFeedback(failurePath, "error", message));
  }
}

export async function submitDailySummaryAction(formData: FormData) {
  let submissionId = "";
  await runAction(formData, "/reports/daily-summary", "Daily Summary", "Submit daily summary", async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.DOCTOR, UserRole.NURSE, UserRole.DOCTOR_NURSE]);
    const date = validSummaryDate(requiredString(formData, "date"));
    if (date > formatDateKey(new Date())) throw new Error("Cannot submit a future daily summary.");
    const summary = await buildDailySummary(user.clinicId, date);
    if (!summary.rows.length) throw new Error("There are no patient visits for this date.");
    if (summary.rows.some(row => row.status !== "completed" && row.status !== closedWithoutServiceLabel)) throw new Error("Complete all patient visits for this date before submitting the summary.");
    const submission = await prisma.activityLog.create({ data: { clinicId: user.clinicId, userId: user.id, module: "Daily Summary", action: "Submit daily summary", entityType: "DailySummary", entityId: date, description: `${date}: ${summary.rows.length} patient visits submitted by ${user.name}.`, metadata: summary } });
    submissionId = submission.id;
  });
  revalidatePath("/reports/daily-summary");
  redirect(`/reports/daily-summary?submission=${submissionId}`);
}

export async function createPatientAction(formData: FormData) {
  const patient = await runAction(
    formData,
    "/patients/new",
    "Patient Records",
    "Create patient",
    async () => {
      await requireRole([
        UserRole.ADMIN,
        UserRole.DOCTOR,
        UserRole.NURSE,
        UserRole.DOCTOR_NURSE,
        UserRole.RECORDS,
      ]);
      const clinic = await ensureClinic();
      const measurements = parseMeasurements(formData);
      const patientNumber = `P-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      const createdPatient = await prisma.patient.create({
        data: {
          patientNumber,
          clinicId: clinic.id,
          lastName: requiredString(formData, "lastName"),
          firstName: requiredString(formData, "firstName"),
          middleName: optionalString(formData, "middleName"),
          birthDate: parseDate(requiredString(formData, "birthDate")),
          gender: requiredString(
            formData,
            "gender",
          ) as Prisma.PatientCreateInput["gender"],
          address: optionalString(formData, "address"),
          contactNo: optionalString(formData, "contactNo"),
          agency: optionalString(formData, "agency"),
          designation: optionalString(formData, "designation"),
          civilStatus: optionalString(formData, "civilStatus"),
          ...measurements,
          primaryContact: optionalString(formData, "primaryContact"),
          primaryContactNo: optionalString(formData, "primaryContactNo"),
          medicalHistory: optionalString(formData, "medicalHistory"),
          previousMedicalDetails: parsePreviousMedicalDetails(formData),
          vaccineHistory: optionalString(formData, "vaccineHistory"),
          ...(formData.has("vaccineHistoryEntries") ? { vaccineHistoryEntries: parseVaccineHistory(formData.get("vaccineHistoryEntries")) } : {}),
          allergy: optionalString(formData, "allergy"),
          maintenance: optionalString(formData, "maintenance"),
          additionalMedicalInformation: optionalString(
            formData,
            "additionalMedicalInformation",
          ),
        },
      });

      await writeActivityLog({
        clinicId: clinic.id,
        module: "Patient Records",
        action: "Create patient",
        entityType: "Patient",
        entityId: createdPatient.id,
        description: `Created patient record for ${createdPatient.lastName}, ${createdPatient.firstName}.`,
      });

      return createdPatient;
    },
  );

  revalidatePath("/patients");
  redirect(`/patients/${patient.id}`);
}

export async function updatePatientAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");

  await runAction(
    formData,
    `/patients/${patientId}/edit`,
    "Patient Records",
    "Update patient",
    async () => {
      const user = await requireRole([UserRole.ADMIN]);
      const currentPatient = await prisma.patient.findUnique({
        where: { id: patientId, clinicId: user.clinicId },
      });

      if (!currentPatient) {
        throw new Error("The selected record was not found.");
      }

      const nextBirthDate = parseDate(requiredString(formData, "birthDate"));
      const measurements = parseMeasurements(formData);
      const previousMedicalDetails = parsePreviousMedicalDetails(formData, currentPatient.previousMedicalDetails);
      const nextValues = {
        lastName: requiredString(formData, "lastName"),
        firstName: requiredString(formData, "firstName"),
        middleName: optionalString(formData, "middleName"),
        birthDate: formatLogDate(nextBirthDate),
        gender: requiredString(formData, "gender"),
        address: optionalString(formData, "address"),
        contactNo: optionalString(formData, "contactNo"),
        agency: optionalString(formData, "agency"),
        designation: optionalString(formData, "designation"),
        civilStatus: optionalString(formData, "civilStatus"),
        primaryContact: optionalString(formData, "primaryContact"),
        primaryContactNo: optionalString(formData, "primaryContactNo"),
        medicalHistory: optionalString(formData, "medicalHistory"),
        previousMedicalDetails: JSON.stringify(readPreviousMedicalDetails(previousMedicalDetails)),
        vaccineHistory: optionalString(formData, "vaccineHistory"),
          vaccineHistoryEntries: JSON.stringify(formData.has("vaccineHistoryEntries") ? parseVaccineHistory(formData.get("vaccineHistoryEntries")) : currentPatient.vaccineHistoryEntries),
        allergy: optionalString(formData, "allergy"),
        maintenance: optionalString(formData, "maintenance"),
        additionalMedicalInformation: optionalString(
          formData,
          "additionalMedicalInformation",
        ),
        heightCm: measurements.heightCm?.toString() ?? null,
        weightKg: measurements.weightKg?.toString() ?? null,
      };
      const previousValues = {
        lastName: currentPatient.lastName,
        firstName: currentPatient.firstName,
        middleName: currentPatient.middleName,
        birthDate: formatLogDate(currentPatient.birthDate),
        gender: currentPatient.gender,
        address: currentPatient.address,
        contactNo: currentPatient.contactNo,
        agency: currentPatient.agency,
        designation: currentPatient.designation,
        civilStatus: currentPatient.civilStatus,
        primaryContact: currentPatient.primaryContact,
        primaryContactNo: currentPatient.primaryContactNo,
        medicalHistory: currentPatient.medicalHistory,
        previousMedicalDetails: JSON.stringify(readPreviousMedicalDetails(currentPatient.previousMedicalDetails)),
        vaccineHistory: currentPatient.vaccineHistory,
        vaccineHistoryEntries: JSON.stringify(currentPatient.vaccineHistoryEntries),
        allergy: currentPatient.allergy,
        maintenance: currentPatient.maintenance,
        additionalMedicalInformation:
          currentPatient.additionalMedicalInformation,
        heightCm: currentPatient.heightCm?.toString() ?? null,
        weightKg: currentPatient.weightKg?.toString() ?? null,
      };

      const patient = await prisma.patient.update({
        where: { id: patientId },
        data: {
          lastName: nextValues.lastName,
          firstName: nextValues.firstName,
          middleName: nextValues.middleName,
          birthDate: nextBirthDate,
          gender: nextValues.gender as Prisma.PatientUpdateInput["gender"],
          address: nextValues.address,
          contactNo: nextValues.contactNo,
          agency: nextValues.agency,
          designation: nextValues.designation,
          civilStatus: nextValues.civilStatus,
          heightCm: measurements.heightCm,
          weightKg: measurements.weightKg,
          primaryContact: nextValues.primaryContact,
          primaryContactNo: nextValues.primaryContactNo,
          medicalHistory: nextValues.medicalHistory,
          previousMedicalDetails,
          vaccineHistory: nextValues.vaccineHistory,
          ...(formData.has("vaccineHistoryEntries") ? { vaccineHistoryEntries: parseVaccineHistory(formData.get("vaccineHistoryEntries")) } : {}),
          allergy: nextValues.allergy,
          maintenance: nextValues.maintenance,
          additionalMedicalInformation: nextValues.additionalMedicalInformation,
        },
      });
      const changes = getChangedFields(previousValues, nextValues);

      await writeActivityLog({
        clinicId: patient.clinicId,
        module: "Patient Records",
        action: "Update patient",
        entityType: "Patient",
        entityId: patient.id,
        description: `Updated patient record for ${patient.lastName}, ${patient.firstName}.`,
        metadata: { changes },
      });
    },
    { type: "Patient", id: patientId },
  );

  revalidatePath("/patients");
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function createVisitAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const followUpId = optionalString(formData, "followUpId");
  let returnVisitId: string | null = null;
  await runAction(
    formData,
    `/patients/${patientId}`,
    "Patient Records",
    "Queue visit",
    async () => {
      const user = await requireRole([
        UserRole.ADMIN,
        UserRole.DOCTOR,
        UserRole.NURSE,
        UserRole.DOCTOR_NURSE,
        UserRole.RECORDS,
      ]);
      const nurseOnDuty =
        user.role === UserRole.RECORDS || user.role === UserRole.DOCTOR || user.role === UserRole.ADMIN
          ? null
          : user.name;
      await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Patient" WHERE id = ${patientId} FOR UPDATE`;
      const patient = await tx.patient.findFirst({
        where: { id: patientId, clinicId: user.clinicId },
        select: { id: true },
      });
      if (!patient) throw new Error("The selected patient was not found.");
      const followUp = followUpId ? await lockedFollowUp(tx, followUpId, user.clinicId, patientId) : null;
      if (followUp && (followUp.visit.patientId !== patientId || followUp.status !== "SCHEDULED")) throw new Error("This follow-up is no longer scheduled for this patient.");
      if (followUp && followUpDetailFields.some(field => formData.has(field)) && !followUpClinicalRoles.includes(user.role)) throw new Error("Only clinical staff can update follow-up details.");
      const followUpDetails = followUp ? await followUpDetailChanges(tx, user.clinicId, followUp, formData) : null;
      if (followUp?.returnVisit && !followUp.returnVisit.deletedAt && followUp.returnVisit.status !== "CANCELLED") {
        if (Object.entries(followUpDetails!.data).some(([field, value]) => value !== (followUp[field as "remarks" | "monitoringRemarks" | "assignedNurseId"] || null))) throw new Error("This follow-up has changed. Refresh before queuing.");
        returnVisitId = followUp.returnVisit.id;
        return;
      }
      if (followUp && String(formData.get("version") ?? "") !== followUp.updatedAt.toISOString()) throw new Error("This follow-up has changed. Refresh before queuing.");
      const requestTypes = selectedRequestTypes(formData);
      if (!requestTypes.length) {
        throw new Error("Select at least one service requested.");
      }
      await requireAvailableServices(user.clinicId, requestTypes);
      if (requestTypes.includes(RequestType.REFERRAL) && !optionalString(formData,"referralReason")) throw new Error("Enter the reason for referral.");
      const existingOpenVisit = await tx.visit.findFirst({
        where: {
          patientId,
          deletedAt: null,
          status: {
            in: [VisitStatus.QUEUED, VisitStatus.IN_PROGRESS],
          },
        },
        select: { id: true },
      });
      if (existingOpenVisit) {
        throw new Error("This patient already has an open visit.");
      }

      const visit = await tx.visit.create({
        data: {
          patientId,
          timeIn: new Date(),
          status: VisitStatus.QUEUED,
          customerType: parseVisitCustomerType(formData.get("visitCustomerType")),
          nurseOnDuty: followUp ? (isAvailableFollowUpNurse(followUpDetails!.nurse) ? followUpDetails!.nurse!.name : null) : nurseOnDuty,
          referralReason: optionalString(formData,"referralReason"),
          requests: {
            create: requestTypes.map((type) => ({ type })),
          },
        },
        include: {
          patient: true,
        },
      });

      if (followUp) {
        await tx.followUp.update({ where: { id: followUp.id }, data: { ...followUpDetails!.data, returnVisitId: visit.id } });
        returnVisitId = visit.id;
      }
      await tx.activityLog.create({ data: {
        clinicId: visit.patient.clinicId,
        userId: user.id,
        module: "Patient Records",
        action: "Queue visit",
        entityType: "Visit",
        entityId: visit.id,
        description: `Queued visit for ${visit.patient.lastName}, ${visit.patient.firstName}.`,
        ...(followUp ? { metadata: { followUpId: followUp.id, originalVisitId: followUp.visitId, monitoringDetails: {
          before: { instructions: followUp.remarks, monitoringRemarks: followUp.monitoringRemarks, assignedNurseId: followUp.assignedNurseId },
          after: followUpDetails!.data,
        } } } : {}),
      } });
      });
    },
    { type: "Patient", id: patientId },
  );

  revalidatePath("/todays-patients");
  if (followUpId) revalidatePath("/follow-ups");
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}${returnVisitId ? `?visitId=${returnVisitId}` : ""}`);
}

export async function startVisitAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");

  await runAction(
    formData,
    `/patients/${patientId}`,
    "Patient Records",
    "Start visit",
    async () => {
      const user = await requireRole([
        UserRole.ADMIN,
        UserRole.DOCTOR,
        UserRole.NURSE,
        UserRole.DOCTOR_NURSE,
      ]);
      const current = await ensureOpenVisitForPatient(
        prisma,
        patientId,
        visitId,
        { allowQueued: true },
      );
      if (current.status !== VisitStatus.QUEUED)
        throw new Error("This visit has already been started.");
      const vitals = Object.fromEntries(
        vitalFields.map((field) => [
          field,
          optionalString(formData, field) ?? current[field],
        ]),
      );
      requireVital(vitals);
      if (
        !(
          optionalString(formData, "chiefComplaint") ?? current.chiefComplaint
        )?.trim()
      )
        throw new Error(
          "Select the chief complaint before starting the visit.",
        );
      const nurseOnDuty =
        user.role === UserRole.DOCTOR || user.role === UserRole.ADMIN
          ? current.nurseOnDuty
          : user.name;
      const visit = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR UPDATE`;
        const fresh = await ensureOpenVisitForPatient(tx, patientId, visitId, {
          allowQueued: true,
        });
        if (fresh.status !== VisitStatus.QUEUED)
          throw new Error("This visit has already been started.");
        const fields = buildVisitFields(formData, user.role, fresh);
        requireVital({ ...fresh, ...fields });
        if (!String(fields.chiefComplaint ?? fresh.chiefComplaint ?? "").trim())
          throw new Error(
            "Select the chief complaint before starting the visit.",
          );
        return tx.visit.update({
          where: { id: visitId },
          data: {
            ...fields,
            status: VisitStatus.IN_PROGRESS,
            nurseOnDuty,
          },
          include: {
            patient: true,
          },
        });
      });

      await writeActivityLog({
        clinicId: visit.patient.clinicId,
        module: "Patient Records",
        action: "Start visit",
        entityType: "Visit",
        entityId: visit.id,
        description: `Started visit for ${visit.patient.lastName}, ${visit.patient.firstName}.`,
        metadata: { assignedStaff: nurseOnDuty },
      });
    },
    { type: "Visit", id: visitId },
  );

  revalidatePath("/todays-patients");
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function updateVisitAction(formData: FormData): Promise<void> {
  if (formData.has("doctorSection"))
    return markDoctorSectionDoneAction(formData);
  if (formData.get("visitIntent") === "complete")
    formData.set("status", VisitStatus.COMPLETED);
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");
  await runAction(
    formData,
    `/patients/${patientId}`,
    "Patient Records",
    "Update visit",
    async () => {
      const user = await requireRole([
        UserRole.ADMIN,
        UserRole.DOCTOR,
        UserRole.NURSE,
        UserRole.DOCTOR_NURSE,
      ]);
      const before = await ensureOpenVisitForPatient(
        prisma,
        patientId,
        visitId,
        { allowQueued: true },
      );
      const submittedRequestTypes = selectedRequestTypes(formData);
      const autoLinkedRequestTypes = await prisma.visitRequest.findMany({
        where: {
          visitId,
          OR: [
            { type: RequestType.MEDICINES, visit: { medicines: { some: {} } } },
            { type: RequestType.REFERRAL, visit: { referrals: { some: {} } } },
            { type: RequestType.REFERRAL, requestedItem: { not: null } },
            {
              type: RequestType.VACCINATION,
              visit: { vaccinations: { some: {} } },
            },
            { type: RequestType.VACCINATION, requestedItem: { not: null } },
          ],
        },
        select: { type: true },
      });
      const requestTypes = [
        ...new Set([
          ...submittedRequestTypes,
          ...autoLinkedRequestTypes.map((request) => request.type),
        ]),
      ];
      if (!requestTypes.length) {
        throw new Error("Select at least one service requested.");
      }
      const statusValue = requiredString(formData, "status");
      const status = isVisitStatus(statusValue)
        ? statusValue
        : VisitStatus.QUEUED;
      if (status === VisitStatus.CANCELLED) throw new Error("Use Cancel visit with a reason, or cancel the individual service.");
      const nurseOnDuty =
        user.role === UserRole.DOCTOR || user.role === UserRole.ADMIN
          ? before.nurseOnDuty
          : user.name;
      if (status === VisitStatus.FOR_FOLLOW_UP)
        await requireNoPendingMedicineDecision(prisma, visitId);
      if (status === VisitStatus.COMPLETED)
        await requireVisitReadyForCompletion(prisma, visitId);

      const visit = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR UPDATE`;
        const current = await ensureOpenVisitForPatient(
          tx,
          patientId,
          visitId,
          { allowQueued: true },
        );
        const previousServices = await tx.visitRequest.findMany({ where: { visitId }, select: { type: true } });
        if (status === VisitStatus.COMPLETED) await requireVisitReadyForCompletion(tx, visitId);
        if (formData.has("visitVersion") && requiredString(formData, "visitVersion") !== current.updatedAt.toISOString()) {
          throw new Error("This visit changed while you were editing. Refresh and review the latest record before saving.");
        }
        await requireAvailableServices(user.clinicId, requestTypes, previousServices.map(r => r.type));
        if (previousServices.some(r => !requestTypes.includes(r.type))) throw new Error("Use Admin Record Management to remove a recorded service with a reason.");
        const fields = buildVisitFields(formData, user.role, current);
        const diagnosis = await syncVisitDiagnoses(tx, user, visitId, formData);
        if (diagnosis !== undefined) {
          fields.diagnosis = diagnosis;
          fields.diagnosesStructured = true;
        }
        if (
          current.status === VisitStatus.QUEUED &&
          status !== VisitStatus.QUEUED
        ) {
          requireVital({ ...current, ...fields });
          if (
            !String(
              fields.chiefComplaint ?? current.chiefComplaint ?? "",
            ).trim()
          )
            throw new Error(
              "Select the chief complaint before starting the visit.",
            );
        }
        const section = optionalString(formData, "completionSection");
        if (section) {
          if (current.status === VisitStatus.QUEUED)
            throw new Error(
              "Start the visit before marking a doctor section done.",
            );
          if (user.role !== UserRole.ADMIN && user.role !== UserRole.DOCTOR)
            throw new Error("Only doctors can mark clinical sections done.");
          if (section !== "progressNotes" && section !== "treatmentPlan")
            throw new Error("Invalid section.");
          if (!String(formData.get(section) ?? current[section] ?? "").trim())
            throw new Error(
              "Enter the section details before marking it done.",
            );
          const doneField =
            section === "progressNotes"
              ? "progressNotesDoneAt"
              : "treatmentDoneAt";
          fields[doneField] =
            fields[doneField] === null || !current[doneField]
              ? new Date()
              : current[doneField];
        }
        if (formData.get("intakeReady") === "true") {
          if (
            status !== VisitStatus.IN_PROGRESS &&
            status !== VisitStatus.FOR_FOLLOW_UP
          )
            throw new Error(
              "Select an active visit status before notifying the doctor.",
            );
          if (
            ![UserRole.ADMIN, UserRole.NURSE, UserRole.DOCTOR_NURSE].includes(
              user.role as "ADMIN" | "NURSE" | "DOCTOR_NURSE",
            )
          )
            throw new Error("Only nursing staff can notify the doctor.");
          requireVital({ ...current, ...fields });
          if (
            !String(
              fields.chiefComplaint ?? current.chiefComplaint ?? "",
            ).trim()
          )
            throw new Error(
              "Enter the chief complaint before notifying the doctor.",
            );
          fields.readyForDoctorAt =
            fields.readyForDoctorAt === null || !current.readyForDoctorAt
              ? new Date()
              : current.readyForDoctorAt;
        }
        const updatedVisit = await tx.visit.update({
          where: { id: visitId },
          data: {
            ...fields,
            nurseOnDuty,
            status,
            timeOut:
              status === VisitStatus.COMPLETED
                ? new Date()
                : null,
          },
          include: {
            patient: true,
          },
        });

        await tx.visitRequest.deleteMany({
          where: { visitId, type: { notIn: requestTypes } },
        });
        const existingRequests = await tx.visitRequest.findMany({
          where: { visitId, type: { in: requestTypes } },
          select: { type: true },
        });
        const existingTypes = new Set(
          existingRequests.map((request) => request.type),
        );
        const missingTypes = requestTypes.filter(
          (type) => !existingTypes.has(type),
        );
        for (const type of missingTypes) await tx.visitRequest.upsert({ where: { visitId_type: { visitId, type } }, update: { deletedAt: null }, create: { visitId, type } });

        await tx.formDraft.updateMany({
          where: { userId: user.id, visitId, key: "visit" },
          data: { values: {} },
        });
        return updatedVisit;
      });

      await writeActivityLog({
        clinicId: visit.patient.clinicId,
        module: "Patient Records",
        action: "Update visit",
        entityType: "Visit",
        entityId: visit.id,
        description: `Updated visit for ${visit.patient.lastName}, ${visit.patient.firstName}.`,
        metadata: {
          status,
          changes: Object.fromEntries(
            ([...visitFields, "customerType"] as const)
              .filter((field) => before[field] !== visit[field])
              .map((field) => [
                field,
                { before: before[field], after: visit[field] },
              ]),
          ),
        },
      });
    },
    { type: "Visit", id: visitId },
  );

  revalidatePath("/todays-patients");
  revalidatePath("/follow-ups");
  revalidatePath("/vaccination");
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function autosaveVisitDraftAction(formData: FormData) {
  formData.set("draftKey", "visit");
  return saveFormDraftAction(formData);
}

function buildVisitFields(
  formData: FormData,
  role: UserRole,
  current: { doctorLockedFields: Prisma.JsonValue; [key: string]: unknown },
) {
  const locks = Array.isArray(current.doctorLockedFields)
    ? current.doctorLockedFields.filter(
        (v): v is string => typeof v === "string",
      )
    : [];
  const data: Prisma.VisitUpdateInput = {};
  if (formData.has("visitCustomerType"))
    data.customerType = parseVisitCustomerType(formData.get("visitCustomerType"));
  for (const field of visitFields) {
    if (!formData.has(field)) continue;
    const value = optionalString(formData, field);
    if (!canEditVisitField(role, field, locks)) {
      if (value !== (current[field] ?? null))
        throw new Error(
          "This field is owned by the doctor and cannot be edited by nursing staff.",
        );
      continue;
    }
    data[field] = value;
    if ((field === "chiefComplaint" || field === "intakeNotes" || vitalFields.includes(field as typeof vitalFields[number])) && value !== (current[field] ?? null)) data.readyForDoctorAt = null;
    if (
      role === UserRole.DOCTOR &&
      value !== (current[field] ?? null) &&
      !locks.includes(field)
    )
      locks.push(field);
    if (value !== (current[field] ?? null)) {
      if (field === "progressNotes") data.progressNotesDoneAt = null;
      if (field === "treatmentPlan") data.treatmentDoneAt = null;
    }
  }
  if (role === UserRole.DOCTOR) data.doctorLockedFields = locks;
  return data;
}

async function syncVisitDiagnoses(tx: Prisma.TransactionClient, user: { role: UserRole; clinicId: string }, visitId: string, formData: FormData) {
  if (!formData.has("diagnosisSelections")) return undefined;
  if (user.role !== UserRole.ADMIN && user.role !== UserRole.DOCTOR) throw new Error("Only doctors can change diagnoses.");
  const selected = parseDiagnosisSelections(requiredString(formData, "diagnosisSelections"));
  const previous = await tx.visitDiagnosis.findMany({ where: { visitId } });
  const catalog = await tx.diseaseCatalog.findMany({ where: { clinicId: user.clinicId, id: { in: selected.map(s => s.diseaseId) } } });
  const records = selected.map(entry => {
    const disease = catalog.find(d => d.id === entry.diseaseId);
    const existing = previous.find(d => d.diseaseId === entry.diseaseId);
    if (!disease || (!disease.isActive && !existing)) throw new Error("A selected disease is unavailable. Refresh the master list.");
    return { visitId, diseaseId: disease.id, diseaseName: existing?.diseaseName ?? disease.name, status: entry.status };
  });
  await tx.visitDiagnosis.deleteMany({ where: { visitId } });
  if (records.length) await tx.visitDiagnosis.createMany({ data: records });
  return [optionalString(formData, "diagnosisNotes"), ...records.map(r => diagnosisStatusLabels[r.status] + ": " + r.diseaseName)].filter(Boolean).join("; ") || null;
}

export async function saveFormDraftAction(formData: FormData) {
  try {
    await assertValidCsrfToken(formData);
    const user = await requireRole([
      UserRole.ADMIN,
      UserRole.DOCTOR,
      UserRole.NURSE,
      UserRole.DOCTOR_NURSE,
      UserRole.RECORDS,
    ]);
    const visitId = requiredString(formData, "visitId");
    const patientId = requiredString(formData, "patientId");
    const visit = await ensureOpenVisitForPatient(prisma, patientId, visitId, {
      allowQueued: true,
    });
    const key = requiredString(formData, "draftKey");
    if (
      ![
        "visit",
        "medicine",
        "referral",
        "vaccine-request",
        "vaccination",
        "survey",
      ].includes(key) &&
      !/^labs:(CLINICAL_CHEMISTRY|URINALYSIS|HEMATOLOGY):[a-zA-Z0-9-]+$/.test(
        key,
      )
    )
      throw new Error("Invalid draft.");
    const values: Record<string, string[]> =
      key === "visit" ? { requestTypes: [] } : {};
    for (const [field, value] of formData.entries()) {
      if (
        ["patientId", "visitId", "draftKey", "csrfToken"].includes(field) ||
        field.startsWith("$") ||
        typeof value !== "string"
      )
        continue;
      if (key === "visit" && field === "diagnosisSelections" && user.role !== UserRole.ADMIN && user.role !== UserRole.DOCTOR) continue;
      if (
        key === "visit" &&
        visitFields.includes(field as (typeof visitFields)[number]) &&
        !canEditVisitField(
          user.role,
          field,
          Array.isArray(visit.doctorLockedFields)
            ? (visit.doctorLockedFields as string[])
            : [],
        )
      )
        continue;
      (values[field] ??= []).push(value);
    }
    await prisma.formDraft.upsert({
      where: { userId_visitId_key: { userId: user.id, visitId, key } },
      create: { userId: user.id, visitId, key, values },
      update: { values },
    });
    return { ok: true as const };
  } catch {
    return { ok: false as const };
  }
}

export async function markDoctorSectionDoneAction(formData: FormData): Promise<void> {
  formData.set("completionSection", requiredString(formData, "doctorSection"));
  formData.delete("doctorSection");
  return updateVisitAction(formData);
}

export async function notifyDoctorAction(formData: FormData) {
  formData.set("intakeReady", "true");
  return updateVisitAction(formData);
}

export async function addDiseaseAction(formData: FormData) {
  await runAction(formData, "/settings?tab=diseases", "Disease Master List", "Add disease", async () => {
    const user = await requireRole([UserRole.ADMIN]);
    const name = requiredString(formData, "name").replace(/\s+/g, " ");
    if (name.length > 180) throw new Error("Disease name must be at most 180 characters.");
    const existing = await prisma.diseaseCatalog.findFirst({ where: { clinicId: user.clinicId, name: { equals: name, mode: "insensitive" } } });
    if (existing?.isActive) throw new Error("This disease is already in the master list.");
    if (existing) await prisma.diseaseCatalog.update({ where: { id: existing.id }, data: { isActive: true } });
    else await prisma.diseaseCatalog.create({ data: { clinicId: user.clinicId, name } });
    await writeActivityLog({ clinicId: user.clinicId, module: "Disease Master List", action: "Add disease", description: "Added disease: " + name });
  });
  revalidatePath("/settings"); redirect("/settings?tab=diseases");
}

export async function deleteDiseaseAction(formData: FormData) {
  await runAction(formData, "/settings?tab=diseases", "Disease Master List", "Delete disease", async () => {
    const user = await requireRole([UserRole.ADMIN]);
    const id = requiredString(formData, "diseaseId");
    const disease = await prisma.diseaseCatalog.findFirst({ where: { id, clinicId: user.clinicId, isActive: true } });
    if (!disease) throw new Error("Disease not found.");
    await prisma.diseaseCatalog.update({ where: { id }, data: { isActive: false } });
    await writeActivityLog({ clinicId: user.clinicId, module: "Disease Master List", action: "Delete disease", entityType: "DiseaseCatalog", entityId: id, description: "Removed disease from selection: " + disease.name });
  });
  revalidatePath("/settings"); redirect("/settings?tab=diseases");
}

export async function deleteAppointmentAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");
  await runAction(
    formData,
    `/patients/${patientId}`,
    "Patient Records",
    "Delete appointment",
    async () => {
      const user = await requireRole([UserRole.ADMIN]);
      const reason = requiredString(formData,"reason");
      if (formData.get("acknowledge") !== "true") throw new Error("Confirm the appointment deletion first.");
      const current = await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR UPDATE`;
        const visit = await getVisitForPatient(tx, patientId, visitId);
        if (visit.status !== VisitStatus.QUEUED && visit.status !== VisitStatus.CANCELLED) throw new Error("Only queued or cancelled appointments can be deleted. Clinical visits must remain in patient history.");
        await tx.visit.update({ where: { id: visitId }, data: { deletedAt: new Date() } });
        await tx.activityLog.create({ data: { clinicId:user.clinicId,userId:user.id,module:"Record Management",action:"Archive / void record",entityType:"Visit",entityId:visitId,description:`Deleted appointment: ${reason}`,metadata:JSON.parse(JSON.stringify({reason,before:visit})) } });
        return visit;
      });
      await writeActivityLog({
        clinicId: user.clinicId,
        module: "Patient Records",
        action: "Delete appointment",
        entityType: "Visit",
        entityId: visitId,
        description: `Deleted appointment for ${current.patient.lastName}, ${current.patient.firstName}; retained for recovery.`,
      });
    },
    { type: "Visit", id: visitId },
  );
  revalidatePath("/todays-patients");
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function updateUserRoleAction(formData: FormData) {
  await runAction(
    formData,
    "/accounts",
    "Accounts",
    "Change role",
    async () => {
      const admin = await requireRole([UserRole.ADMIN]);
      const userId = requiredString(formData, "userId");
      const role = requiredString(formData, "role");
      if (!isUserRole(role) || role === UserRole.DOCTOR_NURSE)
        throw new Error("Select a valid role.");
      if (userId === admin.id && role !== UserRole.ADMIN)
        throw new Error("You cannot remove your own admin access.");
      const before = await prisma.user.findFirst({
        where: { id: userId, clinicId: admin.clinicId },
      });
      if (!before) throw new Error("Account not found.");
      await prisma.user.update({
        where: { id: userId },
        data: { role, sessionVersion: { increment: 1 } },
      });
      await writeActivityLog({
        clinicId: admin.clinicId,
        module: "Accounts",
        action: "Change role",
        entityType: "User",
        entityId: userId,
        description: `Changed ${before.name}'s role from ${before.role} to ${role}.`,
      });
    },
  );
  revalidatePath("/accounts");
  redirect("/accounts");
}

export async function completeVisitAction(formData: FormData) {
  formData.set("status", VisitStatus.COMPLETED);
  return updateVisitAction(formData);
}

export async function updateVisitStatusAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");

  await runAction(
    formData,
    `/patients/${patientId}`,
    "Patient Records",
    "Update visit status",
    async () => {
      const user = await requireRole([
        UserRole.ADMIN,
        UserRole.DOCTOR,
        UserRole.NURSE,
        UserRole.DOCTOR_NURSE,
      ]);
      const statusValue = requiredString(formData, "status");
      const status = isVisitStatus(statusValue)
        ? statusValue
        : VisitStatus.QUEUED;
      await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR UPDATE`;
      const currentVisit = await getVisitForPatient(tx, patientId, visitId);
      if (status === VisitStatus.CANCELLED) throw new Error("Use Cancel visit with a reason, or cancel the individual service.");
      if (isClosedVisitStatus(currentVisit.status)) {
        throw new Error("This visit is already closed.");
      }
      if (status === VisitStatus.FOR_FOLLOW_UP)
        await requireNoPendingMedicineDecision(tx, visitId);
      if (status === VisitStatus.COMPLETED)
        await requireVisitReadyForCompletion(tx, visitId);
      if (
        currentVisit.status === VisitStatus.QUEUED &&
        status !== VisitStatus.QUEUED
      ) {
        requireVital(currentVisit);
        if (!currentVisit.chiefComplaint?.trim())
          throw new Error(
            "Save the chief complaint before starting the visit.",
          );
      }
      const nurseOnDuty =
        status === VisitStatus.IN_PROGRESS &&
        user.role !== UserRole.DOCTOR &&
        user.role !== UserRole.ADMIN
          ? user.name
          : currentVisit.nurseOnDuty;

      const visit = await tx.visit.update({
        where: { id: visitId },
        data: {
          status,
          nurseOnDuty,
          timeOut:
            status === VisitStatus.COMPLETED
              ? new Date()
              : null,
        },
        include: {
          patient: true,
        },
      });

      await tx.activityLog.create({ data: {
        clinicId: visit.patient.clinicId,
        userId: user.id,
        module: "Patient Records",
        action: "Update visit status",
        entityType: "Visit",
        entityId: visit.id,
        description: `Changed visit status for ${visit.patient.lastName}, ${visit.patient.firstName}.`,
        metadata: {
          changes: {
            status: {
              before: currentVisit.status,
              after: status,
            },
          },
        },
      } });
      });
    },
    { type: "Visit", id: visitId },
  );

  revalidatePath("/todays-patients");
  revalidatePath("/follow-ups");
  revalidatePath("/vaccination");
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function cancelQueuedVisitAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");
  const redirectTo = "/todays-patients";
  await runAction(formData, redirectTo, "Patient Records", "Cancel entire visit", async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.DOCTOR]);
    await cancelVisitService(user, { patientId, visitId, reason: requiredString(formData, "reason"), entireVisit: true });
  }, { type: "Visit", id: visitId });
  revalidatePath("/todays-patients"); revalidatePath("/patients"); revalidatePath("/item-requests"); revalidatePath("/reports", "layout");
  redirect(appendActionFeedback(redirectTo, "message", "Visit cancellation recorded."));
}

export async function createInventoryItemAction(formData: FormData) {
  await runAction(formData, "/inventory", "Inventory", "Create item", async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.PHARMACIST, UserRole.SUPPLY_OFFICER]);
    const clinic = await prisma.clinic.findUniqueOrThrow({ where: { id: user.clinicId } });
    const categoryValue = requiredString(formData, "category");
    const category = isInventoryCategory(categoryValue) ? categoryValue : InventoryCategory.SUPPLY;
    const stock = Number(formData.get("stock") ?? 0);
    const boxStock = Number(formData.get("boxStock") ?? 0);
    const stockEntryType = String(formData.get("stockEntryType") ?? "ENCODED_EXISTING");
    const openingReason = stockEntryType === "RECEIVED" ? "Manual stock addition" : "Existing stock encoded";
    const reorderLevel = Number(formData.get("reorderLevel") ?? 5);
    const pcsPerBoxRaw = optionalString(formData, "pcsPerBox");
    const pcsPerBox = pcsPerBoxRaw ? Number(pcsPerBoxRaw) : null;
    const equipmentLike = category === InventoryCategory.EQUIPMENT || category === InventoryCategory.AMBULANCE_SUPPLY;
    const physicalCountRaw = optionalString(formData, "physicalCount");
    const functionalCountRaw = optionalString(formData, "functionalCount");
    const physicalCount = equipmentLike ? Number(physicalCountRaw ?? stock) : null;
    const functionalCount = equipmentLike ? Number(functionalCountRaw ?? physicalCount) : null;
    const initialStock = equipmentLike ? physicalCount! : stock;
    if (![stock, boxStock, reorderLevel].every((value) => Number.isInteger(value) && value >= 0) || (pcsPerBox !== null && (!Number.isInteger(pcsPerBox) || pcsPerBox <= 0))) {
      throw new Error("Stock, threshold, and pieces per box must be valid whole numbers.");
    }
    if (equipmentLike && (!Number.isInteger(physicalCount) || !Number.isInteger(functionalCount) || physicalCount! < 0 || functionalCount! < 0 || functionalCount! > physicalCount!)) {
      throw new Error("Functional units must be between zero and the physical count.");
    }
    const name = requiredString(formData, "name");
    const dosage = optionalString(formData, "dosage");
    const brandName = optionalString(formData, "brandName");
    const classification = optionalString(formData, "classification");
    const expirationValue = optionalString(formData, "expirationDate");
    if ((category === InventoryCategory.MEDICINE || category === InventoryCategory.VACCINE) && !expirationValue) {
      throw new Error("Expiration date is required for medicines and vaccines.");
    }
    const expirationDate = expirationValue ? parseDate(expirationValue) : null;
    const itemCode = optionalString(formData, "itemCode");
    const itemDescription = category === InventoryCategory.OFFICE_SUPPLY ? optionalString(formData, "itemDescription") : null;
    const remarks = optionalString(formData, "remarks");
    const location = optionalString(formData, "location");
    const batchKey = [category, itemCode, name, dosage, brandName, classification, expirationValue]
      .map((value) => (value ?? "").trim().toLowerCase().replace(/\s+/g, " "))
      .join("|");
    const existingBatch = await prisma.inventoryItem.findUnique({
      where: { clinicId_batchKey: { clinicId: clinic.id, batchKey } },
      select: { id: true },
    });
    if (existingBatch) {
      throw new Error("This inventory item already exists. Open its existing record instead.");
    }

    const item = await prisma.$transaction(async (tx) => {
      const createdItem = await tx.inventoryItem.create({
        data: {
          clinicId: clinic.id,
          name,
          itemCode,
          itemDescription,
          dosage,
          brandName,
          classification,
          remarks,
          location,
          pcsPerBox,
          expirationDate,
          batchKey,
          category,
          stock: initialStock,
          boxStock,
          physicalCount,
          functionalCount,
          unit: requiredString(formData, "unit"),
          reorderLevel,
        },
      });

      if (initialStock > 0 || boxStock > 0) {
        await tx.inventoryMovement.create({
          data: {
            inventoryItemId: createdItem.id,
            quantityChange: initialStock,
            boxQuantityChange: boxStock,
            physicalCount,
            functionalCount,
            reason: openingReason,
          },
        });
      }

      return createdItem;
    });

    await writeActivityLog({
      clinicId: clinic.id,
      module: "Inventory",
      action: "Create item",
      entityType: "InventoryItem",
      entityId: item.id,
      description: `Created inventory item ${item.name}.`,
      metadata: { stock, category },
    });
  });

  revalidatePath("/inventory");
  redirect("/inventory");
}

export async function requestMedicineAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");
  await runAction(
    formData,
    `/patients/${patientId}`,
    "Medicines",
    "Request medicine",
    async () => {
      const user = await requireRole([
        UserRole.ADMIN,
        UserRole.DOCTOR,
        UserRole.NURSE,
        UserRole.DOCTOR_NURSE,
      ]);
      const visit = await ensureOpenVisitForPatient(
        prisma,
        patientId,
        visitId,
        { allowQueued: false },
      );
      await requireServiceForVisit(user.clinicId, visitId, RequestType.MEDICINES);
      const lineKeys = [
        ...new Set(
          [...formData.keys()]
            .filter((key) => /^line:\d+:inventoryItemId$/.test(key))
            .map((key) => key.split(":")[1]),
        ),
      ];
      if (lineKeys.length > 30)
        throw new Error("Request up to 30 medicines at a time.");
      const lines = lineKeys.length
        ? lineKeys.map((key) => {
            const line = new FormData();
            for (const [name, value] of formData.entries())
              if (name.startsWith(`line:${key}:`))
                line.set(name.slice(`line:${key}:`.length), value);
            return line;
          })
        : [formData];
      await prisma.$transaction(async (tx) => {
        const lockedVisit = await requireActiveMedicineVisit(tx, visitId, user.clinicId);
        if (!lockedVisit || lockedVisit.patientId !== patientId) throw new Error("The selected visit was not found for this patient.");
        if (lockedVisit.status === VisitStatus.QUEUED) throw new Error("Start the visit before adding this record.");
        for (const line of lines) {
          const inventoryItemId = requiredString(line, "inventoryItemId");
          const item = await tx.inventoryItem.findUnique({
            where: { id: inventoryItemId },
          });
          if (
            !item ||
            item.clinicId !== visit.patient.clinicId ||
            item.category !== InventoryCategory.MEDICINE ||
            !item.isRequestable ||
            item.stock <= 0 ||
            (item.expirationDate &&
              formatDateKey(item.expirationDate) < formatDateKey(new Date()))
          )
            throw new Error(
              "A selected batch is hidden, expired, or unavailable. Refresh the medicine list.",
            );
          const quantity = Number(line.get("quantity"));
          if (!Number.isInteger(quantity) || quantity <= 0)
            throw new Error("Quantity must be a positive whole number.");
          const schedule = parseMedicineSchedule(line);
          const request = await tx.medicineRequest.create({
            data: {
              visitId,
              inventoryItemId,
              requestedByUserId: user.id,
              itemName: item.name,
              quantity,
              frequency: schedule.frequency,
              duration: schedule.duration,
              remarks: optionalString(line, "remarks"),
              status: "REQUESTED",
            },
          });
          await tx.activityLog.create({
            data: {
              clinicId: user.clinicId,
              userId: user.id,
              module: "Medicines",
              action: "Request medicine",
              entityType: "MedicineRequest",
              entityId: request.id,
              description: `Requested ${quantity} ${item.name}.`,
              metadata: { visitId, inventoryItemId, quantity },
            },
          });
        }
        await tx.visitRequest.upsert({
          where: { visitId_type: { visitId, type: RequestType.MEDICINES } },
          update: { deletedAt: null },
          create: { visitId, type: RequestType.MEDICINES },
        });
        await tx.formDraft.updateMany({
          where: { userId: user.id, visitId, key: "medicine" },
          data: { values: {} },
        });
      });
    },
    { type: "Visit", id: visitId },
  );

  revalidatePath("/inventory");
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function createItemRequestAction(formData: FormData) {
  await runAction(
    formData,
    "/item-requests?view=my",
    "Medicines",
    "Request inventory item",
    async () => {
      const user = await requireRole([
        UserRole.ADMIN,
        UserRole.DOCTOR,
        UserRole.NURSE,
        UserRole.DOCTOR_NURSE,
        UserRole.PHARMACIST,
        UserRole.SUPPLY_OFFICER,
      ]);
      await createPersonalItemRequests(user, formData);
    },
  );

  revalidatePath("/item-requests");
  redirect("/item-requests?view=my");
}

export async function dispenseMedicineAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const medicineRequestId = requiredString(formData, "medicineRequestId");
  await runAction(formData, `/patients/${patientId}`, "Medicines", "Dispense medicine", async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.PHARMACIST, UserRole.SUPPLY_OFFICER]);
    const releasedBy = optionalString(formData, "releasedBy") ?? "Clinic staff";

    const medicineRequest = await prisma.$transaction(async (tx) => {
      const initialRequest = await getMedicineRequestForPatient(tx, patientId, medicineRequestId);
      const request = await getLockedMedicineRequest(tx, initialRequest, user.clinicId);
      if (request.status !== "APPROVED") {
        throw new Error("Approve this medicine request before release.");
      }
      if (!request.visit) {
        throw new Error("This medicine request is not linked to a patient visit.");
      }
      if (request.visit.patient.clinicId !== user.clinicId) {
        throw new Error("Approve this medicine request before release.");
      }
      if (isClosedVisitStatus(request.visit.status)) {
        throw new Error("This visit is already closed.");
      }

      const item = request.inventoryItemId
        ? await tx.inventoryItem.findUnique({ where: { id: request.inventoryItemId } })
        : await tx.inventoryItem.findFirst({
            where: { clinicId: request.visit.patient.clinicId, name: request.itemName },
            orderBy: [{ expirationDate: "asc" }, { createdAt: "asc" }],
          });

      if (!item) {
        throw new Error("Matching inventory item not found.");
      }

      if (item.stock < request.quantity) {
        throw new Error("Insufficient stock for this request.");
      }
      const existingRelease = await tx.inventoryMovement.findFirst({
        where: { medicineRequestId: request.id, quantityChange: { lt: 0 } },
        select: { id: true },
      });
      if (existingRelease) {
        return tx.medicineRequest.update({
          where: { id: request.id },
          data: {
            status: "RELEASED",
            releasedBy,
            releasedAt: request.releasedAt ?? new Date(),
          },
          include: {
            visit: {
              include: {
                patient: true,
              },
            },
          },
        });
      }

      const releasedAt = new Date();
      const claimed = await tx.medicineRequest.updateMany({
        where: { id: request.id, status: "APPROVED" },
        data: { status: "RELEASED", releasedBy, releasedAt },
      });
      if (claimed.count !== 1) {
        throw new Error("This medicine request is no longer approved for release.");
      }

      const stockUpdate = await tx.inventoryItem.updateMany({
        where: { id: item.id, stock: { gte: request.quantity } },
        data: { stock: { decrement: request.quantity } },
      });
      if (stockUpdate.count !== 1) {
        throw new Error("Insufficient stock for this request.");
      }

      await tx.inventoryMovement.create({
        data: {
          inventoryItemId: item.id,
          medicineRequestId: request.id,
          quantityChange: -request.quantity,
          reason: `Medicine release for visit ${request.visitId}`,
        },
      });

      return tx.medicineRequest.findUniqueOrThrow({
        where: { id: request.id },
        include: {
          visit: {
            include: {
              patient: true,
            },
          },
        },
      });
    });

    await writeActivityLog({
      clinicId: medicineRequest.visit?.patient.clinicId,
      userId: user.id,
      module: "Medicines",
      action: "Release medicine",
      entityType: "MedicineRequest",
      entityId: medicineRequest.id,
      description: `Released ${medicineRequest.quantity} ${medicineRequest.itemName}.`,
      metadata: { releasedBy },
    });
  }, { type: "MedicineRequest", id: medicineRequestId });

  revalidatePath("/inventory");
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function scheduleFollowUpAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");
  await runAction(formData, `/patients/${patientId}`, "Follow-ups", "Schedule follow-up", async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.DOCTOR, UserRole.NURSE, UserRole.DOCTOR_NURSE]);
    const scheduledFor = followUpDate(requiredString(formData, "scheduledFor"));
    const remarks = optionalString(formData, "remarks");
    const assignedNurseId = optionalString(formData, "assignedNurseId");
    const monitoringRemarks = optionalString(formData, "monitoringRemarks");
    if (remarks && remarks.length > 1000) throw new Error("Follow-up remarks must be 1,000 characters or fewer.");
    if (monitoringRemarks && monitoringRemarks.length > 1000) throw new Error("Monitoring remarks must be 1,000 characters or fewer.");
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR UPDATE`;
      await ensureOpenVisitForPatient(tx, patientId, visitId, { allowQueued: false });
      await requireNoPendingMedicineDecision(tx, visitId);
      await requireFollowUpNurse(tx, user.clinicId, assignedNurseId);
      const createdFollowUp = await tx.followUp.create({
        data: { visitId, scheduledFor, remarks, assignedNurseId, monitoringRemarks },
        include: { visit: { include: { patient: true } } },
      });
      await tx.visit.update({ where: { id: visitId }, data: { status: VisitStatus.FOR_FOLLOW_UP } });
      await tx.activityLog.create({ data: {
        clinicId: createdFollowUp.visit.patient.clinicId,
        userId: user.id,
        module: "Follow-ups",
        action: "Schedule follow-up",
        entityType: "FollowUp",
        entityId: createdFollowUp.id,
        description: `Scheduled follow-up for ${createdFollowUp.visit.patient.lastName}, ${createdFollowUp.visit.patient.firstName}.`,
        metadata: { scheduledFor: scheduledFor.toISOString(), remarks: remarks ?? null, assignedNurseId, monitoringRemarks },
      } });
    });
  }, { type: "Visit", id: visitId });
  revalidatePath("/follow-ups");
  revalidatePath(`/patients/${patientId}`);
  revalidatePath("/patients");
  revalidatePath("/todays-patients");
  revalidatePath("/activity-logs");
  redirect(`/patients/${patientId}`);
}

export async function receiveMedicineAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const medicineRequestId = requiredString(formData, "medicineRequestId");
  await runAction(formData, `/patients/${patientId}`, "Medicines", "Receive medicine", async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.DOCTOR, UserRole.NURSE, UserRole.DOCTOR_NURSE]);
    const receivedBy = optionalString(formData, "receivedBy") ?? "Patient";
    const medicineRequest = await prisma.$transaction(async (tx) => {
      const initialRequest = await getMedicineRequestForPatient(tx, patientId, medicineRequestId);
      const request = await getLockedMedicineRequest(tx, initialRequest, user.clinicId);
      if (request.status === "RECEIVED") return request;
      if (request.status !== "RELEASED") {
        throw new Error("Medicine must be released before it can be received.");
      }
      return tx.medicineRequest.update({
        where: { id: request.id },
        data: {
          status: "RECEIVED",
          receivedBy,
          receivedAt: new Date(),
        },
        include: { visit: { include: { patient: true } } },
      });
    });

    await writeActivityLog({
      clinicId: medicineRequest.visit?.patient.clinicId,
      userId: user.id,
      module: "Medicines",
      action: "Receive medicine",
      entityType: "MedicineRequest",
      entityId: medicineRequest.id,
      description: `Recorded receipt for ${medicineRequest.itemName}.`,
      metadata: { receivedBy },
    });
  }, { type: "MedicineRequest", id: medicineRequestId });

  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function saveLabResultAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");
  const labResultId = optionalString(formData, "labResultId");
  const type = getLabResultType(optionalString(formData, "type"));
  if (!type) throw new Error("Select a valid laboratory result type.");

  await runAction(formData, `/patients/${patientId}`, "Laboratory Results", labResultId ? "Update lab result" : "Create lab result", async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.DOCTOR, UserRole.NURSE, UserRole.DOCTOR_NURSE]);
    const visit = await getVisitForPatient(prisma, patientId, visitId);
    if (isClosedVisitStatus(visit.status)) throw new Error("This visit is already closed.");
    if (visit.patient.clinicId !== user.clinicId) throw new Error("The selected visit was not found for this patient.");
    const dateReceivedValue = optionalString(formData, "dateReceived");
    const dateReleasedValue = optionalString(formData, "dateReleased");
    const allowedKeys = new Set(getLabFieldKeys(type));
    const values = [...formData.entries()]
      .filter(([key, value]) => key.startsWith("labValue:") && String(value).trim())
      .map(([key, value]) => ({ fieldKey: key.replace("labValue:", ""), result: String(value).trim() }))
      .filter((value) => allowedKeys.has(value.fieldKey));

    const labResult = await prisma.$transaction(async (tx) => {
      await requireActiveServiceVisit(tx, visitId, user.clinicId, RequestType.CONSULTATION);
      const result = labResultId
        ? await tx.labResult.update({
            where: { id: labResultId },
            data: {
              dateReceived: dateReceivedValue ? parseDate(dateReceivedValue) : null,
              dateReleased: dateReleasedValue ? parseDate(dateReleasedValue) : null,
              laboratoryHospital: optionalString(formData, "laboratoryHospital"),
            },
          })
        : await tx.labResult.create({
            data: {
              visitId,
              type,
              dateReceived: dateReceivedValue ? parseDate(dateReceivedValue) : null,
              dateReleased: dateReleasedValue ? parseDate(dateReleasedValue) : null,
              laboratoryHospital: optionalString(formData, "laboratoryHospital"),
            },
          });
      if (result.visitId !== visitId || result.type !== type) throw new Error("The selected laboratory result was not found.");
      await tx.labResultValue.deleteMany({ where: { labResultId: result.id, fieldKey: { notIn: values.map((value) => value.fieldKey) } } });
      for (const value of values) {
        await tx.labResultValue.upsert({
          where: { labResultId_fieldKey: { labResultId: result.id, fieldKey: value.fieldKey } },
          update: { result: value.result },
          create: { labResultId: result.id, fieldKey: value.fieldKey, result: value.result },
        });
      }
      return result;
    });

    await writeActivityLog({
      clinicId: visit.patient.clinicId,
      userId: user.id,
      module: "Laboratory Results",
      action: labResultId ? "Update lab result" : "Create lab result",
      entityType: "LabResult",
      entityId: labResult.id,
      description: `${labResultId ? "Updated" : "Created"} ${labTypeLabels[type]} result.`,
    });
  }, { type: "LabResult", id: labResultId });

  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function scheduleReferralAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");
  await runAction(formData, `/patients/${patientId}`, "Referrals", "Schedule referral", async () => {
    await requireRole([UserRole.ADMIN, UserRole.DOCTOR, UserRole.NURSE, UserRole.DOCTOR_NURSE]);
    await ensureOpenVisitForPatient(prisma, patientId, visitId, { allowQueued: false });
    const serviceUser = await getCurrentUser();
    await requireServiceForVisit(serviceUser!.clinicId, visitId, RequestType.REFERRAL);
    const scheduledFor = parseDate(requiredString(formData, "scheduledFor"));

    const referral = await prisma.$transaction(async (tx) => {
      await requireActiveServiceVisit(tx, visitId, serviceUser!.clinicId, RequestType.REFERRAL);
      const createdReferral = await tx.referral.create({
        data: {
          visitId,
          medicalHistory: optionalString(formData, "medicalHistory"),
          reasonForReferral: requiredString(formData, "reasonForReferral"),
          referredTo: requiredString(formData, "referredTo"),
          scheduledFor,
          remarks: optionalString(formData, "remarks"),
        },
        include: {
          visit: {
            include: {
              patient: true,
            },
          },
        },
      });

      await tx.visitRequest.upsert({
        where: { visitId_type: { visitId, type: RequestType.REFERRAL } },
        update: { remarks: optionalString(formData, "remarks") },
        create: {
          visitId,
          type: RequestType.REFERRAL,
          requestedItem: requiredString(formData, "referredTo"),
          remarks: optionalString(formData, "remarks"),
        },
      });

      return createdReferral;
    });

    await writeActivityLog({
      clinicId: referral.visit.patient.clinicId,
      module: "Referrals",
      action: "Schedule referral",
      entityType: "Referral",
      entityId: referral.id,
      description: `Scheduled referral for ${referral.visit.patient.lastName}, ${referral.visit.patient.firstName}.`,
      metadata: { scheduledFor: scheduledFor.toISOString() },
    });
  }, { type: "Visit", id: visitId });

  revalidatePath("/patients");
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function requestVaccineAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");
  await runAction(formData, `/patients/${patientId}`, "Vaccination", "Request vaccine", async () => {
    await requireRole([UserRole.ADMIN, UserRole.DOCTOR, UserRole.NURSE, UserRole.DOCTOR_NURSE]);
    await ensureOpenVisitForPatient(prisma, patientId, visitId, { allowQueued: false });
    const serviceUser = await getCurrentUser();
    await requireServiceForVisit(serviceUser!.clinicId, visitId, RequestType.VACCINATION);
    const vaccine = requiredString(formData, "vaccine");
    const remarks = optionalString(formData, "remarks");
    await prisma.$transaction(async (tx) => {
    await requireActiveServiceVisit(tx, visitId, serviceUser!.clinicId, RequestType.VACCINATION);
    await tx.visitRequest.upsert({
      where: { visitId_type: { visitId, type: RequestType.VACCINATION } },
      update: { requestedItem: vaccine, remarks, deletedAt: null },
      create: { visitId, type: RequestType.VACCINATION, requestedItem: vaccine, remarks },
    });
    });
  }, { type: "Visit", id: visitId });

  revalidatePath("/vaccination");
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function addVaccinationRecordAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");
  await runAction(formData, `/patients/${patientId}`, "Vaccination", "Add vaccination record", async () => {
    await requireRole([UserRole.ADMIN, UserRole.DOCTOR, UserRole.NURSE, UserRole.DOCTOR_NURSE]);
    await ensureOpenVisitForPatient(prisma, patientId, visitId, { allowQueued: false });
    const serviceUser = await getCurrentUser();
    await requireServiceForVisit(serviceUser!.clinicId, visitId, RequestType.VACCINATION);
    const vaccine = requiredString(formData, "vaccine");
    const doseSelection = optionalString(formData, "dose");
    const dose = doseSelection === "Other" ? requiredString(formData, "doseOther") : doseSelection;
    const nextDoseValue = optionalString(formData, "nextDose");

    const record = await prisma.$transaction(async (tx) => {
      await requireActiveServiceVisit(tx, visitId, serviceUser!.clinicId, RequestType.VACCINATION);
      const vaccinationRecord = await tx.vaccinationRecord.create({
        data: {
          visitId,
          vaccine,
          dose,
          givenBy: optionalString(formData, "givenBy"),
          administeredAt: optionalString(formData,"administeredAt") ? parseDate(requiredString(formData,"administeredAt")) : new Date(),
          nextDose: nextDoseValue ? parseDate(nextDoseValue) : null,
          remarks: optionalString(formData, "remarks"),
        },
        include: {
          visit: {
            include: {
              patient: true,
            },
          },
        },
      });

      const existingVaccinationRequest = await tx.visitRequest.findFirst({
        where: {
          visitId,
          type: RequestType.VACCINATION,
        },
      });

      if (!existingVaccinationRequest) await tx.visitRequest.upsert({ where: { visitId_type: { visitId, type: RequestType.VACCINATION } }, update: { deletedAt: null }, create: { visitId, type: RequestType.VACCINATION } });

      return vaccinationRecord;
    });

    await writeActivityLog({
      clinicId: record.visit.patient.clinicId,
      module: "Vaccination",
      action: "Add vaccination record",
      entityType: "VaccinationRecord",
      entityId: record.id,
      description: `Added ${vaccine} vaccination record.`,
      metadata: { dose, nextDose: record.nextDose?.toISOString() ?? null },
    });
  }, { type: "Visit", id: visitId });

  revalidatePath("/vaccination");
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function addInventoryQuantityAction(formData: FormData) {
  const itemId = requiredString(formData, "itemId");
  const quantity = requiredPositiveInteger(formData, "quantity", "Quantity");
  await runAction(formData, "/inventory", "Inventory", "Add quantity", async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.PHARMACIST, UserRole.SUPPLY_OFFICER]);
    const stockEntryType = String(formData.get("stockEntryType") ?? "RECEIVED");
    const reason = stockEntryType === "ENCODED_EXISTING" ? "Existing stock encoded" : "Manual stock addition";
    const boxQuantity = Number(formData.get("boxQuantity") ?? 0);
    if (!Number.isInteger(boxQuantity) || boxQuantity < 0) throw new Error("Box quantity must be a valid whole number.");
    const current = await prisma.inventoryItem.findFirst({ where: { id: itemId, clinicId: user.clinicId } });
    if (!current) throw new Error("Inventory item not found.");
    const equipmentLike = current.category === InventoryCategory.EQUIPMENT || current.category === InventoryCategory.AMBULANCE_SUPPLY;
    const nextPhysicalCount = equipmentLike ? (current.physicalCount ?? current.stock) + quantity : null;
    const nextFunctionalCount = equipmentLike ? (current.functionalCount ?? current.physicalCount ?? current.stock) + quantity : null;
    await prisma.$transaction([
      prisma.inventoryItem.update({ where: { id: itemId }, data: { stock: { increment: quantity }, boxStock: { increment: boxQuantity }, physicalCount: nextPhysicalCount, functionalCount: nextFunctionalCount } }),
      prisma.inventoryMovement.create({ data: { inventoryItemId: itemId, quantityChange: quantity, boxQuantityChange: boxQuantity, reason, physicalCount: nextPhysicalCount, functionalCount: nextFunctionalCount } }),
    ]);
  }, { type: "InventoryItem", id: itemId });
  revalidatePath("/inventory"); redirect("/inventory");
}

export async function deductInventoryQuantityAction(formData: FormData) {
  await runAction(formData, "/inventory", "Inventory", "Deduct quantity", async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.PHARMACIST, UserRole.SUPPLY_OFFICER]);
    const itemId = requiredString(formData, "itemId");
    const quantity = Number(requiredString(formData, "quantity"));
    const reason = requiredString(formData, "reason");
    if (reason.length > 500) throw new Error("Adjustment reason must be 500 characters or fewer.");
    const boxQuantity = Number(formData.get("boxQuantity") ?? 0);
    if (!Number.isInteger(quantity) || quantity < 0 || !Number.isInteger(boxQuantity) || boxQuantity < 0 || quantity + boxQuantity <= 0) throw new Error("Enter a positive deduction in units or boxes using whole numbers.");
    await prisma.$transaction(async tx => {
      const item = await tx.inventoryItem.findFirst({ where: { id: itemId, clinicId: user.clinicId } });
      if (!item) throw new Error("Inventory item not found.");
      if (item.category === InventoryCategory.EQUIPMENT || item.category === InventoryCategory.AMBULANCE_SUPPLY) throw new Error("Use physical and functional counts for equipment adjustments.");
      const updated = await tx.inventoryItem.updateMany({ where: { id: itemId, clinicId: user.clinicId, stock: { gte: quantity }, boxStock: { gte: boxQuantity } }, data: { stock: { decrement: quantity }, boxStock: { decrement: boxQuantity } } });
      if (updated.count !== 1) throw new Error("Deduction exceeds available stock or boxes. Refresh and try again.");
      await tx.inventoryMovement.create({ data: { inventoryItemId: itemId, quantityChange: -quantity, boxQuantityChange: -boxQuantity, reason: `Manual adjustment by ${user.name}: ${reason}` } });
      await tx.activityLog.create({ data: { clinicId: user.clinicId, userId: user.id, module: "Inventory", action: "Deduct quantity", entityType: "InventoryItem", entityId: itemId, description: `Deducted ${quantity} ${item.unit} of ${item.name}: ${reason}`, metadata: { quantity, boxQuantity, reason } } });
    });
  });
  revalidatePath("/inventory");
  redirect(appendActionFeedback("/inventory", "message", "Stock deduction recorded."));
}

export async function updateInventoryItemAction(formData: FormData) {
  const itemId = requiredString(formData, "itemId");
  await runAction(formData, "/inventory", "Inventory", "Update item", async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.PHARMACIST, UserRole.SUPPLY_OFFICER]);
    const current = await prisma.inventoryItem.findFirst({ where: { id: itemId, clinicId: user.clinicId } });
    if (!current) throw new Error("Inventory batch not found.");
    const name = requiredString(formData, "name");
    const equipmentLike = current.category === InventoryCategory.EQUIPMENT || current.category === InventoryCategory.AMBULANCE_SUPPLY;
    const dosage = formData.has("dosage") ? optionalString(formData, "dosage") : current.dosage;
    const brandName = formData.has("brandName") ? optionalString(formData, "brandName") : current.brandName;
    const classification = formData.has("classification") ? optionalString(formData, "classification") : current.classification;
    const expirationValue = formData.has("expirationDate")
      ? optionalString(formData, "expirationDate")
      : current.expirationDate
        ? formatDateKey(current.expirationDate)
        : null;
    const physicalCount = equipmentLike ? Number(formData.get("physicalCount") ?? current.physicalCount ?? current.stock) : null;
    const functionalCount = equipmentLike ? Number(formData.get("functionalCount") ?? current.functionalCount ?? physicalCount) : null;
    if (equipmentLike && (!Number.isInteger(physicalCount) || !Number.isInteger(functionalCount) || physicalCount! < 0 || functionalCount! < 0 || functionalCount! > physicalCount!)) {
      throw new Error("Functional units must be between zero and the physical count.");
    }
    const itemCode = formData.has("itemCode") ? optionalString(formData, "itemCode") : current.itemCode;
    const reorderLevel = Number(formData.get("reorderLevel") ?? current.reorderLevel);
    const pcsPerBoxValue = optionalString(formData, "pcsPerBox");
    const pcsPerBox = pcsPerBoxValue ? Number(pcsPerBoxValue) : null;
    if (!Number.isInteger(reorderLevel) || reorderLevel < 0 || (pcsPerBox !== null && (!Number.isInteger(pcsPerBox) || pcsPerBox <= 0))) {
      throw new Error("Threshold and quantity per box must be valid whole numbers.");
    }
    const batchKey = [current.category, itemCode, name, dosage, brandName, classification, expirationValue]
      .map((value) => (value ?? "").trim().toLowerCase().replace(/\s+/g, " "))
      .join("|");

    await prisma.$transaction(async (tx) => {
      await tx.inventoryItem.update({
        where: { id: itemId },
        data: {
        name,
        itemCode,
        itemDescription: formData.has("itemDescription") ? optionalString(formData, "itemDescription") : current.itemDescription,
        dosage,
        brandName,
        classification,
        remarks: formData.has("remarks") ? optionalString(formData, "remarks") : current.remarks,
        location: formData.has("location") ? optionalString(formData, "location") : current.location,
        expirationDate: expirationValue ? parseDate(expirationValue) : null,
        batchKey,
        unit: requiredString(formData, "unit"),
        reorderLevel,
        pcsPerBox,
        physicalCount,
        functionalCount,
        ...(equipmentLike ? { stock: physicalCount! } : {}),
        },
      });
      if (equipmentLike && (physicalCount !== current.physicalCount || functionalCount !== current.functionalCount)) {
        await tx.inventoryMovement.create({ data: { inventoryItemId: itemId, quantityChange: 0, reason: "Physical condition recorded", physicalCount, functionalCount } });
      }
    });
  }, { type: "InventoryItem", id: itemId });
  revalidatePath("/inventory"); redirect("/inventory");
}

export async function submitSatisfactionSurveyAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");
  await runAction(
    formData,
    `/patients/${patientId}`,
    "Client Satisfaction",
    "Submit satisfaction survey",
    async () => {
      const user = await requireRole([
        UserRole.ADMIN,
        UserRole.DOCTOR,
        UserRole.NURSE,
        UserRole.DOCTOR_NURSE,
        UserRole.RECORDS,
      ]);
      await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR UPDATE`;
      const visit = await getVisitForPatient(tx, patientId, visitId);
      if (isClosedVisitStatus(visit.status))
        throw new Error("This visit is already closed.");
      await requireNoPendingMedicineDecision(tx, visitId);
      const serviceVisit = await tx.visit.findUniqueOrThrow({ where: { id: visitId }, include: { requests: true, medicines: true, vaccinations: true, referrals: true, followUps: true } });
      const automaticServices = getAvailedServiceLabels({ ...serviceVisit, status: VisitStatus.COMPLETED }).join(", ");
      const existingSurvey = await tx.clientSatisfactionSurvey.findUnique({
        where: { visitId },
      });
      if (formData.has("surveyVersion") && String(formData.get("surveyVersion") ?? "") !== (existingSurvey?.updatedAt?.toISOString() ?? "")) throw new Error("This survey changed while you were editing. Refresh and review the latest answers before saving.");
      const merged = (
        key:
          | "clientType"
          | "regionOfResidence"
          | "serviceAvailed"
          | "respondentSex"
          | "cc1"
          | "cc2"
          | "cc3"
          | "sqd0"
          | "sqd1"
          | "sqd2"
          | "sqd3"
          | "sqd4"
          | "sqd5"
          | "sqd6"
          | "sqd7"
          | "sqd8"
          | "suggestions"
          | "email",
      ) => optionalString(formData, key) ?? existingSurvey?.[key] ?? null;
      const surveyDateValue = optionalString(formData, "surveyDate");
      const surveyDate = surveyDateValue
        ? parseDate(surveyDateValue)
        : (existingSurvey?.surveyDate ?? null);
      const officeVisited =
        optionalString(formData, "officeVisited") ??
        existingSurvey?.officeVisited ??
        null;
      if (!surveyDate || !officeVisited)
        throw new Error("Survey date and office visited are required.");
      const requiredAnswers = [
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
      ] as const;
      if (requiredAnswers.some((key) => !merged(key)?.trim()))
        throw new Error("Complete all required survey questions.");
      const ageRaw = optionalString(formData, "respondentAge");
      const age = ageRaw ? Number(ageRaw) : null;
      const respondentAge = formData.has("respondentAge") ? age : existingSurvey?.respondentAge ?? null;
      const respondentSex = formData.has("respondentSex") ? optionalString(formData, "respondentSex") : existingSurvey?.respondentSex ?? null;
      if (respondentSex && !["Male", "Female"].includes(respondentSex)) throw new Error("Select a valid respondent sex.");
      const customerType = formData.has("customerType") ? optionalString(formData, "customerType") : existingSurvey?.customerType ?? null;
      if (customerType && !["Employee", "Dependent", "Other"].includes(customerType))
        throw new Error("Select a valid customer type.");
      const agencyName = formData.has("agencyName") ? optionalString(formData, "agencyName") : existingSurvey?.agencyName ?? null;
      if (agencyName && agencyName.length > 180) throw new Error("Agency name must be 180 characters or fewer.");
      if (age !== null && (!Number.isInteger(age) || age < 0 || age > 130))
        throw new Error("Respondent age must be a valid whole number.");
      const survey = await tx.clientSatisfactionSurvey.upsert({
        where: { visitId },
        update: {
          clientType: merged("clientType"),
          customerType,
          agencyName,
          surveyDate,
          officeVisited,
          regionOfResidence: merged("regionOfResidence"),
          serviceAvailed: automaticServices,
          respondentSex,
          respondentAge,
          cc1: merged("cc1"),
          cc2: merged("cc2"),
          cc3: merged("cc3"),
          sqd0: merged("sqd0"),
          sqd1: merged("sqd1"),
          sqd2: merged("sqd2"),
          sqd3: merged("sqd3"),
          sqd4: merged("sqd4"),
          sqd5: merged("sqd5"),
          sqd6: merged("sqd6"),
          sqd7: merged("sqd7"),
          sqd8: merged("sqd8"),
          suggestions: merged("suggestions"),
          email: merged("email"),
        },
        create: {
          visitId,
          clientType: merged("clientType"),
          customerType,
          agencyName,
          surveyDate,
          officeVisited,
          regionOfResidence: merged("regionOfResidence"),
          serviceAvailed: automaticServices,
          respondentSex,
          respondentAge,
          cc1: merged("cc1"),
          cc2: merged("cc2"),
          cc3: merged("cc3"),
          sqd0: merged("sqd0"),
          sqd1: merged("sqd1"),
          sqd2: merged("sqd2"),
          sqd3: merged("sqd3"),
          sqd4: merged("sqd4"),
          sqd5: merged("sqd5"),
          sqd6: merged("sqd6"),
          sqd7: merged("sqd7"),
          sqd8: merged("sqd8"),
          suggestions: merged("suggestions"),
          email: merged("email"),
        },
      });
      await tx.activityLog.create({ data: {
        clinicId: visit.patient.clinicId,
        module: "Client Satisfaction",
        userId: user.id,
        action: "Submit satisfaction survey",
        entityType: "ClientSatisfactionSurvey",
        entityId: survey.id,
        description: `Saved client satisfaction survey for ${visit.patient.lastName}, ${visit.patient.firstName}.`,
      } });
      await tx.visit.update({ where: { id: visitId }, data: { updatedAt: new Date() } });
      });
    },
    { type: "Visit", id: visitId },
  );
  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function deleteInventoryItemAction(formData: FormData) {
  formData.set("kind", "InventoryItem"); formData.set("recordId", requiredString(formData,"itemId")); formData.set("returnTo","/inventory");
  return manageRecordAction(formData);
}

export async function resolveItemRequestAction(formData: FormData) {
  const requestId = requiredString(formData, "requestId");
  const decision = requiredString(formData, "decision");
  const rejectionReason = decision === "REJECT" ? optionalString(formData, "rejectionReason") : null;
  await runAction(formData, "/item-requests", "Medicines", `${decision} item request`, async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.PHARMACIST, UserRole.SUPPLY_OFFICER]);
    if (decision !== "REJECT" && decision !== "APPROVE") throw new Error("Invalid request decision.");
    if (rejectionReason && rejectionReason.length > 500) throw new Error("Rejection reason must be 500 characters or fewer.");
    await prisma.$transaction(async (tx) => {
      const initialRequest = await tx.medicineRequest.findUnique({ where: { id: requestId }, include: { inventoryItem: true, visit: { include: { patient: true } } } });
      if (!initialRequest) throw new Error("This request is no longer pending.");
      const request = await getLockedMedicineRequest(tx, initialRequest, user.clinicId);
      if (request.status !== "REQUESTED") throw new Error("This request is no longer pending.");
      const requestClinicId = request.inventoryItem?.clinicId ?? request.visit?.patient.clinicId;
      if (requestClinicId !== user.clinicId) {
        throw new Error("This request is no longer pending.");
      }
      if (decision === "REJECT") {
        await tx.medicineRequest.update({ where: { id: requestId }, data: {
          status: "REJECTED",
          resolvedAt: new Date(),
          ...(rejectionReason ? { remarks: [request.remarks, `Rejection reason: ${rejectionReason}`].filter(Boolean).join("\n") } : {}),
        } });
      } else {
        const approvalItem = await requireApprovalStock(tx, request.inventoryItemId, user.clinicId, request.quantity, request.itemName);
        await tx.medicineRequest.update({ where: { id: requestId }, data: { status: "APPROVED", resolvedAt: new Date(), inventoryItemId: approvalItem.id } });
      }
      await tx.activityLog.create({ data: { clinicId: requestClinicId, userId: user.id, module: "Medicines", action: `${decision} item request`, entityType: "MedicineRequest", entityId: request.id, description: `${decision === "REJECT" ? "Rejected" : "Approved"} request for ${request.quantity} ${request.itemName}.${rejectionReason ? ` Rejection reason: ${rejectionReason}` : ""}` } });
    });
  }, { type: "MedicineRequest", id: requestId });
  revalidatePath("/item-requests"); revalidatePath("/inventory"); redirect("/item-requests");
}

export async function releaseItemRequestAction(formData: FormData) {
  const requestId = requiredString(formData, "requestId");
  await runAction(formData, "/item-requests", "Medicines", "Release item request", async () => {
    const user = await requireRole([UserRole.ADMIN, UserRole.PHARMACIST, UserRole.SUPPLY_OFFICER]);
    const releasedBy = optionalString(formData, "releasedBy") ?? user.name;
    const result = await prisma.$transaction(async (tx) => {
      const initialRequest = await tx.medicineRequest.findUnique({
        where: { id: requestId },
        include: { inventoryItem: true, visit: { include: { patient: true } } },
      });
      if (!initialRequest) throw new Error("This request is not approved for release.");
      const request = await getLockedMedicineRequest(tx, initialRequest, user.clinicId);
      if (request.status !== "APPROVED") throw new Error("This request is not approved for release.");
      const requestClinicId = request.inventoryItem?.clinicId ?? request.visit?.patient.clinicId;
      if (requestClinicId !== user.clinicId) throw new Error("This request is not approved for release.");
      const item = request.inventoryItem;
      if (!item) throw new Error("The requested inventory batch is no longer available.");
      const existingRelease = await tx.inventoryMovement.findFirst({
        where: { medicineRequestId: request.id, quantityChange: { lt: 0 } },
        select: { id: true },
      });
      if (existingRelease) {
        const updatedRequest = await tx.medicineRequest.update({
          where: { id: request.id },
          data: { status: "RELEASED", releasedBy, releasedAt: request.releasedAt ?? new Date() },
        });
        return { request: updatedRequest, clinicId: requestClinicId };
      }
      if (item.stock < request.quantity) throw new Error(`Insufficient stock. Only ${item.stock} ${item.unit} remain.`);
      const releasedAt = new Date();
      const claimed = await tx.medicineRequest.updateMany({
        where: { id: request.id, status: "APPROVED" },
        data: { status: "RELEASED", releasedBy, releasedAt },
      });
      if (claimed.count !== 1) throw new Error("This request is no longer approved for release.");
      const equipmentLike = item.category === InventoryCategory.EQUIPMENT || item.category === InventoryCategory.AMBULANCE_SUPPLY;
      const nextPhysicalCount = equipmentLike ? Math.max(0, (item.physicalCount ?? item.stock) - request.quantity) : null;
      const nextFunctionalCount = equipmentLike ? Math.min(item.functionalCount ?? nextPhysicalCount!, nextPhysicalCount!) : null;
      const stockUpdate = await tx.inventoryItem.updateMany({
        where: { id: item.id, stock: { gte: request.quantity } },
        data: { stock: { decrement: request.quantity }, physicalCount: nextPhysicalCount, functionalCount: nextFunctionalCount },
      });
      if (stockUpdate.count !== 1) throw new Error(`Insufficient stock. Only ${item.stock} ${item.unit} remain.`);
      await tx.inventoryMovement.create({
        data: {
          inventoryItemId: item.id,
          medicineRequestId: request.id,
          quantityChange: -request.quantity,
          physicalCount: nextPhysicalCount,
          functionalCount: nextFunctionalCount,
          reason: request.visitId ? `Medicine release for visit ${request.visitId}` : `Item request release ${request.id}`,
        },
      });
      const updatedRequest = await tx.medicineRequest.findUniqueOrThrow({ where: { id: request.id } });
      return { request: updatedRequest, clinicId: requestClinicId };
    });

    await writeActivityLog({
      clinicId: result.clinicId,
      userId: user.id,
      module: "Medicines",
      action: "Release item request",
      entityType: "MedicineRequest",
      entityId: result.request.id,
      description: `Released request for ${result.request.quantity} ${result.request.itemName}.`,
      metadata: { releasedBy },
    });
  }, { type: "MedicineRequest", id: requestId });
  revalidatePath("/item-requests"); revalidatePath("/inventory"); redirect("/item-requests");
}

export async function addVaccineOptionAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  await runAction(formData, `/patients/${patientId}`, "Vaccination", "Add vaccine option", async () => {
    await requireRole([UserRole.ADMIN, UserRole.DOCTOR, UserRole.NURSE, UserRole.DOCTOR_NURSE]);
    const clinicId = requiredString(formData, "clinicId");
    const name = requiredString(formData, "vaccineName");
    const vaccine = await prisma.vaccineCatalog.upsert({
      where: { clinicId_name: { clinicId, name } },
      update: {},
      create: { clinicId, name },
    });

    await writeActivityLog({
      clinicId,
      module: "Vaccination",
      action: "Add vaccine option",
      entityType: "VaccineCatalog",
      entityId: vaccine.id,
      description: `Added ${vaccine.name} to the vaccine catalog.`,
    });
  });

  revalidatePath(`/patients/${patientId}`);
  redirect(`/patients/${patientId}`);
}

export async function updateClinicSettingsAction(formData: FormData) {
  await runAction(formData, "/settings", "Settings", "Update clinic settings", async () => {
    await requireRole([UserRole.ADMIN]);
    const clinic = await ensureClinic();

    const updatedClinic = await prisma.clinic.update({
      where: { id: clinic.id },
      data: {
        name: requiredString(formData, "name"),
        address: optionalString(formData, "address"),
        contact: optionalString(formData, "contact"),
        email: optionalString(formData, "email"),
      },
    });

    await writeActivityLog({
      clinicId: updatedClinic.id,
      module: "Settings",
      action: "Update clinic settings",
      entityType: "Clinic",
      entityId: updatedClinic.id,
      description: "Updated clinic profile settings.",
    });
  });

  revalidatePath("/settings");
  revalidatePath("/dashboard");
  redirect("/settings");
}

export async function createUserAction(formData: FormData) {
  const redirectTo = optionalString(formData, "redirectTo") ?? "/settings";
  await runAction(formData, redirectTo, "Accounts", "Create user", async () => {
    await requireRole([UserRole.ADMIN]);
    const clinic = await ensureClinic();
    const roleValue = requiredString(formData, "role");
    if (roleValue === UserRole.DOCTOR_NURSE)
      throw new Error("Choose Doctor or Nurse for clinical accounts.");
    const role = isUserRole(roleValue) ? roleValue : UserRole.NURSE;
    const password = optionalString(formData, "password");

    if (password && !isStrongPassword(password)) {
      throw new Error("Password does not meet the requirements.");
    }

    const user = await prisma.user.create({
      data: {
        clinicId: clinic.id,
        name: requiredString(formData, "name"),
        displayName: optionalString(formData, "displayName"),
        email: requiredString(formData, "email").toLowerCase(),
        passwordHash: password ? hashPassword(password) : null,
        role,
      },
    });

    await writeActivityLog({
      clinicId: clinic.id,
      module: "Accounts",
      action: "Create user",
      entityType: "User",
      entityId: user.id,
      description: `Created user account for ${user.name}.`,
      metadata: { role },
    });
  });

  revalidatePath("/settings");
  revalidatePath("/accounts");
  redirect(redirectTo);
}

export async function updateUserDisplayNameAction(formData: FormData) {
  const userId = requiredString(formData, "userId");
  const redirectTo = String(formData.get("redirectTo") ?? "/accounts");

  await runAction(formData, redirectTo, "Accounts", "Update user display name", async () => {
    await requireRole([UserRole.ADMIN]);
    const displayName = optionalString(formData, "displayName");
    const user = await prisma.user.update({
      where: { id: userId },
      data: { displayName },
    });

    await writeActivityLog({
      clinicId: user.clinicId,
      module: "Accounts",
      action: "Update user display name",
      entityType: "User",
      entityId: user.id,
      description: `Updated form display name for ${user.name}.`,
    });
  }, { type: "User", id: userId });

  revalidatePath("/settings");
  revalidatePath("/accounts");
  redirect(redirectTo.startsWith("/") ? redirectTo : "/accounts");
}

export async function toggleUserStatusAction(formData: FormData) {
  const userId = requiredString(formData, "userId");
  const nextActiveState = String(formData.get("isActive") ?? "") === "true";
  const redirectTo = String(formData.get("redirectTo") ?? "/settings");

  await runAction(formData, redirectTo, "Accounts", nextActiveState ? "Activate user" : "Deactivate user", async () => {
    await requireRole([UserRole.ADMIN]);
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        isActive: nextActiveState,
        sessionVersion: {
          increment: 1,
        },
      },
    });

    await writeActivityLog({
      clinicId: user.clinicId,
      module: "Accounts",
      action: nextActiveState ? "Activate user" : "Deactivate user",
      entityType: "User",
      entityId: user.id,
      description: `${nextActiveState ? "Activated" : "Deactivated"} user account for ${user.name}.`,
    });
  }, { type: "User", id: userId });

  revalidatePath("/settings");
  revalidatePath("/accounts");
  redirect(redirectTo);
}

export async function loginAction(formData: FormData) {
  const next = safeLoginNext(optionalString(formData, "next"));
  const destination = await runAction(formData, `/login?next=${encodeURIComponent(next)}`, "Authentication", "Sign in", async () => {
    const email = requiredString(formData, "email").toLowerCase();
    const password = requiredString(formData, "password");
    const ipAddress = await getClientIpAddress();

    if (await isLoginRateLimited(email, ipAddress)) {
      await writeActivityLog({
        module: "Authentication",
        action: "Sign in",
        status: "FAILED",
        description: `Blocked sign in after repeated failed attempts for ${email}.`,
        metadata: { email, ipAddress, reason: "RATE_LIMITED" },
      });
      throw new Error(`Too many failed sign-in attempts. Try again in ${LOGIN_ATTEMPT_WINDOW_MINUTES} minutes.`);
    }

    const user = await prisma.user.findUnique({
      where: { email },
    });

    if (!user || !user.isActive || !verifyPassword(password, user.passwordHash) || (user.mustChangePassword && (!user.temporaryPasswordExpiresAt || user.temporaryPasswordExpiresAt.getTime() <= Date.now()))) {
      await recordLoginAttempt(email, ipAddress, false);
      await writeActivityLog({
        clinicId: user?.clinicId,
        userId: user?.id,
        module: "Authentication",
        action: "Sign in",
        status: "FAILED",
        entityType: user ? "User" : undefined,
        entityId: user?.id,
        description: `Failed sign in for ${email}.`,
        metadata: { email, ipAddress },
      });
      throw new Error("Invalid email or password.");
    }

    await recordLoginAttempt(email, ipAddress, true);

    await setAuthCookie(
      createSessionToken({
        userId: user.id,
        email: user.email,
        role: user.role,
        sessionVersion: user.sessionVersion,
        mustChangePassword: user.mustChangePassword === true,
        passwordChangeDueAt: passwordChangeDueAt(user).getTime(),
      })
    );

    await writeActivityLog({
      clinicId: user.clinicId,
      userId: user.id,
      module: "Authentication",
      action: "Sign in",
      entityType: "User",
      entityId: user.id,
      description: `${user.name} signed in.`,
      metadata: { ipAddress },
    });

    return user.mustChangePassword || isPasswordChangeDue(user) ? "/change-password" : next;
  });

  redirect(destination);
}

export async function logoutAction(formData: FormData) {
  await assertValidCsrfToken(formData);
  await writeActivityLog({
    module: "Authentication",
    action: "Sign out",
    description: "User signed out.",
  });
  await clearAuthCookie();
  redirect("/login");
}

export async function addChiefComplaintAction(formData: FormData) {
  await runAction(
    formData,
    "/settings?tab=complaints",
    "Settings",
    "Add chief complaint",
    async () => {
      const user = await requireRole([UserRole.ADMIN]);
      const name = requiredString(formData, "name");
      if (name.length > 180 || name.includes(";"))
        throw new Error("Use up to 180 characters without semicolons.");
      await prisma.$transaction(async (tx) => {
        const existing = await tx.chiefComplaintCatalog.findFirst({
          where: {
            clinicId: user.clinicId,
            name: { equals: name, mode: "insensitive" },
          },
        });
        if (existing) throw new Error("This chief complaint already exists.");
        const item = await tx.chiefComplaintCatalog.create({
          data: { clinicId: user.clinicId, name },
        });
        await tx.activityLog.create({
          data: {
            clinicId: user.clinicId,
            userId: user.id,
            module: "Settings",
            action: "Add chief complaint",
            entityType: "ChiefComplaintCatalog",
            entityId: item.id,
            description: `Added chief complaint: ${name}.`,
          },
        });
      });
    },
  );
  revalidatePath("/settings");
  revalidatePath("/patients", "layout");
  redirect("/settings?tab=complaints");
}

export async function setMedicineVisibilityAction(formData: FormData) {
  await runAction(
    formData,
    "/inventory",
    "Inventory",
    "Change medicine availability",
    async () => {
      const user = await requireRole([UserRole.ADMIN, UserRole.PHARMACIST]);
      const id = requiredString(formData, "itemId");
      const isRequestable = formData.get("isRequestable") === "true";
      await prisma.$transaction(async (tx) => {
        const before = await tx.inventoryItem.findFirst({
          where: {
            id,
            clinicId: user.clinicId,
            category: InventoryCategory.MEDICINE,
          },
        });
        if (!before) throw new Error("Medicine batch not found.");
        await tx.inventoryItem.update({
          where: { id },
          data: { isRequestable },
        });
        await tx.activityLog.create({
          data: {
            clinicId: user.clinicId,
            userId: user.id,
            module: "Inventory",
            action: "Change medicine availability",
            entityType: "InventoryItem",
            entityId: id,
            description: `${isRequestable ? "Allowed" : "Hidden"} medicine batch ${before.name} ${before.brandName ?? ""}.`,
            metadata: { before: before.isRequestable, after: isRequestable },
          },
        });
      });
    },
  );
  revalidatePath("/inventory");
  revalidatePath("/patients", "layout");
  revalidatePath("/item-requests");
  redirect("/inventory");
}

export async function correctCompletedVisitAction(formData: FormData) {
  const patientId = requiredString(formData, "patientId");
  const visitId = requiredString(formData, "visitId");
  await runAction(
    formData,
    `/patients/${patientId}`,
    "Patient Records",
    "Correct completed visit",
    async () => {
      const user = await requireRole([UserRole.ADMIN]);
      const reason = requiredString(formData, "correctionReason");
      await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR UPDATE`;
          const before = await getVisitForPatient(tx, patientId, visitId);
          const serviceRows = await tx.visitRequest.findMany({ where: { visitId } });
          if (closedWithoutService({ status: before.status, requests: serviceRows })) throw new Error("This visit was closed with no service provided. Review it through Admin Record Management.");
          if (before.status !== VisitStatus.COMPLETED)
            throw new Error("Only completed visits can be corrected here.");
          if (
            requiredString(formData, "version") !==
            before.updatedAt.toISOString()
          )
            throw new Error(
              "This visit changed while you were editing. Refresh and review the latest record.",
            );
          const fields = buildVisitFields(formData, user.role, before);
          const diagnosis = await syncVisitDiagnoses(
            tx,
            user,
            visitId,
            formData,
          );
          if (diagnosis !== undefined) {
            fields.diagnosis = diagnosis;
            fields.diagnosesStructured = true;
          }
          for (const key of vitalFields)
            if (fields[key] && !validVital(key, String(fields[key])))
              throw new Error(`Enter a valid ${key}.`);
          if (formData.has("nurseOnDuty"))
            fields.nurseOnDuty = optionalString(formData, "nurseOnDuty");
          const after = await tx.visit.update({
            where: { id: visitId },
            data: {
              ...fields,
              readyForDoctorAt: before.readyForDoctorAt,
              progressNotesDoneAt: before.progressNotesDoneAt,
              treatmentDoneAt: before.treatmentDoneAt,
            },
          });
          const changes: Record<string, unknown> = {};
          for (const field of [...visitFields, "nurseOnDuty", "customerType"] as const)
            if (before[field] !== after[field])
              changes[field] = { before: before[field], after: after[field] };
          const previousServices = await tx.visitRequest.findMany({
            where: { visitId },
          });
          const services = selectedRequestTypes(formData);
      if (previousServices.some(r => !services.includes(r.type))) throw new Error("Use Admin Record Management to remove a recorded service with a reason.");
          if (!services.length)
            throw new Error("Select at least one service requested.");
          const linked = await tx.visitRequest.findMany({
            where: {
              visitId,
              OR: [
                {
                  type: RequestType.MEDICINES,
                  visit: { medicines: { some: {} } },
                },
                {
                  type: RequestType.VACCINATION,
                  visit: { vaccinations: { some: {} } },
                },
                {
                  type: RequestType.REFERRAL,
                  visit: { referrals: { some: {} } },
                },
              ],
            },
          });
          const retained = [
            ...new Set([...services, ...linked.map((r) => r.type)]),
          ];
          await tx.visitRequest.deleteMany({
            where: { visitId, type: { notIn: retained } },
          });
          for (const type of retained)
            await tx.visitRequest.upsert({
              where: { visitId_type: { visitId, type } },
              update: { deletedAt: null },
              create: { visitId, type },
            });
          changes.services = {
            before: previousServices.map((r) => r.type),
            after: retained,
          };
          const medicines = await tx.medicineRequest.findMany({
            where: { visitId },
          });
          for (const medicine of medicines) {
            const prefix = `medicine:${medicine.id}:`;
            if (!formData.has(prefix + "quantity")) continue;
            const quantity = Number(formData.get(prefix + "quantity"));
            if (!Number.isInteger(quantity) || quantity <= 0)
              throw new Error(
                "Medicine quantity must be a positive whole number.",
              );
            const data = {
              quantity,
              frequency: optionalString(formData, prefix + "frequency"),
              duration: optionalString(formData, prefix + "duration"),
              remarks: optionalString(formData, prefix + "remarks"),
              receivedBy: optionalString(formData, prefix + "receivedBy"),
              releasedBy: optionalString(formData, prefix + "releasedBy"),
            };
            const difference = quantity - medicine.quantity;
            if (unchangedFields(medicine, data)) continue;
            if (
              difference &&
              ["RELEASED", "RECEIVED"].includes(medicine.status)
            ) {
              if (!medicine.inventoryItemId)
                throw new Error(
                  "This medicine has no linked stock batch. Correct its stock linkage before changing the issued quantity.",
                );
              const stock = await tx.inventoryItem.updateMany({
                where: {
                  id: medicine.inventoryItemId,
                  clinicId: user.clinicId,
                  ...(difference > 0 ? { stock: { gte: difference } } : {}),
                },
                data: { stock: { decrement: difference } },
              });
              if (!stock.count)
                throw new Error(
                  "Insufficient stock for the corrected issued quantity.",
                );
              await tx.inventoryMovement.create({
                data: {
                  inventoryItemId: medicine.inventoryItemId,
                  medicineRequestId: medicine.id,
                  quantityChange: -difference,
                  reason: `Admin correction: ${reason}`,
                },
              });
            }
            const updated = await tx.medicineRequest.update({
              where: { id: medicine.id },
              data,
            });
            changes[`medicine:${medicine.id}`] = {
              before: medicine,
              after: updated,
            };
          }
          const labs = await tx.labResult.findMany({
            where: { visitId },
            include: { values: true },
          });
          for (const lab of labs) {
            const prefix = `lab:${lab.id}:`;
            if (!formData.has(prefix + "laboratoryHospital")) continue;
            await tx.labResult.update({
              where: { id: lab.id },
              data: {
                laboratoryHospital: optionalString(
                  formData,
                  prefix + "laboratoryHospital",
                ),
                ...(formData.has(prefix + "dateReceived")
                  ? {
                      dateReceived: optionalString(
                        formData,
                        prefix + "dateReceived",
                      )
                        ? parseDate(
                            requiredString(formData, prefix + "dateReceived"),
                          )
                        : null,
                    }
                  : {}),
                ...(formData.has(prefix + "dateReleased")
                  ? {
                      dateReleased: optionalString(
                        formData,
                        prefix + "dateReleased",
                      )
                        ? parseDate(
                            requiredString(formData, prefix + "dateReleased"),
                          )
                        : null,
                    }
                  : {}),
              },
            });
            for (const key of getLabFieldKeys(lab.type)) {
              if (!formData.has(prefix + key)) continue;
              const value = optionalString(formData, prefix + key);
              const previousValue = lab.values.find(entry => entry.fieldKey === key);
              if ((previousValue?.result ?? null) === value) continue;
              if (value)
                await tx.labResultValue.upsert({
                  where: {
                    labResultId_fieldKey: {
                      labResultId: lab.id,
                      fieldKey: key,
                    },
                  },
                  update: { result: value },
                  create: { labResultId: lab.id, fieldKey: key, result: value },
                });
              else
                await tx.labResultValue.deleteMany({
                  where: { labResultId: lab.id, fieldKey: key },
                });
            }
            changes[`lab:${lab.id}`] = {
              before: lab,
              after: await tx.labResult.findUnique({
                where: { id: lab.id },
                include: { values: true },
              }),
            };
          }
          for (const record of await tx.vaccinationRecord.findMany({
            where: { visitId },
          })) {
            const prefix = `vaccine:${record.id}:`;
            if (!formData.has(prefix + "vaccine")) continue;
            const data = {
              vaccine: requiredString(formData, prefix + "vaccine"),
              dose: optionalString(formData, prefix + "dose"),
              givenBy: optionalString(formData, prefix + "givenBy"),
              ...(formData.has(prefix + "administeredAt") ? { administeredAt: optionalString(formData,prefix + "administeredAt") ? parseDate(requiredString(formData,prefix + "administeredAt")) : null } : {}),
              remarks: optionalString(formData, prefix + "remarks"),
            };
            if (unchangedFields(record, data)) continue;
            changes[`vaccine:${record.id}`] = {
              before: record,
              after: await tx.vaccinationRecord.update({
                where: { id: record.id },
                data,
              }),
            };
          }
          for (const record of await tx.referral.findMany({
            where: { visitId },
          })) {
            const prefix = `referral:${record.id}:`;
            if (!formData.has(prefix + "referredTo")) continue;
            const data = {
              referredTo: optionalString(formData, prefix + "referredTo"),
              reasonForReferral: optionalString(
                formData,
                prefix + "reasonForReferral",
              ),
              medicalHistory: optionalString(
                formData,
                prefix + "medicalHistory",
              ),
              remarks: optionalString(formData, prefix + "remarks"),
            };
            if (unchangedFields(record, data)) continue;
            changes[`referral:${record.id}`] = {
              before: record,
              after: await tx.referral.update({
                where: { id: record.id },
                data,
              }),
            };
          }
          const survey = await tx.clientSatisfactionSurvey.findUnique({
            where: { visitId },
          });
          if (survey) {
            const data: Prisma.ClientSatisfactionSurveyUpdateInput = {};
            const textFields = [
              "clientType",
              "customerType",
              "agencyName",
              "officeVisited",
              "regionOfResidence",

              "respondentSex",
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
              "suggestions",
              "email",
            ] as const;
            for (const key of textFields)
              if (formData.has(`survey:${key}`))
                data[key] = optionalString(formData, `survey:${key}`);
            if (formData.has("survey:respondentAge")) {
              const age = optionalString(formData, "survey:respondentAge");
              if (
                age &&
                (!Number.isInteger(Number(age)) ||
                  Number(age) < 0 ||
                  Number(age) > 130)
              )
                throw new Error("Enter a valid respondent age.");
              data.respondentAge = age ? Number(age) : null;
            }
            if (formData.has("survey:surveyDate"))
              data.surveyDate = optionalString(formData, "survey:surveyDate")
                ? parseDate(requiredString(formData, "survey:surveyDate"))
                : null;
            const serviceVisit = await tx.visit.findUniqueOrThrow({ where: { id: visitId }, include: { requests: true, medicines: true, vaccinations: true, referrals: true, followUps: true } });
            data.serviceAvailed = getAvailedServiceLabels(serviceVisit).join(", ");
            changes.survey = {
              before: survey,
              after: await tx.clientSatisfactionSurvey.update({
                where: { visitId },
                data,
              }),
            };
          }
          // The audit entry is committed with the correction: if logging fails, no correction is saved.
          await tx.activityLog.create({
            data: {
              clinicId: user.clinicId,
              userId: user.id,
              module: "Patient Records",
              action: "Correct completed visit",
              entityType: "Visit",
              entityId: visitId,
              description: `Corrected completed visit: ${reason}`,
              metadata: JSON.parse(JSON.stringify({ reason, changes })),
            },
          });
        },
        { timeout: 20000 },
      );
    },
    { type: "Visit", id: visitId },
  );
  revalidatePath(`/patients/${patientId}`);
  revalidatePath("/inventory");
  revalidatePath("/reports", "layout");
  revalidatePath("/todays-patients");
  redirect(`/patients/${patientId}?visitId=${visitId}`);
}
