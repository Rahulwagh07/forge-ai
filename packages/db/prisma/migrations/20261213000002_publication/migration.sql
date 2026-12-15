-- CreateEnum
CREATE TYPE "PublicationState" AS ENUM ('APPROVED', 'PREPARING', 'CREATING_REF', 'CREATING_PR', 'PUBLISHED', 'BLOCKED', 'AMBIGUOUS');

-- AlterTable
ALTER TABLE "Session" ADD COLUMN     "publicationId" UUID;

-- CreateTable
CREATE TABLE "Publication" (
    "id" UUID NOT NULL,
    "sessionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "githubRepoId" BIGINT NOT NULL,
    "installationId" TEXT NOT NULL,
    "installationRevision" INTEGER NOT NULL,
    "fullName" TEXT NOT NULL,
    "base" TEXT NOT NULL,
    "baseCommit" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "checkpointId" UUID NOT NULL,
    "digest" TEXT NOT NULL,
    "reviewDigest" TEXT NOT NULL,
    "state" "PublicationState" NOT NULL DEFAULT 'APPROVED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "commitSha" TEXT,
    "prNumber" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Publication_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Publication_state_createdAt_idx" ON "Publication"("state", "createdAt");

-- CreateIndex
CREATE INDEX "Publication_sessionId_createdAt_idx" ON "Publication"("sessionId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Publication_githubRepoId_destination_key" ON "Publication"("githubRepoId", "destination");
