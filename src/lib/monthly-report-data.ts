import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { ReportRange } from "@/lib/report-period";
import {
  buildMonthlyReports,
  reportMonth,
  type ReportThresholds,
} from "@/lib/monthly-reports";

// The archive middleware adds relation predicates in place. Each query needs a
// fresh selection tree so those predicates cannot accumulate between requests.
function reportSelect() {
  return {
    id: true,
    patientId: true,
    status: true,
    deletedAt: true,
    timeIn: true,
    timeOut: true,
    bloodPressure: true,
    rbs: true,
    chiefComplaint: true,
    customerType: true,
    patient: {
      select: {
        firstName: true,
        lastName: true,
        patientNumber: true,
        gender: true,
        birthDate: true,
        agency: true,
      },
    },
    requests: { select: { type: true, remarks: true } },
    medicines: { select: { status: true } },
    vaccinations: { select: { id: true } },
    referrals: { select: { id: true } },
    followUps: { select: { status: true } },
    satisfactionSurvey: {
      select: {
        id: true,
        surveyDate: true,
        createdAt: true,
        customerType: true,
        clientType: true,
        agencyName: true,
        respondentSex: true,
        respondentAge: true,
        cc1: true,
        cc2: true,
        cc3: true,
        sqd0: true,
        sqd1: true,
        sqd2: true,
        sqd3: true,
        sqd4: true,
        sqd5: true,
        sqd6: true,
        sqd7: true,
        sqd8: true,
      },
    },
  } satisfies Prisma.VisitSelect;
}

export async function getAccomplishmentReports(
  clinicId: string,
  range: ReportRange,
  thresholds: ReportThresholds,
) {
  const visits = await prisma.visit.findMany({
    where: {
      patient: { clinicId },
      deletedAt: null,
      status: { not: "CANCELLED" },
      ...(range.period === "all-time"
        ? {}
        : { timeIn: { gte: range.start, lt: range.end } }),
    },
    select: { ...reportSelect(), satisfactionSurvey: false, followUps: false },
    orderBy: { timeIn: "asc" },
  });
  return buildMonthlyReports(
    visits.map((visit) => ({
      ...visit,
      satisfactionSurvey: null,
      followUps: [],
    })),
    [],
    range.key,
    thresholds,
    range,
  );
}

export async function getMonthlyReports(
  clinicId: string,
  month: string,
  thresholds: ReportThresholds,
) {
  const { start, end } = reportMonth(month);
  const base = {
    patient: { clinicId },
    deletedAt: null,
    status: { not: "CANCELLED" as const },
  };
  // A single consistent read prevents the two reports seeing different visit states.
  const [visits, surveys] = await prisma.$transaction(
    [
      prisma.visit.findMany({
        where: { ...base, timeIn: { gte: start, lt: end } },
        select: reportSelect(),
        orderBy: { timeIn: "asc" },
      }),
      prisma.visit.findMany({
        where: {
          ...base,
          satisfactionSurvey: {
            is: {
              OR: [
                { surveyDate: { gte: start, lt: end } },
                { surveyDate: null, createdAt: { gte: start, lt: end } },
              ],
            },
          },
        },
        select: reportSelect(),
        orderBy: { timeIn: "asc" },
      }),
    ],
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return buildMonthlyReports(visits, surveys, month, thresholds);
}
