-- Additive monitoring fields; existing remarks remain follow-up instructions.
ALTER TABLE "FollowUp" ADD COLUMN "assignedNurseId" TEXT,
    ADD COLUMN "monitoringRemarks" TEXT,
    ADD COLUMN "returnVisitId" TEXT;
CREATE UNIQUE INDEX "FollowUp_returnVisitId_key" ON "FollowUp"("returnVisitId");
CREATE INDEX "FollowUp_assignedNurseId_scheduledFor_status_idx"
    ON "FollowUp"("assignedNurseId", "scheduledFor", "status");
ALTER TABLE "FollowUp" ADD CONSTRAINT "FollowUp_assignedNurseId_fkey"
    FOREIGN KEY ("assignedNurseId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "FollowUp" ADD CONSTRAINT "FollowUp_returnVisitId_fkey"
    FOREIGN KEY ("returnVisitId") REFERENCES "Visit"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- Preserve an identifiable existing NOD assignment. Ambiguous or unmatched
-- names remain unassigned; the original visit nurse text stays unchanged.
UPDATE "FollowUp" f SET "assignedNurseId" = (
    SELECT MIN(u."id") FROM "User" u JOIN "Patient" p ON p."clinicId" = u."clinicId"
    JOIN "Visit" v ON v."patientId" = p."id"
    WHERE v."id" = f."visitId" AND u."name" = v."nurseOnDuty"
      AND u."role" IN ('NURSE', 'DOCTOR_NURSE')
    HAVING COUNT(*) = 1
);
