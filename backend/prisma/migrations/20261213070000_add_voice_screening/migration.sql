-- CreateEnum
CREATE TYPE "VoiceScreeningStatus" AS ENUM ('INVITED', 'UPLOADING', 'QUEUED', 'PROCESSING', 'RETRY_SCHEDULED', 'ANALYSIS_COMPLETED', 'MANUAL_REVIEW_REQUIRED', 'ANALYSIS_FAILED', 'DELETION_PENDING', 'DELETED', 'REVOKED');

-- CreateEnum
CREATE TYPE "VoiceScreeningDecision" AS ENUM ('PENDING', 'SHORTLISTED', 'REJECTED', 'NEW_RECORDING_REQUESTED');

-- CreateTable
CREATE TABLE "voice_screening_templates" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "technicalPrompt" TEXT,
    "seconds" INTEGER NOT NULL DEFAULT 60,
    "rubric" JSONB NOT NULL,
    "minimumScore" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "voice_screening_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "voice_screenings" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT,
    "applicationId" TEXT,
    "createdById" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "roleTitle" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "technicalPrompt" TEXT,
    "seconds" INTEGER NOT NULL,
    "rubric" JSONB NOT NULL,
    "minimumScore" INTEGER,
    "status" "VoiceScreeningStatus" NOT NULL DEFAULT 'INVITED',
    "driveId" TEXT,
    "mimeType" TEXT,
    "audioHash" TEXT,
    "audioBytes" INTEGER,
    "consentVersion" TEXT,
    "consentedAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3),
    "deleteAfter" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "analysisRevision" INTEGER NOT NULL DEFAULT 1,
    "availableAt" TIMESTAMP(3),
    "lockId" TEXT,
    "lockExpiresAt" TIMESTAMP(3),
    "assessment" JSONB,
    "decision" "VoiceScreeningDecision" NOT NULL DEFAULT 'PENDING',
    "manualScore" INTEGER,
    "recruiterNotes" TEXT,
    "errorCode" TEXT,
    "sheetDirtyAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "voice_screenings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "voice_screening_events" (
    "id" TEXT NOT NULL,
    "screeningId" TEXT NOT NULL,
    "actorId" TEXT,
    "action" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "voice_screening_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "voice_screening_templates_name_key" ON "voice_screening_templates"("name");

-- CreateIndex
CREATE UNIQUE INDEX "voice_screenings_tokenHash_key" ON "voice_screenings"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "voice_screenings_driveId_key" ON "voice_screenings"("driveId");

-- CreateIndex
CREATE INDEX "voice_screenings_candidateId_createdAt_idx" ON "voice_screenings"("candidateId", "createdAt");

-- CreateIndex
CREATE INDEX "voice_screenings_status_availableAt_idx" ON "voice_screenings"("status", "availableAt");

-- CreateIndex
CREATE INDEX "voice_screenings_status_lockExpiresAt_idx" ON "voice_screenings"("status", "lockExpiresAt");

-- CreateIndex
CREATE INDEX "voice_screenings_deleteAfter_idx" ON "voice_screenings"("deleteAfter");

-- CreateIndex
CREATE INDEX "voice_screenings_sheetDirtyAt_idx" ON "voice_screenings"("sheetDirtyAt");

-- CreateIndex
CREATE INDEX "voice_screening_events_screeningId_createdAt_idx" ON "voice_screening_events"("screeningId", "createdAt");

-- AddForeignKey
ALTER TABLE "voice_screenings" ADD CONSTRAINT "voice_screenings_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "candidates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_screenings" ADD CONSTRAINT "voice_screenings_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "applications"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_screening_events" ADD CONSTRAINT "voice_screening_events_screeningId_fkey" FOREIGN KEY ("screeningId") REFERENCES "voice_screenings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
