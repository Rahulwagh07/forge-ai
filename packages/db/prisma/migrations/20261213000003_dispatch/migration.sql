ALTER TABLE "User" ADD COLUMN "lastDispatchAt" TIMESTAMP(3);
ALTER TABLE "SessionAttempt" ADD COLUMN "cleanupRetryAt" TIMESTAMP(3);
CREATE INDEX "Session_queued_by_owner" ON "Session" ("userId","createdAt","id") WHERE "status"='QUEUED';
