-- CreateEnum
CREATE TYPE "AttemptStatus" AS ENUM ('RESERVED', 'BOOTING', 'EXECUTING', 'CLEANING', 'ENDED');

-- CreateEnum
CREATE TYPE "WorkspaceCheckpointStatus" AS ENUM ('CAPTURING', 'UPLOADING', 'READY', 'FAILED');

-- AlterTable
ALTER TABLE "Session" ADD COLUMN     "enqueueDigest" TEXT,
ADD COLUMN     "enqueueKey" TEXT,
ADD COLUMN     "eventSequence" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "generation" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "nextEligibleAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "SessionAttempt" (
    "id" UUID NOT NULL,
    "sessionId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "workerId" TEXT NOT NULL,
    "status" "AttemptStatus" NOT NULL DEFAULT 'RESERVED',
    "leaseExpiresAt" TIMESTAMP(3) NOT NULL,
    "stopRequestedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "terminalReason" TEXT,

    CONSTRAINT "SessionAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SessionEvent" (
    "sessionId" TEXT NOT NULL,
    "sequence" BIGINT NOT NULL,
    "generation" INTEGER,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SessionEvent_pkey" PRIMARY KEY ("sessionId","sequence")
);

-- CreateTable
CREATE TABLE "WorkspaceCheckpoint" (
    "id" UUID NOT NULL,
    "attemptId" UUID NOT NULL,
    "status" "WorkspaceCheckpointStatus" NOT NULL DEFAULT 'CAPTURING',
    "baseCommit" TEXT NOT NULL,
    "eventSequence" BIGINT NOT NULL,
    "manifestVersion" INTEGER NOT NULL,
    "objectKey" TEXT,
    "objectVersion" TEXT,
    "sizeBytes" BIGINT,
    "sha256" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkspaceCheckpoint_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SessionAttempt_status_leaseExpiresAt_idx" ON "SessionAttempt"("status", "leaseExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "SessionAttempt_sessionId_generation_key" ON "SessionAttempt"("sessionId", "generation");

-- CreateIndex
CREATE INDEX "SessionEvent_sessionId_kind_consumedAt_sequence_idx" ON "SessionEvent"("sessionId", "kind", "consumedAt", "sequence");

-- CreateIndex
CREATE INDEX "WorkspaceCheckpoint_attemptId_status_eventSequence_idx" ON "WorkspaceCheckpoint"("attemptId", "status", "eventSequence");

-- CreateIndex
CREATE INDEX "Session_status_nextEligibleAt_createdAt_id_idx" ON "Session"("status", "nextEligibleAt", "createdAt", "id");

-- CreateIndex
CREATE INDEX "Session_userId_createdAt_id_idx" ON "Session"("userId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Session_userId_enqueueKey_key" ON "Session"("userId", "enqueueKey");

-- AddForeignKey
ALTER TABLE "SessionAttempt" ADD CONSTRAINT "SessionAttempt_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SessionEvent" ADD CONSTRAINT "SessionEvent_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkspaceCheckpoint" ADD CONSTRAINT "WorkspaceCheckpoint_attemptId_fkey" FOREIGN KEY ("attemptId") REFERENCES "SessionAttempt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A lease expiry fences writes, but only verified cleanup may end the attempt.
CREATE UNIQUE INDEX "SessionAttempt_one_live_per_session"
    ON "SessionAttempt" ("sessionId") WHERE "status" <> 'ENDED';

ALTER TABLE "WorkspaceCheckpoint" ADD CONSTRAINT "WorkspaceCheckpoint_ready_object"
    CHECK ("status" <> 'READY' OR (
        "objectKey" IS NOT NULL AND "objectKey" <> ''
        AND "objectVersion" IS NOT NULL AND "objectVersion" <> ''
        AND "sizeBytes" IS NOT NULL AND "sizeBytes" >= 0
        AND "sha256" IS NOT NULL AND "sha256" ~ '^[0-9a-f]{64}$'
    ));
