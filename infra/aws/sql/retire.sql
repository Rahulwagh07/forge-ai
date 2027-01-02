UPDATE "RunnerEnrollment" r SET state = 'RETIRED'
WHERE "ec2Account" = :'account' AND "ec2Region" = :'region'
  AND "ec2InstanceId" = :'instance' AND state = 'DRAINING'
  AND NOT EXISTS (SELECT FROM "SessionAttempt" a
    WHERE a."sandboxRunnerId" = r."runnerId" AND a.status <> 'ENDED');
