ALTER TABLE "candidates" ADD COLUMN "resumeStorage" JSONB;

CREATE TABLE "resume_drive_folders" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "fileId" TEXT NOT NULL
);
