ALTER TABLE "RunnerEnrollment" DROP CONSTRAINT "RunnerEnrollment_endpoint";
ALTER TABLE "RunnerEnrollment"
  ADD CONSTRAINT "RunnerEnrollment_endpoint" CHECK (
    "endpoint" IS NULL OR "endpoint" ~ '^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?:[0-9]{1,5}$'
  );
