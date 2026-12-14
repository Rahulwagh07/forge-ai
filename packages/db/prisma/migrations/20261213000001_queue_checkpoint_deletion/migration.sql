CREATE TABLE "CheckpointDeletion" (
  "objectKey" TEXT NOT NULL,
  "objectVersion" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CheckpointDeletion_pkey" PRIMARY KEY ("objectKey", "objectVersion")
);
CREATE INDEX "CheckpointDeletion_createdAt_idx" ON "CheckpointDeletion" ("createdAt");
