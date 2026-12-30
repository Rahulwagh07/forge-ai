-- VOLATILE gives the cap checks a fresh snapshot after waiting for other admissions.
CREATE FUNCTION forge_queue_full(owner_id text) RETURNS boolean
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  global_limit CONSTANT integer := 2000;
  owner_limit CONSTANT integer := 16;
BEGIN
  -- Keep the same lock order as older web tasks during rolling deployments.
  PERFORM pg_advisory_xact_lock(hashtextextended(owner_id, 1));
  PERFORM pg_advisory_xact_lock(2::bigint);
  RETURN EXISTS (
    SELECT FROM "Session" WHERE status = 'QUEUED' AND "publicationId" IS NULL
    OFFSET (global_limit - 1)
  ) OR EXISTS (
    SELECT FROM "Session" s
    JOIN "Repo" r ON r.id = s."repoId"
    JOIN "GithubInstallation" i ON i.id = r."installationId"
    WHERE s."userId" = owner_id AND s.status = 'QUEUED' AND s."publicationId" IS NULL
      AND i."userId" = owner_id AND i."revokedAt" IS NULL AND r."removedAt" IS NULL
    OFFSET (owner_limit - 1)
  );
END;
$$;
