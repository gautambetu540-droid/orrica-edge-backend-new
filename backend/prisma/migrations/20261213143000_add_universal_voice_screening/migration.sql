ALTER TABLE "voice_screenings"
  ADD COLUMN "publicName" TEXT,
  ADD COLUMN "publicPhone" TEXT,
  ADD COLUMN "publicLocation" TEXT,
  ADD COLUMN "publicDuplicateKey" TEXT,
  ADD COLUMN "recordingSeconds" INTEGER,
  ADD COLUMN "assignedRecruiterId" TEXT,
  ADD COLUMN "manualAssessment" JSONB;
CREATE UNIQUE INDEX "voice_screenings_publicDuplicateKey_key" ON "voice_screenings"("publicDuplicateKey");
CREATE INDEX "voice_screenings_assignedRecruiterId_submittedAt_idx" ON "voice_screenings"("assignedRecruiterId", "submittedAt");
CREATE INDEX "voice_screenings_publicPhone_idx" ON "voice_screenings"("publicPhone");
CREATE INDEX "voice_screenings_submittedAt_idx" ON "voice_screenings"("submittedAt");
