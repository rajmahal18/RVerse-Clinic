-- Preserve existing credentials. Legacy accounts start their first cycle on
-- January 1, 2027; do not infer password age from general account updates.
ALTER TABLE "User" ADD COLUMN "passwordChangedAt" TIMESTAMP(3);
