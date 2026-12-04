import { getAvailedServiceLabels, requestTypeLabels } from "@/lib/clinic-services";
import { calculateAgeInAppTimeZone } from "@/lib/date-time";
import { ageGroup, ageLabels, sex, sexLabels } from "@/lib/monthly-reports";
import { closedWithoutService } from "@/lib/service-state";
import { unspecifiedCustomerType, visitCustomerTypes } from "@/lib/visit-customer-type";

const templateServices = [
  requestTypeLabels.CONSULTATION,
  requestTypeLabels.MEDICINES,
  requestTypeLabels.REGULAR_MEDICAL_CERTIFICATE,
  requestTypeLabels.EMERGENCY,
  requestTypeLabels.REFERRAL,
  requestTypeLabels.VACCINATION,
  requestTypeLabels.BLOOD_WITHDRAWAL_AUTHORIZATION,
  requestTypeLabels.MEDICAL_ALLOWANCE,
];

const unassigned = "Not assigned";
const customerTypes = [...visitCustomerTypes, unspecifiedCustomerType];
const otherOffices = "Visitor / Dependent / Did not specify";

type SummaryVisit = Parameters<typeof getAvailedServiceLabels>[0] & {
  timeIn: Date;
  nurseOnDuty: string | null;
  customerType: string | null;
  patient: { birthDate: Date; gender: string; agency: string | null };
  satisfactionSurvey: { customerType: string | null } | null;
};

function customerType(visit: SummaryVisit) {
  if (visit.customerType)
    return visitCustomerTypes.find((type) => type === visit.customerType) ?? unspecifiedCustomerType;
  const surveyType = visit.satisfactionSurvey?.customerType;
  return surveyType === "Employee" || surveyType === "Dependent" ? surveyType : unspecifiedCustomerType;
}

function office(visit: SummaryVisit) {
  const type = customerType(visit);
  return type === "Visitor" || type === "Dependent"
    ? otherOffices
    : visit.patient.agency?.trim() || otherOffices;
}

const groups = [
  { id: "nurse", title: "Nurse on duty", labels: [], category: (visit: SummaryVisit) => visit.nurseOnDuty?.trim() || unassigned },
  { id: "customer", title: "Customer type", labels: customerTypes, category: customerType },
  { id: "age", title: "Age", labels: ageLabels, category: (visit: SummaryVisit) => ageGroup(calculateAgeInAppTimeZone(visit.patient.birthDate, visit.timeIn)) },
  { id: "gender", title: "Gender", labels: sexLabels, category: (visit: SummaryVisit) => sex(visit.patient.gender) },
  { id: "office", title: "Agency / Office", labels: [], category: office },
];

export function buildMonthlyServiceSummary(visits: SummaryVisit[]) {
  const totals = new Map<string, number>(templateServices.map((service) => [service, 0]));
  const breakdowns = groups.map((group) => ({
    ...group,
    rows: new Map(group.labels.map((label) => [label.toLocaleLowerCase("en"), { label, counts: new Map<string, number>() }])),
  }));

  for (const visit of visits) {
    if (visit.status !== "COMPLETED" || closedWithoutService(visit)) continue;
    const services = new Set(getAvailedServiceLabels(visit).map((service) =>
      service === requestTypeLabels.CS_211_MEDICAL_CERTIFICATE ? requestTypeLabels.REGULAR_MEDICAL_CERTIFICATE : service,
    ));
    if (!services.size) continue;

    for (const service of services) totals.set(service, (totals.get(service) ?? 0) + 1);
    for (const group of breakdowns) {
      const label = group.category(visit);
      const key = label.toLocaleLowerCase("en");
      const row = group.rows.get(key) ?? { label, counts: new Map<string, number>() };
      for (const service of services) row.counts.set(service, (row.counts.get(service) ?? 0) + 1);
      group.rows.set(key, row);
    }
  }

  const services = [...templateServices, ...[...totals.keys()].filter((service) => !templateServices.includes(service)).sort()];
  return {
    services,
    totals: services.map((service) => totals.get(service) ?? 0),
    sections: breakdowns.map(({ id, title, labels, rows }) => ({
      id,
      title,
      rows: (labels.length ? [...rows.values()] : [...rows.values()].sort((a, b) => a.label.localeCompare(b.label)))
        .map(({ label, counts }) => ({ label, counts: services.map((service) => counts.get(service) ?? 0) })),
    })),
  };
}

export type MonthlyServiceSummary = ReturnType<typeof buildMonthlyServiceSummary>;
