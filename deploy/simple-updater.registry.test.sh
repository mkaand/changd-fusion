#!/usr/bin/env bash
# Real registry + Docker integration. Run only on an isolated CI runner.
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT/deploy/simple-updater.sh"
require_commands
digest="$(discover_digest)"
ref="$IMAGE_REPOSITORY@$digest"
fixture="changd-retention-ci-$$"
tag="changd-retention-ci:$$"
# Refuse to run in an environment where this image was already present.
if docker image inspect "$ref" >/dev/null 2>&1; then
  die "integration_requires_clean_image_store"
  exit 1
fi
trap 'docker rm -v "$fixture" >/dev/null 2>&1 || :; docker image rm "$tag" >/dev/null 2>&1 || :; docker image rm "$ref" >/dev/null 2>&1 || :' EXIT
docker pull "$ref"
release="$(verified_release "$digest")"
local_release_matches "$release"
printf 'Docker image store: %s\n' "$(docker info --format '{{json .DriverStatus}}')"
printf 'Verified identity: %s\n' "$release"

# Stopped containers are still consumers. No container will be started.
docker create --name "$fixture" "$ref" >/dev/null
if remove_verified_release "$release"; then die "removed_stopped_container_image"; exit 1; fi
docker image inspect "$ref" >/dev/null
docker rm -v "$fixture" >/dev/null

# Explicit aliases must protect the image even with no consumers.
docker image tag "$ref" "$tag"
if remove_verified_release "$release"; then die "removed_tagged_image"; exit 1; fi
docker image inspect "$ref" >/dev/null
docker image rm "$tag" >/dev/null

# An exclusive unused immutable reference must be removable without force.
docker image inspect "$ref" >/dev/null
remove_verified_release "$release"
if docker image inspect "$ref" >/dev/null 2>&1; then die "unused_reference_still_present"; exit 1; fi
remove_verified_release "$release" # already absent is idempotent
echo "Real immutable registry identity, stopped-container/tag protection and targeted cleanup: PASS"
