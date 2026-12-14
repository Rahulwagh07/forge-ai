-- Legacy sessions used the fixed OpenCode model regardless of the provider enum.
ALTER TABLE "Session" ADD COLUMN "modelRoute" TEXT;
