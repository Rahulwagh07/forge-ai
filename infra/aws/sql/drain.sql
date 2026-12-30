BEGIN;
SET LOCAL lock_timeout = '10s';
-- gset requires exactly one live boot. Missing enrollment must never authorize termination.
SELECT "runnerId" AS runner, "bootId" AS boot, pg_advisory_xact_lock(hashtextextended("runnerId"::text, 0))
FROM "RunnerEnrollment"
WHERE "ec2Account" = :'account' AND "ec2Region" = :'region'
  AND "ec2InstanceId" = :'instance' AND state <> 'RETIRED'
\gset
\if :automatic
  SELECT EXISTS (SELECT FROM "Session" WHERE status IN ('QUEUED', 'RUNNING'))
      OR EXISTS (SELECT FROM "SessionAttempt" WHERE status <> 'ENDED'
                 OR "endedAt" > timezone('UTC', now()) - interval '15 minutes') AS busy
  \gset
  \if :busy
    ROLLBACK;
    SELECT 'keep';
    \quit
  \endif
\endif
UPDATE "RunnerEnrollment" SET state = 'DRAINING'
WHERE "runnerId" = :'runner' AND "bootId" = :'boot' AND state = 'READY';
SELECT json_build_object('runner_id', r."runnerId", 'boot_id', r."bootId", 'active', count(a.id))
FROM "RunnerEnrollment" r
LEFT JOIN "SessionAttempt" a ON a."sandboxRunnerId" = r."runnerId"
  AND a."sandboxBootId" = r."bootId" AND a.status <> 'ENDED'
WHERE r."runnerId" = :'runner' AND r."bootId" = :'boot' AND r.state = 'DRAINING'
GROUP BY r."runnerId", r."bootId";
COMMIT;
