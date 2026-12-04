import { prisma } from "@/lib/prisma";
import { reportMonth } from "@/lib/monthly-reports";
import { buildMonthlyServiceSummary } from "@/lib/monthly-service-summary";

export async function getMonthlyServiceSummary(clinicId: string, month: string) {
  const { start, end, label } = reportMonth(month);
  const visits = await prisma.visit.findMany({
    where: {
      patient: { clinicId, deletedAt: null },
      deletedAt: null,
      status: "COMPLETED",
      timeIn: { gte: start, lt: end },
    },
    select: {
      status: true,
      timeIn: true,
      nurseOnDuty: true,
      customerType: true,
      patient: { select: { birthDate: true, gender: true, agency: true } },
      satisfactionSurvey: { select: { customerType: true } },
      requests: { select: { type: true, remarks: true } },
      medicines: { select: { status: true } },
      vaccinations: { select: { id: true } },
      referrals: { select: { id: true } },
    },
  });
  return { label, ...buildMonthlyServiceSummary(visits.map((visit) => ({ ...visit, followUps: [] }))) };
}
