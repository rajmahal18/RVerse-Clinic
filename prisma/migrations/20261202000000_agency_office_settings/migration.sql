-- Additive catalog overrides. Existing patient/survey agency text is untouched.
CREATE TABLE "AgencyOfficeSetting" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "AgencyOfficeSetting_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AgencyOfficeSetting_clinicId_nameKey_key"
    ON "AgencyOfficeSetting"("clinicId", "nameKey");
ALTER TABLE "AgencyOfficeSetting" ADD CONSTRAINT "AgencyOfficeSetting_clinicId_fkey"
    FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;
