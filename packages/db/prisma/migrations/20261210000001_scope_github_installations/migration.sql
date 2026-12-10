ALTER TABLE "GithubInstallation" ADD COLUMN "revokedAt" TIMESTAMP(3);
ALTER TABLE "GithubInstallation" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Repo" ADD COLUMN "removedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "Repo_installationId_githubRepoId_key"
    ON "Repo" ("installationId", "githubRepoId");
DROP INDEX "Repo_githubRepoId_key";

CREATE TABLE "GithubWebhookDelivery" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "GithubLinkState" (
    "digest" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "installationId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "GithubLinkState_expiresAt_idx" ON "GithubLinkState" ("expiresAt");

CREATE TABLE "WebRateLimit" (
    "userId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "windowStart" BIGINT NOT NULL,
    "count" INTEGER NOT NULL,
    PRIMARY KEY ("userId", "scope")
);
