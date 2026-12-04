import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  formatDateKey,
  formatDateTime,
  formatDisplayDate,
  getDayRange,
  parseAppDateInput,
} from "@/lib/date-time";

export const followUpTabs = [
  "today",
  "upcoming",
  "overdue",
  "completed",
  "cancelled",
] as const;
export type FollowUpTab = (typeof followUpTabs)[number];
export type FollowUpStaff = { id: string; name: string; label: string };
export const followUpClinicalRoles = [
  "ADMIN",
  "DOCTOR",
  "NURSE",
  "DOCTOR_NURSE",
];
export const followUpReadRoles = [...followUpClinicalRoles, "RECORDS"];

export function isAvailableFollowUpNurse(
  nurse: { isActive: boolean; deletedAt: Date | null; role: string } | null,
) {
  return Boolean(
    nurse &&
    nurse.isActive &&
    !nurse.deletedAt &&
    ["NURSE", "DOCTOR_NURSE"].includes(nurse.role),
  );
}

export function followUpTab(value?: string): FollowUpTab {
  return followUpTabs.includes(value as FollowUpTab)
    ? (value as FollowUpTab)
    : "today";
}

export function followUpWhere(
  clinicId: string,
  tab: FollowUpTab,
  search = "",
  now = new Date(),
): Prisma.FollowUpWhereInput {
  const { start, end } = getDayRange(now);
  const tokens = search.replace(/,/g, " ").trim().split(/\s+/).filter(Boolean);
  const patientSearch: Prisma.PatientWhereInput = tokens.length
    ? {
        AND: tokens.map((token) => ({
          OR: [
            "firstName",
            "middleName",
            "lastName",
            "agency",
            "contactNo",
            "patientNumber",
          ].map((field) => ({
            [field]: { contains: token, mode: "insensitive" },
          })),
        })),
      }
    : {};
  return {
    deletedAt: null,
    visit: {
      deletedAt: null,
      status: { not: "CANCELLED" },
      patient: { clinicId, deletedAt: null, ...patientSearch },
    },
    status:
      tab === "completed"
        ? "COMPLETED"
        : tab === "cancelled"
          ? "CANCELLED"
          : "SCHEDULED",
    ...(tab === "today"
      ? { scheduledFor: { gte: start, lt: end } }
      : tab === "upcoming"
        ? { scheduledFor: { gte: end } }
        : tab === "overdue"
          ? { scheduledFor: { lt: start } }
          : {}),
  };
}

export function countTodaysFollowUps(clinicId: string) {
  return prisma.followUp.count({ where: followUpWhere(clinicId, "today") });
}

export async function getFollowUpStaff(
  clinicId: string,
): Promise<FollowUpStaff[]> {
  const nurses = await prisma.user.findMany({
    where: {
      clinicId,
      deletedAt: null,
      isActive: true,
      role: { in: ["NURSE", "DOCTOR_NURSE"] },
    },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, displayName: true },
  });
  return nurses.map((nurse) => ({
    id: nurse.id,
    name: nurse.name,
    label: nurse.displayName?.trim() || nurse.name,
  }));
}

export async function requireFollowUpNurse(
  tx: Prisma.TransactionClient,
  clinicId: string,
  id: string | null,
) {
  if (!id) return null;
  const nurse = await tx.user.findFirst({
    where: {
      id,
      clinicId,
      deletedAt: null,
      isActive: true,
      role: { in: ["NURSE", "DOCTOR_NURSE"] },
    },
  });
  if (!nurse) throw new Error("Select an active nurse from this clinic.");
  return nurse;
}

export const followUpDetailFields = [
  "instructions",
  "monitoringRemarks",
  "assignedNurseId",
] as const;

export async function followUpDetailChanges(
  tx: Prisma.TransactionClient,
  clinicId: string,
  current: {
    assignedNurseId: string | null;
    assignedNurse: {
      id: string;
      name: string;
      role: string;
      isActive: boolean;
      deletedAt: Date | null;
    } | null;
  },
  formData: FormData,
) {
  const data: {
    remarks?: string | null;
    monitoringRemarks?: string | null;
    assignedNurseId?: string | null;
  } = {};
  let nurse = current.assignedNurse;
  for (const [field, target] of [
    ["instructions", "remarks"],
    ["monitoringRemarks", "monitoringRemarks"],
  ] as const) {
    if (!formData.has(field)) continue;
    const value = formData.get(field);
    if (typeof value !== "string" || value.trim().length > 1000)
      throw new Error("Follow-up text must be no more than 1,000 characters.");
    data[target] = value.trim() || null;
  }
  if (formData.has("assignedNurseId")) {
    const value = formData.get("assignedNurseId");
    if (typeof value !== "string") throw new Error("Select a valid nurse.");
    data.assignedNurseId = value.trim() || null;
    if (data.assignedNurseId !== current.assignedNurseId)
      nurse = await requireFollowUpNurse(tx, clinicId, data.assignedNurseId);
  }
  return { data, nurse };
}

export function followUpDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))
    throw new Error("Enter a valid follow-up date and time.");
  const date = parseAppDateInput(value);
  if (!Number.isFinite(date.getTime()) || followUpDateInput(date) !== value)
    throw new Error("Enter a valid follow-up date and time.");
  return date;
}

export function followUpDateInput(value: Date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Manila",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(value);
  return `${formatDateKey(value)}T${parts}`;
}

export async function lockedFollowUp(
  tx: Prisma.TransactionClient,
  id: string,
  clinicId: string,
  patientId?: string,
) {
  const initial = await tx.followUp.findFirst({
    where: {
      id,
      deletedAt: null,
      visit: {
        ...(patientId ? { patientId } : {}),
        deletedAt: null,
        status: { not: "CANCELLED" },
        patient: { clinicId, deletedAt: null },
      },
    },
    select: { visitId: true, visit: { select: { patientId: true } } },
  });
  if (!initial) throw new Error("Follow-up not found.");
  // Queue and edit actions use the same lock order: patient, source visit, follow-up.
  await tx.$queryRaw`SELECT id FROM "Patient" WHERE id = ${initial.visit.patientId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${initial.visitId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "FollowUp" WHERE id = ${id} FOR UPDATE`;
  const item = await tx.followUp.findFirst({
    where: {
      id,
      deletedAt: null,
      visit: {
        deletedAt: null,
        status: { not: "CANCELLED" },
        patient: { clinicId, deletedAt: null },
      },
    },
    include: {
      visit: { include: { patient: true } },
      assignedNurse: true,
      returnVisit: true,
    },
  });
  if (!item) throw new Error("Follow-up not found.");
  return item;
}

export async function getFollowUpMonitoring(
  clinicId: string,
  tab: FollowUpTab,
  search: string,
  requestedPage: number,
  now = new Date(),
) {
  const where = followUpWhere(clinicId, tab, search, now);
  const pageSize = 25;
  const total = await prisma.followUp.count({ where });
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(
    totalPages,
    Math.max(1, Number.isFinite(requestedPage) ? Math.floor(requestedPage) : 1),
  );
  const items = await prisma.followUp.findMany({
    where,
    orderBy:
      tab === "completed" || tab === "cancelled"
        ? [{ updatedAt: "desc" }, { id: "asc" }]
        : [{ scheduledFor: "asc" }, { id: "asc" }],
    skip: (page - 1) * pageSize,
    take: pageSize,
    include: {
      visit: { include: { patient: true } },
      assignedNurse: true,
      returnVisit: true,
    },
  });
  const rows = items.map(followUpMonitoringRow);
  return { rows, total, totalPages, page, pageSize };
}

type MonitoringRecord = Prisma.FollowUpGetPayload<{
  include: {
    visit: { include: { patient: true } };
    assignedNurse: true;
    returnVisit: true;
  };
}>;
function followUpMonitoringRow(item: MonitoringRecord) {
  return {
    id: item.id,
    patientId: item.visit.patientId,
    visitId: item.visitId,
    patientName: `${item.visit.patient.lastName}, ${item.visit.patient.firstName}${item.visit.patient.middleName ? ` ${item.visit.patient.middleName}` : ""}`,
    visitDate: formatDisplayDate(item.visit.timeIn),
    office: item.visit.patient.agency || "Not provided",
    contact: item.visit.patient.contactNo || "Not provided",
    scheduledFor: formatDateTime(item.scheduledFor),
    scheduledForInput: followUpDateInput(item.scheduledFor),
    instructions: item.remarks ?? "",
    remarks: item.monitoringRemarks ?? "",
    assignedNurseId: item.assignedNurseId ?? "",
    nurse: item.assignedNurse
      ? item.assignedNurse.displayName?.trim() || item.assignedNurse.name
      : "Unassigned",
    nurseInactive: Boolean(
      item.assignedNurse && !isAvailableFollowUpNurse(item.assignedNurse),
    ),
    status: item.status,
    version: item.updatedAt.toISOString(),
    returnVisitId:
      item.returnVisit && !item.returnVisit.deletedAt
        ? item.returnVisit.id
        : null,
    returnVisitStatus:
      item.returnVisit && !item.returnVisit.deletedAt
        ? item.returnVisit.status
        : null,
  };
}
export type FollowUpMonitoringRow = Awaited<
  ReturnType<typeof getFollowUpMonitoring>
>["rows"][number];

export async function getFollowUpMonitoringDetail(
  clinicId: string,
  id: string,
) {
  const item = await prisma.followUp.findFirst({
    where: {
      id,
      deletedAt: null,
      visit: {
        deletedAt: null,
        status: { not: "CANCELLED" },
        patient: { clinicId, deletedAt: null },
      },
    },
    include: {
      visit: { include: { patient: true } },
      assignedNurse: true,
      returnVisit: true,
    },
  });
  return item ? followUpMonitoringRow(item) : null;
}

export async function getDueFollowUpNotices(
  user: { id: string; clinicId: string; role: string },
  now = new Date(),
) {
  if (!["ADMIN", "NURSE", "DOCTOR_NURSE"].includes(user.role)) return [];
  const where = followUpWhere(user.clinicId, "today", "", now);
  const due = await prisma.followUp.findMany({
    where: {
      ...where,
      ...(user.role === "ADMIN"
        ? {}
        : {
            OR: [
              { assignedNurseId: user.id },
              { assignedNurseId: null },
              { assignedNurse: { isActive: false } },
              { assignedNurse: { deletedAt: { not: null } } },
              { assignedNurse: { role: { notIn: ["NURSE", "DOCTOR_NURSE"] } } },
            ],
          }),
    },
    orderBy: [{ scheduledFor: "asc" }, { id: "asc" }],
    include: { visit: { include: { patient: true } } },
  });
  const day = formatDateKey(now);
  return due.map((item) => ({
    id: `follow-up-due:${item.id}:${day}`,
    title: "Follow-up due today",
    detail: `${item.visit.patient.lastName}, ${item.visit.patient.firstName} · ${formatDateTime(item.scheduledFor)}${item.remarks ? ` · ${item.remarks}` : ""}`,
    href: `/follow-ups?tab=today&followUpId=${encodeURIComponent(item.id)}`,
    at: getDayRange(now).start.toISOString(),
  }));
}
