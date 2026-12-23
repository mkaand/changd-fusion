#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

readonly IMAGE_REPOSITORY="ghcr.io/mkaand/changd-fusion"
readonly SOURCE_REPOSITORY="https://github.com/mkaand/changd-fusion"
readonly EXPECTED_PROJECT_NAME="changd-fusion"
readonly EXPECTED_CONTAINER_NAME="changd-fusion"
readonly EXPECTED_DATA_VOLUME="changd-fusion-data"
readonly EXPECTED_NETWORK="changd-fusion_default"
readonly GITHUB_COMMIT_API="https://api.github.com/repos/mkaand/changd-fusion/commits/master"
readonly REGISTRY_TOKEN_URL="https://ghcr.io/token?service=ghcr.io&scope=repository%3Amkaand%2Fchangd-fusion%3Apull"
readonly REGISTRY_MANIFEST_URL="https://ghcr.io/v2/mkaand/changd-fusion/manifests/master"
readonly DIGEST_PATTERN='^sha256:[0-9a-f]{64}$'
readonly SHA_PATTERN='^[0-9a-f]{40}$'

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die() { log "BLOCKED: $*"; return 1; }

require_commands() {
  local command
  for command in docker curl jq flock df sort mktemp sha256sum sync; do
    command -v "$command" >/dev/null || die "missing_command:$command" || return
  done
  docker compose version >/dev/null 2>&1 || die "docker_compose_v2_unavailable"
}

validate_config() {
  : "${FUSION_PROJECT_NAME:?FUSION_PROJECT_NAME is required}"
  : "${FUSION_PROJECT_DIR:?FUSION_PROJECT_DIR is required}"
  : "${FUSION_COMPOSE_FILES:?FUSION_COMPOSE_FILES is required}"
  : "${FUSION_CONTRACT_FILE:?FUSION_CONTRACT_FILE is required}"
  : "${FUSION_STATE_DIR:?FUSION_STATE_DIR is required}"
  : "${FUSION_HEALTH_URL:?FUSION_HEALTH_URL is required}"
  [[ "$FUSION_PROJECT_NAME" =~ ^[a-z0-9][a-z0-9_-]{1,62}$ ]] || die "invalid_project_name" || return
  [[ "$FUSION_PROJECT_NAME" == "$EXPECTED_PROJECT_NAME" ]] || die "unexpected_project_name" || return
  [[ "$FUSION_PROJECT_DIR" = /* && -d "$FUSION_PROJECT_DIR" ]] || die "invalid_project_directory" || return
  [[ "$FUSION_CONTRACT_FILE" = /* && "$FUSION_STATE_DIR" = /* ]] || die "state_paths_must_be_absolute" || return
  [[ "$FUSION_HEALTH_URL" =~ ^http://127\.0\.0\.1:([1-9][0-9]{0,4})/api/v1/health$ ]] || die "invalid_health_url" || return
  local health_port="${BASH_REMATCH[1]}"
  (( health_port <= 65535 )) || die "invalid_health_port" || return
  FUSION_MIN_FREE_MB="${FUSION_MIN_FREE_MB:-2048}"
  [[ "$FUSION_MIN_FREE_MB" =~ ^[1-9][0-9]*$ ]] || die "invalid_minimum_disk_space" || return
  FUSION_SINGLE_IMAGE_RETENTION="${FUSION_SINGLE_IMAGE_RETENTION:-0}"
  [[ "$FUSION_SINGLE_IMAGE_RETENTION" =~ ^[01]$ ]] || die "invalid_retention_setting" || return
  IFS=: read -r -a COMPOSE_FILES <<<"$FUSION_COMPOSE_FILES"
  (( ${#COMPOSE_FILES[@]} >= 2 )) || die "base_and_ghcr_compose_files_required" || return
  local file
  for file in "${COMPOSE_FILES[@]}"; do
    [[ "$file" = /* && -f "$file" && -r "$file" ]] || die "invalid_compose_file" || return
  done
  [[ "${COMPOSE_FILES[-1]}" == *docker-compose.ghcr.yml ]] || die "ghcr_override_must_be_last" || return
}

compose() {
  local args=(compose --project-name "$FUSION_PROJECT_NAME" --project-directory "$FUSION_PROJECT_DIR") file
  for file in "${COMPOSE_FILES[@]}"; do args+=(-f "$file"); done
  docker "${args[@]}" "$@"
}

atomic_write() {
  local destination="$1" mode="${2:-600}" directory temporary
  directory="$(dirname "$destination")"
  mkdir -p -m 700 "$directory" || return
  temporary="$(mktemp "$directory/.tmp.XXXXXX")" || return
  if ! cat >"$temporary" || ! chmod "$mode" "$temporary" || ! sync -f "$temporary" || ! mv -f "$temporary" "$destination"; then
    rm -f "$temporary"
    return 1
  fi
  # A rename alone does not guarantee persistence after power loss.
  sync -f "$directory"
}

container_id() {
  local ids
  ids="$(FUSION_IMAGE_REF="${1:-$IMAGE_REPOSITORY:master}" compose ps -aq fusion)"
  [[ -n "$ids" && "$(wc -l <<<"$ids")" -eq 1 ]] || die "fusion_container_missing_or_ambiguous" || return
  printf '%s\n' "$ids"
}

compose_preflight() {
  local services
  services="$(FUSION_IMAGE_REF="$IMAGE_REPOSITORY:master" compose config --services)"
  [[ "$services" == "fusion" ]] || die "unexpected_compose_services" || return
  FUSION_IMAGE_REF="$IMAGE_REPOSITORY:master" compose config --format json \
    | jq -e --arg project "$EXPECTED_PROJECT_NAME" --arg container "$EXPECTED_CONTAINER_NAME" \
      --arg volume "$EXPECTED_DATA_VOLUME" --arg network "$EXPECTED_NETWORK" '
      .name == $project and
      (.services | keys) == ["fusion"] and
      .services.fusion.container_name == $container and
      (.services.fusion.volumes | length) == 1 and
      (.services.fusion.volumes[0].target == "/data" and .services.fusion.volumes[0].type == "volume") and
      .volumes[.services.fusion.volumes[0].source].name == $volume and
      (.services.fusion.networks | keys) == ["default"] and
      .networks.default.name == $network and
      (.services.fusion.ports | length) == 1 and
      (.services.fusion.ports[0].host_ip == "127.0.0.1") and
      (.services.fusion.ports[0].target == 3000) and
      (.services.fusion.ports[0].protocol == "tcp")
    ' >/dev/null || die "unsafe_compose_contract"
}

runtime_contract() {
  local id inspect compose_json
  id="$(container_id)" || return
  inspect="$(docker inspect "$id")" || return
  compose_json="$(FUSION_IMAGE_REF="$IMAGE_REPOSITORY:master" compose config --format json)" || return
  jq -n -S --argjson inspect "$inspect" --argjson compose "$compose_json" '
    ($inspect[0]) as $i |
    ($compose.services.fusion.environment // {}) as $declared_env |
    ($i.Config.Env | map(split("=") | {(.[0]): (.[1:] | join("="))}) | add) as $actual_env |
    {
      format: 1,
      project: $i.Config.Labels["com.docker.compose.project"],
      service: $i.Config.Labels["com.docker.compose.service"],
      container_name: ($i.Name | ltrimstr("/")),
      data_mount: ($i.Mounts | map(select(.Destination == "/data") | {type:.Type,source:.Name,destination:.Destination,rw:.RW})),
      ports: ($i.NetworkSettings.Ports | to_entries | map({container:.key,bindings:(.value // [] | map({host_ip:.HostIp,host_port:.HostPort}))})),
      networks: ($i.NetworkSettings.Networks | keys | sort),
      environment: ($declared_env | keys | sort | map({key:.,value:$actual_env[.]})),
      security_opt: ($i.HostConfig.SecurityOpt // [] | sort),
      memory: $i.HostConfig.Memory,
      pids_limit: $i.HostConfig.PidsLimit,
      shm_size: $i.HostConfig.ShmSize,
      restart: $i.HostConfig.RestartPolicy.Name
    }
  '
}

validate_contract_shape() {
  jq -e --arg project "$EXPECTED_PROJECT_NAME" --arg container "$EXPECTED_CONTAINER_NAME" \
    --arg volume "$EXPECTED_DATA_VOLUME" --arg network "$EXPECTED_NETWORK" --arg health "$FUSION_HEALTH_URL" '
    .format == 1 and .project == $project and .service == "fusion" and .container_name == $container and
    (.data_mount | length) == 1 and .data_mount[0].type == "volume" and
    .data_mount[0].source == $volume and .data_mount[0].destination == "/data" and .data_mount[0].rw == true and
    (.ports | length) == 1 and .ports[0].container == "3000/tcp" and
    (.ports[0].bindings | length) == 1 and .ports[0].bindings[0].host_ip == "127.0.0.1" and
    ($health == ("http://127.0.0.1:" + .ports[0].bindings[0].host_port + "/api/v1/health")) and
    .networks == [$network] and
    (.security_opt | any(startswith("seccomp="))) and
    .pids_limit > 0 and .memory > 0 and .shm_size > 0 and
    .restart == "unless-stopped"
  ' >/dev/null
}

snapshot_contract() {
  compose_preflight || return
  local contract
  contract="$(runtime_contract)" || return
  validate_contract_shape <<<"$contract" || die "unsafe_runtime_contract" || return
  atomic_write "$FUSION_CONTRACT_FILE" 600 <<<"$contract"
  log "Runtime contract recorded; review it before enabling the timer."
}

verify_contract() {
  [[ -f "$FUSION_CONTRACT_FILE" ]] || die "runtime_contract_missing" || return
  local expected actual
  expected="$(jq -cS . "$FUSION_CONTRACT_FILE")" || die "runtime_contract_invalid" || return
  actual="$(runtime_contract | jq -cS .)" || return
  validate_contract_shape <<<"$actual" || die "unsafe_runtime_contract" || return
  [[ "$expected" == "$actual" ]] || die "runtime_contract_mismatch"
}

target_compose_contract() {
  local digest="$1" compose_json
  [[ "$digest" =~ $DIGEST_PATTERN ]] || die "invalid_target_digest" || return
  compose_json="$(FUSION_IMAGE_REF="$IMAGE_REPOSITORY@$digest" compose config --format json)" || return
  jq -n -S --argjson compose "$compose_json" --arg project_dir "$FUSION_PROJECT_DIR" \
    --arg image "$IMAGE_REPOSITORY@$digest" '
    ($compose.services.fusion) as $service |
    if ($service.image != $image) then error("target_image_mismatch") else
      {
        format: 1,
        project: $compose.name,
        service: "fusion",
        container_name: $service.container_name,
        data_mount: ($service.volumes | map(select(.target == "/data") | {
          type:.type,source:$compose.volumes[.source].name,destination:.target,rw:(.read_only != true)
        })),
        ports: ($service.ports | map({
          container:((.target|tostring) + "/" + .protocol),
          bindings:[{host_ip:.host_ip,host_port:.published}]
        })),
        networks: ($service.networks | keys | map($compose.networks[.].name) | sort),
        environment: (($service.environment // {}) | to_entries | sort_by(.key)),
        security_opt: (($service.security_opt // []) | map(
          if startswith("seccomp=./") then "seccomp=" + $project_dir + "/" + ltrimstr("seccomp=./") else . end
        ) | sort),
        memory: ($service.mem_limit | tonumber),
        pids_limit: $service.pids_limit,
        shm_size: ($service.shm_size | tonumber),
        restart: $service.restart
      }
    end
  '
}

normalize_seccomp_contract() {
  local contract="$1" option profile normalized options=()
  while IFS= read -r option; do
    if [[ "$option" != seccomp=* ]]; then
      options+=("$option")
      continue
    fi

    profile="${option#seccomp=}"
    if [[ "$profile" == \{* ]]; then
      normalized="$(jq -ceS 'if type == "object" then . else error("invalid_seccomp_profile") end' <<<"$profile")" \
        || die "invalid_seccomp_profile" || return
    else
      [[ "$profile" = /* && -f "$profile" && -r "$profile" ]] \
        || die "invalid_seccomp_profile_path" || return
      normalized="$(jq -ceS 'if type == "object" then . else error("invalid_seccomp_profile") end' "$profile")" \
        || die "invalid_seccomp_profile" || return
    fi
    options+=("seccomp=$normalized")
  done < <(jq -er '.security_opt[] | strings' <<<"$contract") || return

  normalized="$(jq -cn --args '$ARGS.positional | sort' "${options[@]}")" || return
  jq -cS --argjson security_opt "$normalized" '.security_opt = $security_opt' <<<"$contract"
}

verify_target_contract() {
  local digest="$1" expected target normalized_expected normalized_target
  [[ -f "$FUSION_CONTRACT_FILE" ]] || die "runtime_contract_missing" || return
  expected="$(jq -cS . "$FUSION_CONTRACT_FILE")" || die "runtime_contract_invalid" || return
  target="$(target_compose_contract "$digest" | jq -cS .)" || return
  validate_contract_shape <<<"$target" || die "unsafe_target_compose_contract" || return
  normalized_expected="$(normalize_seccomp_contract "$expected")" || return
  normalized_target="$(normalize_seccomp_contract "$target")" || return
  [[ "$normalized_expected" == "$normalized_target" ]] || die "target_compose_contract_mismatch"
}

sqlite_baseline() {
  local id
  id="$(container_id)" || return
  docker exec "$id" node -e '
    const {DatabaseSync}=require("node:sqlite");
    const db=new DatabaseSync("/data/fusion.sqlite",{readOnly:true});
    const scalar=(sql)=>db.prepare(sql).get();
    const integrity=scalar("PRAGMA integrity_check").integrity_check;
    const schema=db.prepare("SELECT value FROM metadata WHERE key=?").get("schema_version")?.value;
    console.log(JSON.stringify({integrity,schema}));db.close();
  ' | jq -ce 'if (.integrity == "ok" and (.schema | test("^[0-9]+$"))) then . else error("invalid_sqlite_state") end'
}

sqlite_compatible() {
  local before="$1" after="$2"
  jq -en --argjson before "$before" --argjson after "$after" '
    $before.integrity == "ok" and $after.integrity == "ok" and
    ($before.schema | test("^[0-9]+$")) and $after.schema == $before.schema
  ' >/dev/null
}

wait_healthy() {
  local expected_digest="$1" id status body attempt
  for attempt in $(seq 1 30); do
    id="$(container_id 2>/dev/null || true)"
    if [[ -n "$id" ]]; then
      status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || true)"
      if [[ "$status" == healthy ]]; then
        body="$(curl --fail --silent --show-error --max-time 5 "$FUSION_HEALTH_URL" 2>/dev/null || true)"
        if jq -e '.status == "ok" and .store == "sqlite"' <<<"$body" >/dev/null 2>&1 \
           && current_digest | grep -qx "$expected_digest"; then
          return 0
        fi
      fi
    fi
    sleep 2
  done
  return 1
}

current_digest() {
  local id image_id
  id="$(container_id)" || return
  image_id="$(docker inspect --format '{{.Image}}' "$id")" || return
  docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image_id" \
    | awk -v prefix="$IMAGE_REPOSITORY@" 'index($0,prefix)==1 {print substr($0,length(prefix)+1)}' | sort -u
}

image_metadata() {
  local digest="$1"
  [[ "$digest" =~ $DIGEST_PATTERN ]] || die "invalid_image_digest" || return
  docker image inspect "$IMAGE_REPOSITORY@$digest" | jq -ce --arg digest "$digest" --arg source "$SOURCE_REPOSITORY" '
    .[0] as $i |
    if (
      ($i.RepoDigests | any(. == ("ghcr.io/mkaand/changd-fusion@" + $digest))) and
      $i.Os == "linux" and $i.Architecture == "amd64" and
      $i.Config.Labels["org.opencontainers.image.source"] == $source and
      ($i.Config.Labels["org.opencontainers.image.revision"] | test("^[0-9a-f]{40}$")) and
      ($i.Config.Labels["org.opencontainers.image.version"] | test("^[0-9]+\\.[0-9]+\\.[0-9]+$")) and
      ($i.Config.Labels["io.changd-fusion.sqlite-schema"] | test("^[0-9]+$"))
    ) then
      {digest:$digest,revision:$i.Config.Labels["org.opencontainers.image.revision"],version:$i.Config.Labels["org.opencontainers.image.version"],schema:$i.Config.Labels["io.changd-fusion.sqlite-schema"],image_id:$i.Id}
    else error("invalid_image_metadata") end
  '
}

discover_digest() {
  local token headers body digest
  token="$(curl --fail --silent --show-error --max-time 20 "$REGISTRY_TOKEN_URL" | jq -er '.token')" \
    || die "anonymous_ghcr_access_unavailable" || return
  headers="$(mktemp)"; body="$(mktemp)"
  if ! curl --fail --silent --show-error --max-time 30 --max-redirs 0 \
      -H "Authorization: Bearer $token" \
      -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
      -D "$headers" -o "$body" "$REGISTRY_MANIFEST_URL"; then
    rm -f "$headers" "$body"; unset token
    die "anonymous_ghcr_manifest_unavailable"; return
  fi
  digest="$(parse_digest_header "$headers")" || {
    rm -f "$headers" "$body"; unset token
    die "registry_digest_missing"; return
  }
  rm -f "$headers" "$body"; unset token
  printf '%s\n' "$digest"
}

parse_digest_header() {
  local headers="$1" values
  [[ -f "$headers" ]] || return 1
  values="$(awk '
    {
      sub(/\r$/, "", $0)
      name=$0
      sub(/:.*/, "", name)
      if (tolower(name) == "docker-content-digest") {
        value=$0
        sub(/^[^:]*:[[:space:]]*/, "", value)
        print value
      }
    }
  ' "$headers")"
  [[ -n "$values" && "$(wc -l <<<"$values")" -eq 1 && "$values" =~ $DIGEST_PATTERN ]] || return 1
  printf '%s\n' "$values"
}

trusted_master_sha() {
  local sha
  sha="$(curl --fail --silent --show-error --max-time 20 \
    -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \
    "$GITHUB_COMMIT_API" | jq -er '.sha')" || die "github_master_unavailable" || return
  [[ "$sha" =~ $SHA_PATTERN ]] || die "invalid_github_master_sha" || return
  printf '%s\n' "$sha"
}

check_disk() {
  local available root path driver store_paths=()
  root="$(docker info --format '{{.DockerRootDir}}')" || return
  [[ "$root" == /* && -d "$root" ]] || die "docker_root_unavailable" || return
  driver="$(docker info --format '{{json .DriverStatus}}')" || return
  jq -e 'type == "array" or . == null' <<<"$driver" >/dev/null || return
  store_paths=("$FUSION_PROJECT_DIR" "$root")
  if jq -e 'any(.[]?; .[0] == "driver-type" and .[1] == "io.containerd.snapshotter.v1")' <<<"$driver" >/dev/null; then
    path="${FUSION_CONTAINERD_STORE_DIR:-/var/lib/containerd}"
    [[ "$path" == /* && -d "$path" ]] || die "containerd_store_directory_unavailable" || return
    store_paths+=("$path")
  fi
  for path in "${store_paths[@]}"; do
    available="$(df -Pk "$path" | awk 'NR==2 {print int($4/1024)}')" || return
    [[ "$available" =~ ^[0-9]+$ ]] || die "disk_space_unknown" || return
    (( available >= FUSION_MIN_FREE_MB )) || die "insufficient_disk_space" || return
  done
}

load_state() {
  STATE_FILE="$FUSION_STATE_DIR/state.json"
  [[ -f "$STATE_FILE" ]] || die "bootstrap_required" || return
  STATE="$(jq -ce "$RELEASE_FILTER"'
    if (
      .format == 1 and (.healthy_digest | test("^sha256:[0-9a-f]{64}$")) and
      (.version | test("^[0-9]+\\.[0-9]+\\.[0-9]+$")) and
      (.failed_digests | type == "array") and
      all(.failed_digests[]; test("^sha256:[0-9a-f]{64}$")) and
      (.previous_digest == null or (.previous_digest | test("^sha256:[0-9a-f]{64}$"))) and
      (.baseline | type == "object") and .baseline.integrity == "ok" and
      (.baseline.schema | test("^[0-9]+$")) and
      ((.recovery_required // false) | type == "boolean") and
      (if has("history") then .history else {} end | type == "object" and all(to_entries[]; (.value | release) and .key == .value.digest and (.value.accepted | type == "boolean"))) and
      (if has("pending_cleanup") then .pending_cleanup else [] end | type == "array" and all(.[]; digest) and length == (unique | length)) and
      (. as $state | all((.pending_cleanup // [])[]; $state.history[.] != null and . != $state.healthy_digest)) and
      (if has("legacy_digests") then .legacy_digests else [] end | type == "array" and all(.[]; digest) and length == (unique | length)) and
      ((.last_transaction // null) == null or (.last_transaction | type == "object" and (.id | test("^[a-zA-Z0-9]{12}$")) and (.outcome | IN("committed","rolled_back","aborted"))))
    ) then . else error("invalid_updater_state") end
  ' "$STATE_FILE")" || die "invalid_updater_state"
}

assert_state_deployable() {
  jq -e '(.recovery_required // false) == false' <<<"$STATE" >/dev/null \
    || die "recovery_required_manual_validation_required"
}

write_state() { atomic_write "$STATE_FILE" 600 <<<"$1"; }

bootstrap_state() {
  verify_contract || return
  local digest metadata baseline state
  digest="$(current_digest)" || return
  [[ "$digest" =~ $DIGEST_PATTERN ]] || die "current_image_is_not_immutable_ghcr_digest" || return
  verify_target_contract "$digest" || die "bootstrap_target_contract_mismatch" || return
  metadata="$(image_metadata "$digest")" || return
  baseline="$(sqlite_baseline)" || return
  [[ "$(jq -r .schema <<<"$metadata")" == "$(jq -r .schema <<<"$baseline")" ]] \
    || die "bootstrap_image_schema_mismatch" || return
  wait_healthy "$digest" || die "current_deployment_unhealthy" || return
  STATE_FILE="$FUSION_STATE_DIR/state.json"
  state="$(jq -n --arg digest "$digest" --arg version "$(jq -r .version <<<"$metadata")" --argjson baseline "$baseline" \
    '{format:1,healthy_digest:$digest,previous_digest:null,version:$version,failed_digests:[],baseline:$baseline,updated_at:(now|todateiso8601)}')"
  write_state "$state" || return
  log "Initial immutable deployment state recorded; the timer remains disabled."
}

recover_state() {
  verify_contract || return
  load_state || return
  jq -e '.recovery_required == true' <<<"$STATE" >/dev/null \
    || die "recovery_state_not_set" || return
  local digest metadata sqlite previous state
  digest="$(current_digest)" || return
  [[ "$digest" =~ $DIGEST_PATTERN ]] || die "current_image_is_not_immutable_ghcr_digest" || return
  metadata="$(image_metadata "$digest")" || return
  sqlite="$(sqlite_baseline)" || return
  [[ "$(jq -r .schema <<<"$metadata")" == "$(jq -r .schema <<<"$sqlite")" ]] \
    || die "recovered_image_schema_mismatch" || return
  wait_healthy "$digest" || die "recovered_deployment_unhealthy" || return
  previous="$(jq -c --arg digest "$digest" 'if .healthy_digest == $digest then .previous_digest else .healthy_digest end' <<<"$STATE")"
  state="$(jq --arg digest "$digest" --arg version "$(jq -r .version <<<"$metadata")" \
    --argjson sqlite "$sqlite" --argjson previous "$previous" '
      .healthy_digest=$digest | .previous_digest=$previous |
      .version=$version | .baseline=$sqlite | del(.recovery_required) |
      .recovered_at=(now|todateiso8601) | .updated_at=(now|todateiso8601)
    ' <<<"$STATE")"
  # Preserve existing history, but revalidate any recovered active image
  # before accepting it into retention metadata.
  metadata="$(verified_release "$digest")" || return
  state="$(remember_release "$state" "$metadata" true)" || return
  state="$(jq -c '.healthy_digest as $active | .pending_cleanup = ((.pending_cleanup // []) | map(select(. != $active)))' <<<"$state")" || return
  write_state "$state" || return
  log "Recovery state validated and cleared; review before restarting the timer."
}

apply_digest() {
  local digest="$1"
  [[ "$digest" =~ $DIGEST_PATTERN ]] || die "invalid_apply_digest" || return
  FUSION_IMAGE_REF="$IMAGE_REPOSITORY@$digest" compose up -d --no-build --no-deps --pull never fusion
}

notify() {
  local kind="$1" message="$2"
  if [[ -z "${FUSION_TELEGRAM_BOT_TOKEN:-}" && -z "${FUSION_TELEGRAM_CHAT_ID:-}" ]]; then return 0; fi
  if [[ -z "${FUSION_TELEGRAM_BOT_TOKEN:-}" || -z "${FUSION_TELEGRAM_CHAT_ID:-}" ]]; then
    log "Telegram notification skipped: incomplete configuration"; return 0
  fi
  if [[ ! "$FUSION_TELEGRAM_BOT_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] \
     || [[ ! "$FUSION_TELEGRAM_CHAT_ID" =~ ^-?[0-9]+$ ]]; then
    log "Telegram notification skipped: invalid configuration"; return 0
  fi
  local result=0
  curl --fail --silent --show-error --max-time 10 \
    --data-urlencode "chat_id=$FUSION_TELEGRAM_CHAT_ID" \
    --data-urlencode "text=Changd Fusion $kind: $message" \
    --config - >/dev/null <<EOF || result=$?
url = "https://api.telegram.org/bot${FUSION_TELEGRAM_BOT_TOKEN}/sendMessage"
EOF
  (( result == 0 )) || log "Telegram notification delivery failed"
}

# Durable state is backward-compatible with format 1. Only releases verified
# against an immutable registry manifest enter history or the cleanup queue.
readonly RELEASE_FILTER='
  def digest: type == "string" and test("^sha256:[0-9a-f]{64}$");
  def release: type == "object" and (.digest | digest) and
    (.manifest_digest | digest) and (.config_digest | digest) and
    (.revision | type == "string" and test("^[0-9a-f]{40}$")) and
    (.version | type == "string" and test("^[0-9]+\\.[0-9]+\\.[0-9]+$")) and
    (.schema | type == "string" and test("^[0-9]+$"));
'

# Resolve and hash the actual immutable OCI/Docker manifest bytes. An index
# must contain exactly one linux/amd64 image; attestation descriptors are ignored.
fetch_manifest() {
  local digest="$1" token="$2" file actual
  [[ "$digest" =~ $DIGEST_PATTERN ]] || return 1
  file="$(mktemp)" || return
  if ! curl --fail --silent --show-error --max-time 30 --max-redirs 0 \
      -H "Authorization: Bearer $token" \
      -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
      -o "$file" "${REGISTRY_MANIFEST_URL%/master}/$digest"; then
    rm -f "$file"; return 1
  fi
  actual="$(sha256sum "$file")" || { rm -f "$file"; return 1; }
  if [[ "sha256:${actual%% *}" != "$digest" ]]; then rm -f "$file"; return 1; fi
  jq -ce . "$file" || { rm -f "$file"; return 1; }
  rm -f "$file"
}

registry_identity() {
  local digest="$1" token manifest child config
  token="$(curl --fail --silent --show-error --max-time 20 "$REGISTRY_TOKEN_URL" | jq -er '.token')" || return
  manifest="$(fetch_manifest "$digest" "$token")" || return
  child="$digest"
  case "$(jq -r .mediaType <<<"$manifest")" in
    application/vnd.oci.image.index.v1+json|application/vnd.docker.distribution.manifest.list.v2+json)
      child="$(jq -er 'select(.schemaVersion == 2) | [.manifests[] | select(.platform.os == "linux" and .platform.architecture == "amd64" and (.platform.variant // "") == "")] | if length == 1 then .[0].digest else error("ambiguous_platform") end' <<<"$manifest")" || return
      manifest="$(fetch_manifest "$child" "$token")" || return ;;
  esac
  config="$(jq -er '
    select(.schemaVersion == 2 and (.mediaType | IN("application/vnd.oci.image.manifest.v1+json","application/vnd.docker.distribution.manifest.v2+json"))) |
    .config.digest | select(test("^sha256:[0-9a-f]{64}$"))
  ' <<<"$manifest")" || return
  [[ "$child" =~ $DIGEST_PATTERN ]] || return 1
  jq -cn --arg manifest "$child" --arg config "$config" '{manifest_digest:$manifest,config_digest:$config}'
}

verified_release() {
  local digest="$1" metadata identity result
  metadata="$(image_metadata "$digest")" || return
  identity="$(registry_identity "$digest")" || return
  # Classic stores identify an image by OCI config; containerd-backed stores
  # can expose its manifest/index identity instead. Accept only the verified
  # registry chain, never infer config identity from a listing or tag.
  result="$(jq -ce --argjson identity "$identity" '
    . as $m | select(.image_id | IN($m.digest,$identity.manifest_digest,$identity.config_digest)) |
    del(.image_id) + $identity
  ' <<<"$metadata")" || return
  jq -ce "$RELEASE_FILTER"'select(release)' <<<"$result"
}

local_release_matches() {
  local release="$1" metadata
  metadata="$(image_metadata "$(jq -er .digest <<<"$release")")" || return
  jq -e --argjson saved "$release" '
    . as $m | (.image_id | IN($saved.digest,$saved.manifest_digest,$saved.config_digest)) and
    ([.digest,.revision,.version,.schema] == [$saved.digest,$saved.revision,$saved.version,$saved.schema])
  ' <<<"$metadata" >/dev/null
}

same_release() {
  local a="$1" b="$2"
  [[ "$(jq -cS 'del(.accepted)' <<<"$a")" == "$(jq -cS 'del(.accepted)' <<<"$b")" ]]
}

state_hash() { jq -cS . <<<"$1" | sha256sum | awk '{print $1}'; }
journal_path() { printf '%s/transaction.json
' "$FUSION_STATE_DIR"; }
write_journal() { atomic_write "$(journal_path)" 600 <<<"$1"; }
clear_journal() {
  rm -f "$(journal_path)" || return
  sync -f "$FUSION_STATE_DIR"
}

load_journal() {
  JOURNAL="$(jq -ce "$RELEASE_FILTER"'
    select(.format == 1 and (.id | test("^[a-zA-Z0-9]{12}$")) and
      (.state_hash | test("^[0-9a-f]{64}$")) and (.old | release) and
      (.target | digest) and .target != .old.digest and
      (.intent | IN("update","rollback")) and
      (.phase | IN("pulling","prepared")) and (.candidate_preexisting | type == "boolean") and ((.blocked // false) | type == "boolean") and
      (.before | .integrity == "ok" and (.schema | test("^[0-9]+$"))) and
      .old.schema == .before.schema and
      (if .phase == "prepared" then (.candidate | release) and .candidate.digest == .target and .candidate.schema == .before.schema
       else .candidate == null end))
  ' "$(journal_path)")" || die "invalid_transaction_journal"
}

remember_release() {
  local state="$1" release="$2" accepted="$3"
  jq -c --argjson r "$release" --argjson accepted "$accepted" '
    .history = (.history // {}) |
    if .history[$r.digest] != null and (.history[$r.digest] | del(.accepted)) != ($r | del(.accepted)) then error("immutable_history_conflict")
    else .history[$r.digest] = ($r + {accepted:($accepted or (.history[$r.digest].accepted // false))}) end
  ' <<<"$state"
}

queue_release() {
  local state="$1" digest="$2"
  jq -c --arg digest "$digest" '
    .pending_cleanup = ((.pending_cleanup // []) + [$digest] | unique)
  ' <<<"$state" | jq -c '.healthy_digest as $active | .pending_cleanup |= map(select(. != $active))'
}

# Verify live identity, health, runtime and SQLite before trusting a commit,
# rollback, journal recovery or cleanup. No registry lookup needed for local rollback.
validate_live() {
  local release="$1" baseline="$2" digest after
  digest="$(jq -er .digest <<<"$release")" || return
  local_release_matches "$release" || return
  [[ "$(current_digest)" == "$digest" ]] || return 1
  wait_healthy "$digest" && verify_contract && verify_target_contract "$digest" || return
  after="$(sqlite_baseline)" || return
  sqlite_compatible "$baseline" "$after" || return
  printf '%s
' "$after"
}

# Return success only when a queued immutable reference is absent or removed.
# Preserve mutable tags, other aliases, foreign ownership, failed inventory, all
# running/stopped container references and any ambiguity. No force or prune.
remove_verified_release() {
  local saved="$1" digest ref inventory actual inspected ids id container identity
  digest="$(jq -er .digest <<<"$saved")" || return
  ref="$IMAGE_REPOSITORY@$digest"
  if ! inspected="$(docker image inspect "$ref" 2>/dev/null)"; then
    inventory="$(docker image ls "$IMAGE_REPOSITORY" --digests --no-trunc --format '{{.Digest}}')" || return
    if grep -Fxq "$digest" <<<"$inventory" || grep -Fxq "<none>" <<<"$inventory"; then return 1; fi
    return 0
  fi
  actual="$(verified_release "$digest")" || return
  same_release "$actual" "$saved" || return
  # Containerd can report the same immutable repo@digest in RepoTags as
  # well as RepoDigests. That is not a mutable tag or a second reference.
  jq -e --arg ref "$ref" '
    length == 1 and (.[0].RepoTags | if . == null then [] else . end | type == "array" and all(.[]; . == $ref)) and
    (.[0].RepoDigests == [$ref])
  ' <<<"$inspected" >/dev/null || return
  identity="$(jq -er '.[0].Id' <<<"$inspected")" || return
  ids="$(docker ps -aq --no-trunc)" || return
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    container="$(docker inspect "$id")" || return
    # Both classic and containerd-backed identity forms, including manifests.
    if jq -e --argjson r "$saved" --arg id "$identity" '
      .[0] | (.Image | IN($id,$r.digest,$r.manifest_digest,$r.config_digest)) or
      (.ImageManifestDescriptor.digest | IN($r.digest,$r.manifest_digest)) or
      .Config.Image == ("ghcr.io/mkaand/changd-fusion@" + $r.digest)
    ' <<<"$container" >/dev/null; then return 1; fi
    jq -e 'length == 1 and (.[0].Image | type == "string" and test("^sha256:[0-9a-f]{64}$"))' <<<"$container" >/dev/null || return
  done <<<"$ids"
  # Recheck identity and aliases after inventory to narrow the race window;
  # Docker non-forced deletion is the final in-use guard.
  actual="$(docker image inspect "$ref")" || return
  jq -e --arg ref "$ref" --arg id "$identity" 'length == 1 and .[0].Id == $id and (.[0].RepoTags | if . == null then [] else . end | type == "array" and all(.[]; . == $ref)) and .[0].RepoDigests == [$ref]' <<<"$actual" >/dev/null || return
  docker image rm "$ref" >/dev/null
}

retry_cleanup() {
  [[ "${FUSION_SINGLE_IMAGE_RETENTION:-0}" == 1 ]] || return 0
  [[ ! -e "$(journal_path)" ]] || return 1
  assert_state_deployable || return
  local active digest saved next pending
  pending="$(jq -r '(.pending_cleanup // [])[]' <<<"$STATE")" || return
  [[ -n "$pending" ]] || return 0
  active="$(jq -ce '.history[.healthy_digest] | select(.accepted)' <<<"$STATE")" || return
  validate_live "$active" "$(jq -c .baseline <<<"$STATE")" >/dev/null || return
  while IFS= read -r digest; do
    [[ -n "$digest" ]] || continue
    [[ "$digest" != "$(jq -r .healthy_digest <<<"$STATE")" ]] || return 1
    saved="$(jq -ce --arg digest "$digest" '.history[$digest]' <<<"$STATE")" || return
    # An alternate index/manifest for the same active config is not a
    # separate disposable image, even if Docker reports a different ID.
    if jq -e --argjson active "$active" '.config_digest == $active.config_digest or .manifest_digest == $active.manifest_digest' <<<"$saved" >/dev/null; then
      log "RETENTION_PENDING: $digest (shares active image identity)"
      continue
    fi
    if remove_verified_release "$saved"; then
      next="$(jq -c --arg digest "$digest" '.pending_cleanup |= map(select(. != $digest))' <<<"$STATE")" || return
      write_state "$next" || return
      STATE="$next"
      log "RETENTION_CLEANED: $digest"
    else
      log "RETENTION_PENDING: $digest (in use, tagged/shared, registry unavailable or inspection failed)"
    fi
  done <<<"$pending"
}

finish_transaction() {
  local outcome="$1" live="$2" baseline="$3" candidate="${4:-null}" old next target id intent
  old="$(jq -c .old <<<"$JOURNAL")" || return
  target="$(jq -r .target <<<"$JOURNAL")" || return
  id="$(jq -r .id <<<"$JOURNAL")" || return
  intent="$(jq -r .intent <<<"$JOURNAL")" || return
  next="$(remember_release "$STATE" "$old" true)" || return
  if [[ "$candidate" != null ]]; then
    next="$(remember_release "$next" "$candidate" "$([[ "$outcome" == committed ]] && echo true || echo false)")" || return
  fi
  next="$(jq -c --argjson live "$live" --argjson baseline "$baseline" --arg outcome "$outcome" --arg id "$id" '
    .previous_digest = (if $outcome == "committed" then .healthy_digest else .previous_digest end) |
    .healthy_digest=$live.digest | .version=$live.version | .baseline=$baseline |
    .last_transaction={id:$id,outcome:$outcome} | del(.recovery_required) |
    .updated_at=(now|todateiso8601)
  ' <<<"$next")" || return
  if [[ "$outcome" == committed ]]; then
    next="$(queue_release "$next" "$(jq -r .digest <<<"$old")")" || return
  elif [[ "$candidate" != null ]]; then
    # Failed pulls of preexisting legacy/foreign-owned references are not
    # authorization to delete them. An already queued reference stays queued.
    if jq -e '.candidate_preexisting == false' <<<"$JOURNAL" >/dev/null; then
      next="$(queue_release "$next" "$target")" || return
    else
      log "Preexisting candidate reference preserved: $target"
    fi
  fi
  if [[ "$outcome" == rolled_back && "$intent" == update ]]; then
    next="$(jq -c --arg target "$target" '.failed_digests |= (. + [$target] | unique) | .last_failure={digest:$target,at:(now|todateiso8601)}' <<<"$next")" || return
  fi
  # Remove any queued entry for a release that became active again.
  next="$(jq -c '.healthy_digest as $active | .pending_cleanup = ((.pending_cleanup // []) | map(select(. != $active)))' <<<"$next")" || return
  write_state "$next" || return
  STATE="$next"
  clear_journal || return
}

# Reconcile before any discovery, disk check or running-container preflight.
# Uncommitted prepared transactions are conservatively rolled back locally.
recover_transaction() {
  load_journal || return
  if jq -e '.blocked == true' <<<"$JOURNAL" >/dev/null && [[ "${1:-automatic}" != manual ]]; then
    die "recovery_required_manual_validation_required"; return
  fi
  compose_preflight || return
  local old digest target before candidate after hash committed phase
  old="$(jq -c .old <<<"$JOURNAL")" || return
  digest="$(jq -r .digest <<<"$old")" || return
  target="$(jq -r .target <<<"$JOURNAL")" || return
  before="$(jq -c .before <<<"$JOURNAL")" || return
  phase="$(jq -r .phase <<<"$JOURNAL")" || return
  candidate="$(jq -c .candidate <<<"$JOURNAL")" || return
  committed="$(jq -r '.last_transaction.id // ""' <<<"$STATE")" || return
  if [[ "$committed" == "$(jq -r .id <<<"$JOURNAL")" ]]; then
    # State commit won the race with the crash: never roll it back.
    local live outcome
    outcome="$(jq -r .last_transaction.outcome <<<"$STATE")" || return
    if [[ "$outcome" == committed && "$phase" == prepared ]]; then live="$candidate"
    elif [[ "$outcome" == rolled_back && "$phase" == prepared || "$outcome" == aborted && "$phase" == pulling ]]; then live="$old"
    else die "transaction_outcome_mismatch"; return; fi
    [[ "$(jq -r .healthy_digest <<<"$STATE")" == "$(jq -r .digest <<<"$live")" ]] || return 1
    validate_live "$live" "$(jq -c .baseline <<<"$STATE")" >/dev/null || return
    clear_journal || return
    return 0
  fi
  hash="$(state_hash "$STATE")" || return
  [[ "$hash" == "$(jq -r .state_hash <<<"$JOURNAL")" ]] || die "transaction_state_mismatch" || return
  [[ "$(jq -r .healthy_digest <<<"$STATE")" == "$digest" ]] || return 1
  if [[ "$phase" == pulling ]]; then
    # No Compose mutation was possible. If the pull completed, journal its
    # verified identity for cleanup; otherwise preserve unprovable data.
    after="$(validate_live "$old" "$before")" || return
    candidate="$(verified_release "$target" 2>/dev/null)" || candidate=null
    finish_transaction aborted "$old" "$after" "$candidate" || return
    [[ "$candidate" != null ]] || log "Interrupted/unverified pull: $target; any unverified image is preserved"
    return 0
  fi
  local_release_matches "$old" && verify_target_contract "$digest" || die "rollback_image_or_contract_unavailable" || return
  if ! after="$(validate_live "$old" "$before")"; then
    # Do not overwrite a container that is neither side of this transaction.
    rollback_runtime_guard "$digest" "$target" || return
    apply_digest "$digest" && after="$(validate_live "$old" "$before")" || {
      # Leave the journal intact; subsequent runs fail closed until explicit recovery.
      JOURNAL="$(jq -c '.blocked=true' <<<"$JOURNAL")" || return
      write_journal "$JOURNAL" || return
      log "RECOVERY_REQUIRED: deployment and local rollback could not be validated; journal preserved"
      notify CRITICAL "transaction recovery required; both releases preserved"
      return 1
    }
  fi
  finish_transaction rolled_back "$old" "$after" "$candidate" || return
  notify FAILURE "candidate ${target:0:19} rejected; previous image restored"
}

rollback_runtime_guard() {
  local old="$1" target="$2" ids actual
  ids="$(FUSION_IMAGE_REF="$IMAGE_REPOSITORY@$old" compose ps -aq fusion)" || return
  [[ -n "$ids" ]] || return 0 # Compose may have been interrupted after removal.
  [[ "$(wc -l <<<"$ids")" == 1 ]] || die "ambiguous_rollback_container" || return
  actual="$(current_digest)" || return
  [[ "$actual" == "$old" || "$actual" == "$target" ]] || die "unexpected_rollback_container" || return
  docker inspect "$ids" | jq -e --arg project "$EXPECTED_PROJECT_NAME" --arg volume "$EXPECTED_DATA_VOLUME" --arg container "$EXPECTED_CONTAINER_NAME" '
    length == 1 and .[0].Config.Labels["com.docker.compose.project"] == $project and
    .[0].Config.Labels["com.docker.compose.service"] == "fusion" and .[0].Name == ("/"+$container) and
    (.[0].Mounts | length == 1 and .[0].Type == "volume" and .[0].Name == $volume and .[0].Destination == "/data")
  ' >/dev/null
}

version_is_older() {
  local candidate="$1" current="$2"
  [[ "$candidate" != "$current" && "$(printf '%s
%s
' "$candidate" "$current" | sort -V | head -1)" == "$candidate" ]]
}

candidate_presence() {
  local target="$1" inventory
  if docker image inspect "$IMAGE_REPOSITORY@$target" >/dev/null 2>&1; then
    printf 'true\n'; return
  fi
  inventory="$(docker image ls "$IMAGE_REPOSITORY" --digests --no-trunc --format '{{.Digest}}')" || return
  # A mutable/unresolved or listed reference is ambiguous: err on the side
  # of preservation rather than claiming ownership of a newly pulled image.
  if grep -Fxq "$target" <<<"$inventory" || grep -Fxq "<none>" <<<"$inventory"; then
    printf 'true\n'
  else
    printf 'false\n'
  fi
}

start_transaction() {
  local target="$1" intent="$2" old="$3" before="$4" id marker hash present
  present="$(candidate_presence "$target")" || return
  [[ "$present" == true || "$present" == false ]] || return 1
  marker="$(mktemp "$FUSION_STATE_DIR/.transaction-id.XXXXXXXXXXXX")" || return
  id="${marker##*.}"
  rm -f "$marker" || return
  hash="$(state_hash "$STATE")" || return
  JOURNAL="$(jq -cn --arg id "$id" --arg hash "$hash" --arg target "$target" --arg intent "$intent" --argjson old "$old" --argjson before "$before" --argjson present "$present" '
    {format:1,id:$id,state_hash:$hash,old:$old,target:$target,intent:$intent,before:$before,phase:"pulling",candidate:null,candidate_preexisting:$present}
  ')" || return
  write_journal "$JOURNAL"
}

abort_preparation() {
  log "Candidate preparation rejected; no container mutation."
  # Recovery of the pulling phase verifies current deployment and queues only
  # a provable immutable candidate. Never delete unverified or legacy aliases.
  recover_transaction || return
  retry_cleanup || log "Retention cleanup deferred"
  return 1
}

deploy_transaction() {
  local target="$1" intent="$2" old="$3" before="$4" metadata master after expected
  before="$(validate_live "$old" "$(jq -c .baseline <<<"$STATE")")" || return
  check_disk || return
  start_transaction "$target" "$intent" "$old" "$before" || return
  docker pull "$IMAGE_REPOSITORY@$target" >/dev/null || { abort_preparation; return 1; }
  metadata="$(verified_release "$target")" || { abort_preparation; return 1; }
  if [[ "$intent" == update ]]; then
    master="$(trusted_master_sha)" || { abort_preparation; return 1; }
    if [[ "$(jq -r .revision <<<"$metadata")" != "$master" ]] ||
       version_is_older "$(jq -r .version <<<"$metadata")" "$(jq -r .version <<<"$old")"; then
      abort_preparation; return 1
    fi
  else
    expected="$(jq -ce --arg target "$target" '.history[$target] | select(.accepted)' <<<"$STATE")" || { abort_preparation; return 1; }
    same_release "$metadata" "$expected" || { abort_preparation; return 1; }
  fi
  expected="$(jq -c --arg target "$target" '.history[$target] // null' <<<"$STATE")" || return
  if [[ "$expected" != null ]] && ! same_release "$metadata" "$expected"; then
    die "immutable_history_conflict"; return
  fi
  if [[ "$(jq -r .schema <<<"$metadata")" != "$(jq -r .schema <<<"$before")" ]] ||
     ! verify_target_contract "$target" || ! local_release_matches "$old"; then
    abort_preparation; return 1
  fi
  JOURNAL="$(jq -c --argjson candidate "$metadata" '.phase="prepared" | .candidate=$candidate' <<<"$JOURNAL")" || return
  write_journal "$JOURNAL" || return
  if apply_digest "$target" && after="$(validate_live "$metadata" "$before")"; then
    finish_transaction committed "$metadata" "$after" "$metadata" || return
    notify SUCCESS "version $(jq -r .version <<<"$metadata") deployed at $(jq -r .revision <<<"$metadata" | cut -c1-12)"
    retry_cleanup || log "Retention cleanup deferred"
    return 0
  fi
  log "Candidate deployment failed; attempting controlled local rollback."
  recover_transaction || return
  retry_cleanup || log "Retention cleanup deferred"
  return 1
}

load_live_state() {
  load_state || return
  assert_state_deployable || return
  if [[ -e "$(journal_path)" ]]; then
    recover_transaction || return
    load_state || return
  fi
  compose_preflight && verify_contract || return
  local digest recorded previous legacy
  digest="$(jq -r .healthy_digest <<<"$STATE")" || return
  [[ "$(current_digest)" == "$digest" ]] || die "recorded_and_running_digest_mismatch" || return
  # After bootstrap, registry verification of the active image is necessary
  # once. Subsequently its saved immutable identity supports offline recovery.
  recorded="$(jq -c '.history[.healthy_digest] // null' <<<"$STATE")" || return
  if [[ "$recorded" == null ]]; then
    LIVE="$(verified_release "$digest")" || return
    [[ "$(jq -r .version <<<"$LIVE")" == "$(jq -r .version <<<"$STATE")" ]] || return 1
    BEFORE="$(validate_live "$LIVE" "$(jq -c .baseline <<<"$STATE")")" || return
    STATE="$(remember_release "$STATE" "$LIVE" true)" || return
    # Import the legacy recorded rollback target without scheduling deletion.
    # If its identity cannot be proven, preserve the reference for review.
    previous="$(jq -r '.previous_digest // ""' <<<"$STATE")" || return
    if [[ -n "$previous" && "$previous" != "$digest" ]]; then
      if legacy="$(verified_release "$previous" 2>/dev/null)"; then
        STATE="$(remember_release "$STATE" "$legacy" true)" || return
      else
        STATE="$(jq -c --arg previous "$previous" '.legacy_digests = ((.legacy_digests // []) + [$previous] | unique)' <<<"$STATE")" || return
        log "LEGACY_PREVIOUS_UNVERIFIED: $previous (preserved)"
      fi
    fi
    write_state "$STATE" || return
  else
    LIVE="$(jq -ce 'select(.accepted) | del(.accepted)' <<<"$recorded")" || return
    [[ "$(jq -r .version <<<"$LIVE")" == "$(jq -r .version <<<"$STATE")" &&
       "$(jq -r .schema <<<"$LIVE")" == "$(jq -r .baseline.schema <<<"$STATE")" ]] || return 1
    BEFORE="$(jq -c .baseline <<<"$STATE")" || return
  fi
}

run_update() {
  load_live_state || return
  local candidate current
  candidate="$(discover_digest)" || return
  current="$(jq -r .healthy_digest <<<"$STATE")" || return
  if [[ "$candidate" == "$current" ]]; then
    retry_cleanup || log "Retention cleanup deferred"
    return 0
  fi
  jq -e --arg digest "$candidate" '.failed_digests | index($digest) == null' <<<"$STATE" >/dev/null \
    || { retry_cleanup || log "Retention cleanup deferred"; die "candidate_previously_failed"; return 1; }
  deploy_transaction "$candidate" update "$LIVE" "$BEFORE"
}

run_historical_rollback() {
  local target="$1"
  [[ "$target" =~ $DIGEST_PATTERN ]] || die "invalid_rollback_digest" || return
  load_live_state || return
  [[ "$target" != "$(jq -r .healthy_digest <<<"$STATE")" ]] || return 0
  jq -e --arg target "$target" '.history[$target].accepted == true' <<<"$STATE" >/dev/null || die "unknown_historical_release" || return
  deploy_transaction "$target" rollback "$LIVE" "$BEFORE"
}

# Legacy images are never swept automatically. Explicitly authorize one
# immutable, registry-backed digest at a time after read-only inventory.
queue_legacy() {
  local target="$1" release next accepted=false
  [[ "$target" =~ $DIGEST_PATTERN ]] || die "invalid_legacy_digest" || return
  load_live_state || return
  [[ "$target" != "$(jq -r .healthy_digest <<<"$STATE")" ]] || die "active_digest_protected" || return
  release="$(verified_release "$target")" || return
  if jq -e --arg target "$target" '.previous_digest == $target or ((.legacy_digests // []) | index($target) != null)' <<<"$STATE" >/dev/null; then
    accepted=true
  fi
  next="$(remember_release "$STATE" "$release" "$accepted")" || return
  next="$(jq -c --arg target "$target" '.legacy_digests = ((.legacy_digests // []) | map(select(. != $target)))' <<<"$next")" || return
  next="$(queue_release "$next" "$target")" || return
  write_state "$next" || return
  STATE="$next"
  log "Legacy release explicitly queued: $target"
}

main() {
  require_commands || return
  validate_config || return
  mkdir -p -m 700 "$FUSION_STATE_DIR" || return
  exec 9>"$FUSION_STATE_DIR/updater.lock" || return
  flock -n 9 || { log "Another updater process is active"; exit 0; }
  case "${1:-update}" in
    snapshot-contract|bootstrap-state|recover-state)
      [[ ! -e "$(journal_path)" ]] || die "open_transaction_requires_recovery" || return
      case "$1" in
        snapshot-contract) snapshot_contract ;;
        bootstrap-state) bootstrap_state ;;
        recover-state) recover_state ;;
      esac ;;
    verify)
      [[ ! -e "$(journal_path)" ]] || die "open_transaction_requires_recovery" || return
      compose_preflight && verify_contract && load_state && assert_state_deployable || return
      local digest probe
      digest="$(jq -r .healthy_digest <<<"$STATE")" || return
      [[ "$(current_digest)" == "$digest" ]] || die "recorded_and_running_digest_mismatch" || return
      wait_healthy "$digest" && verify_target_contract "$digest" || return
      probe="$(sqlite_baseline)" || return
      sqlite_compatible "$(jq -c .baseline <<<"$STATE")" "$probe" ;;
    update) run_update ;;
    recover-transaction) load_state && assert_state_deployable && recover_transaction manual ;;
    rollback) [[ $# == 2 ]] && run_historical_rollback "$2" ;;
    queue-legacy) [[ $# == 2 ]] && queue_legacy "$2" ;;
    retention-status)
      load_state || return
      local transaction=null
      if [[ -e "$(journal_path)" ]]; then load_journal || return; transaction="$JOURNAL"; fi
      jq --argjson transaction "$transaction" '{healthy_digest,previous_digest,version,history:(.history // {}),pending_cleanup:(.pending_cleanup // []),legacy_digests:(.legacy_digests // []),recovery_required:((.recovery_required // false) or ($transaction.blocked // false)),last_transaction,transaction:$transaction}' <<<"$STATE" ;;
    *) die "unknown_command" ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
