ALTER TABLE "RunnerEnrollment"
  ADD COLUMN "ec2Account" TEXT,
  ADD COLUMN "ec2Region" TEXT,
  ADD COLUMN "ec2InstanceId" TEXT,
  ADD CONSTRAINT "RunnerEnrollment_ec2_binding" CHECK (
    num_nonnulls("ec2Account", "ec2Region", "ec2InstanceId") = 0 OR (
      num_nonnulls("ec2Account", "ec2Region", "ec2InstanceId") = 3
      AND "ec2Account" ~ '^[0-9]{12}$'
      AND "ec2Region" ~ '^[a-z0-9-]+$'
      AND "ec2InstanceId" ~ '^i-[0-9a-f]{17}$'
    )
  );

CREATE UNIQUE INDEX "RunnerEnrollment_one_live_boot_per_instance"
  ON "RunnerEnrollment" ("ec2Account", "ec2Region", "ec2InstanceId")
  WHERE "ec2InstanceId" IS NOT NULL AND "state" <> 'RETIRED';
