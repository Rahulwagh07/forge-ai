CREATE TYPE "RunnerBootState" AS ENUM ('READY', 'DRAINING', 'RETIRED');

CREATE TABLE "RunnerEnrollment" (
  "runnerId" UUID NOT NULL,
  "bootId" UUID NOT NULL,
  "releaseSha256" TEXT NOT NULL CHECK ("releaseSha256" ~ '^[0-9a-f]{64}$'),
  "state" "RunnerBootState" NOT NULL,
  "lastReadyAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("runnerId", "bootId")
);

CREATE UNIQUE INDEX "RunnerEnrollment_one_current_boot"
  ON "RunnerEnrollment" ("runnerId") WHERE "state" <> 'RETIRED';
