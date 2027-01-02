SELECT COALESCE(json_agg(DISTINCT "ec2InstanceId" ORDER BY "ec2InstanceId"), '[]'::json)
FROM "RunnerEnrollment"
WHERE "ec2InstanceId" = ANY(regexp_split_to_array(:'ids', '[[:space:]]+'))
  AND "ec2Account" = :'account' AND "ec2Region" = :'region' AND state = 'DRAINING';
