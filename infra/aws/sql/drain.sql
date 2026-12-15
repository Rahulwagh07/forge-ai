-- Keep the runner discoverable for cleanup while preventing new reservations.
BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtextextended("runnerId"::text, 0))
FROM "RunnerEnrollment"
WHERE "ec2InstanceId" = :'instance' AND state <> 'RETIRED'
\g /dev/null
UPDATE "RunnerEnrollment" SET state = 'DRAINING'
WHERE "ec2InstanceId" = :'instance' AND state = 'READY';
SELECT count(*) FROM "SessionAttempt" a JOIN "RunnerEnrollment" r
  ON a."sandboxRunnerId" = r."runnerId" AND a."sandboxBootId" = r."bootId"
WHERE r."ec2InstanceId" = :'instance' AND a.status <> 'ENDED';
COMMIT;
