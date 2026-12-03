-- Additive non-breaking enum extension to support FILLED jobs cleanly (Batch 3 T-3)
ALTER TYPE "JobStatus" ADD VALUE IF NOT EXISTS 'FILLED';
