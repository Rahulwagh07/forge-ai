ALTER TABLE "Session" ADD COLUMN "sandboxBaseCommit" TEXT;

ALTER TABLE "SessionAttempt"
  ADD COLUMN "sandboxRunnerId" UUID,
  ADD COLUMN "sandboxBootId" UUID,
  ADD COLUMN "sandboxReservationId" UUID,
  ADD CONSTRAINT "SessionAttempt_sandbox_binding_complete" CHECK (
    num_nonnulls("sandboxRunnerId", "sandboxBootId", "sandboxReservationId") IN (0, 3)
  );

CREATE UNIQUE INDEX "SessionAttempt_sandboxReservationId_key"
  ON "SessionAttempt" ("sandboxReservationId");

CREATE UNIQUE INDEX "SessionAttempt_one_active_sandbox_per_runner"
  ON "SessionAttempt" ("sandboxRunnerId")
  WHERE "sandboxRunnerId" IS NOT NULL AND "status" <> 'ENDED';
