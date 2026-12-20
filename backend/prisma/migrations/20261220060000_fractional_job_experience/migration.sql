-- Keep the unit in years. Existing integer values are represented exactly.
ALTER TABLE "jobs"
  ALTER COLUMN "experienceMin" TYPE DOUBLE PRECISION,
  ALTER COLUMN "experienceMax" TYPE DOUBLE PRECISION;
