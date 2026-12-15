#!/usr/bin/env bash

validate_release() {
  jq -e '
    . as $r |
    (["EnvironmentName","AmiId","InstanceType","GuestBucketName","GuestBucketOwner",
      "GuestKmsKeyArn","GuestManifestVersion","GuestSignatureVersion"] as $fields |
      all($fields[]; $r[.] | type == "string" and test("^[a-zA-Z0-9_./:+@=-]+$"))) and
    (["GuestDigest","GuestKernelSha256","GuestRootfsSha256","GuestVerificationKey",
      "ApprovedRunnerRelease"] as $hashes |
      all($hashes[]; $r[.] | test("^[0-9a-f]{64}$"))) and
    (.EnvironmentName | test("^[a-z][a-z0-9-]{0,20}$")) and
    (.GuestBucketOwner | test("^[0-9]{12}$")) and
    ((.RunnerBinSha256 // "") | test("^$|^[0-9a-f]{64}$"))
  ' "$release" >/dev/null || die "Invalid runner release: $release"
  env_name=$(jq -r .EnvironmentName "$release")
  expected=$(jq -r .ApprovedRunnerRelease "$release")
  binary=$(jq -r '.RunnerBinSha256 // ""' "$release")
}

prepare_release() {
  local key value
  tar --sort=name --mtime=@0 --owner=0 --group=0 --mode=0644 -C "$DIR/runner" \
    -cf "$archive" bootstrap.sh ship-journal.sh forge-firecracker-enroll.service forge-journal.service
  digest=$(sha256sum "$archive" | cut -d' ' -f1)
  params=("BootstrapArchiveSha256=$digest" "RunnerBinSha256=$binary")
  for key in EnvironmentName AmiId InstanceType GuestBucketName GuestBucketOwner GuestKmsKeyArn \
      GuestManifestVersion GuestSignatureVersion GuestDigest GuestKernelSha256 GuestRootfsSha256 GuestVerificationKey; do
    value=$(jq -er --arg key "$key" '.[$key]' "$release")
    params+=("$key=$value")
  done
  local mapping
  for mapping in RunnerSubnets RunnerSecurityGroupId RunnerApiPort RunnerRoleName:RunnerTaskRoleName \
      RunnerInstanceProfileName RunnerTlsCaSecretArn:RunnerCaSecretArn RunnerServerCertSecretArn \
      RunnerServerKeySecretArn WorkerSigningPubSecretArn RunnerDrainPubSecretArn; do
    value=$(output "$foundation" "${mapping#*:}")
    params+=("${mapping%%:*}=$value")
  done
}

apply_release() {
  stack_deploy "$name" runners "${FORGE_RUNNER_DEPLOY_ROLE_ARN:-}" \
    "${params[@]}" --capabilities CAPABILITY_NAMED_IAM
}

deploy_release() {
  local previous bucket key deployed
  previous=$(stack "$name" optional)
  if [[ $previous == null ]]; then
    # Create the bucket with zero instances before the first upload.
    apply_release
    deployed=$(stack "$name")
  else
    deployed=$previous
  fi
  bucket=$(output "$deployed" ReleaseBucketName)
  if [[ -n $binary ]]; then
    key="runner-bin/$binary/forge-runner-bin.tar.gz"
    if [[ -n ${FORGE_RUNNER_ARCHIVE:-} ]]; then
      echo "$binary  $FORGE_RUNNER_ARCHIVE" | sha256sum --check --strict
      aws s3 cp "$FORGE_RUNNER_ARCHIVE" "s3://$bucket/$key" --only-show-errors
    else
      aws s3api head-object --bucket "$bucket" --key "$key" >/dev/null ||
        die "Provide the pinned binary archive via FORGE_RUNNER_ARCHIVE"
    fi
  fi
  aws s3 cp "$archive" "s3://$bucket/bootstrap/$digest.tar" --only-show-errors
  if [[ $previous != null ]]; then
    apply_release
    deployed=$(stack "$name")
  fi
  version=$(output "$deployed" LaunchTemplateVersion)
  template=$(output "$deployed" LaunchTemplateId)
}
