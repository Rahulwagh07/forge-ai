ALTER TABLE "SessionAttempt" ADD COLUMN "sandboxReleaseSha256" TEXT,
  ADD CONSTRAINT "SessionAttempt_release_digest" CHECK (
    "sandboxReleaseSha256" IS NULL OR
    ("sandboxRunnerId" IS NOT NULL AND "sandboxReleaseSha256" ~ '^[0-9a-f]{64}$')
  );
