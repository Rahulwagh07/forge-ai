ALTER TABLE "SessionAttempt"
  ADD COLUMN "sandboxDockerHostId" TEXT,
  ADD COLUMN "sandboxContainerId" TEXT;

CREATE INDEX "SessionAttempt_sandboxDockerHostId_status_leaseExpiresAt_idx"
  ON "SessionAttempt"("sandboxDockerHostId", "status", "leaseExpiresAt");
