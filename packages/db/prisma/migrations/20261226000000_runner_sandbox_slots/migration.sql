BEGIN;

ALTER TABLE "RunnerEnrollment" ADD COLUMN "sandboxSlots" INTEGER NOT NULL DEFAULT 1
  CHECK ("sandboxSlots" BETWEEN 1 AND 128);

CREATE INDEX "SessionAttempt_open_by_runner"
  ON "SessionAttempt" ("sandboxRunnerId")
  WHERE "sandboxRunnerId" IS NOT NULL AND "status" <> 'ENDED';

CREATE UNIQUE INDEX "SessionAttempt_one_starting_per_runner"
  ON "SessionAttempt" ("sandboxRunnerId")
  WHERE "sandboxRunnerId" IS NOT NULL AND "status" IN ('RESERVED', 'BOOTING');

DROP INDEX "SessionAttempt_one_active_sandbox_per_runner";

COMMIT;
