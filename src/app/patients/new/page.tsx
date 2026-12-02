import { AppShell } from "@/components/layout/app-shell";
import { PageHeader } from "@/components/layout/page-header";
import { createPatientAction } from "@/app/actions/workflow";
import { PatientForm } from "@/components/patients/patient-form";
import { ActionAlert } from "@/components/ui/action-alert";
import { getCurrentUser } from "@/lib/auth";
import { getAgencyOffices } from "@/lib/agency-offices";
import { redirect } from "next/navigation";

export default async function NewPatientPage({
  searchParams,
}: {
  searchParams?: Promise<{ error?: string; message?: string }>;
}) {
  const resolvedSearchParams = await searchParams;
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const offices = await getAgencyOffices(user.clinicId);

  return (
    <AppShell>
      <PageHeader title="Register Patient" />
      <ActionAlert error={resolvedSearchParams?.error} message={resolvedSearchParams?.message} />
      <PatientForm action={createPatientAction} submitLabel="Create Patient" agencyOptions={offices.names} />
    </AppShell>
  );
}
