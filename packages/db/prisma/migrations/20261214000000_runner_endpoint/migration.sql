ALTER TABLE "RunnerEnrollment"
  ADD COLUMN "endpoint" TEXT,
  ADD CONSTRAINT "RunnerEnrollment_endpoint" CHECK (
    "endpoint" IS NULL OR "endpoint" ~ '^https://[0-9]{1,3}(\.[0-9]{1,3}){3}:[0-9]{1,5}$'
  );
