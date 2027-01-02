SELECT count(DISTINCT "ec2InstanceId") FROM "RunnerEnrollment"
WHERE "ec2InstanceId" = ANY(regexp_split_to_array(:'ids', '[[:space:]]+'))
  AND "ec2Account" = :'account' AND "ec2Region" = :'region' AND "releaseSha256" = :'release'
  AND state = 'READY' AND "lastReadyAt" > timezone('UTC', clock_timestamp()) - interval '12 seconds';
