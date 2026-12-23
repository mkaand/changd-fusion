#!/usr/bin/env bash
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=deploy/simple-updater.sh
source "$ROOT/deploy/simple-updater.sh"

PASS=0
fail() { printf 'not ok - %s\n' "$1"; exit 1; }
ok() { PASS=$((PASS+1)); printf 'ok %d - %s\n' "$PASS" "$1"; }
assert_eq() { [[ "$1" == "$2" ]] || fail "expected [$2], got [$1]"; }

OLD="sha256:$(printf '1%.0s' {1..64})"
NEW="sha256:$(printf '2%.0s' {1..64})"
BAD="sha256:$(printf '3%.0s' {1..64})"
BASELINE='{"integrity":"ok","schema":"1"}'

(
  FUSION_STATE_DIR="$(mktemp -d)"
  STATE_FILE="$FUSION_STATE_DIR/state.json"
  jq -n --arg digest "$OLD" --argjson baseline "$BASELINE" \
    '{format:1,healthy_digest:$digest,previous_digest:null,version:"0.4.1",failed_digests:[],baseline:$baseline}' >"$STATE_FILE"
  load_state
  assert_eq "$(jq -r type <<<"$STATE")" object
  assert_eq "$(jq -r .healthy_digest <<<"$STATE")" "$OLD"
  printf 'true\n' >"$STATE_FILE"
  if load_state >/dev/null 2>&1; then fail boolean-state-accepted; fi
  jq -n --arg digest "$OLD" --argjson baseline "$BASELINE" \
    '{format:1,healthy_digest:$digest,previous_digest:null,version:"0.4.1",failed_digests:["latest"],baseline:$baseline}' >"$STATE_FILE"
  if load_state >/dev/null 2>&1; then fail malformed-failed-digest-accepted; fi
)
ok "load_state returns the validated JSON object and rejects booleans"

(
  container_id() { printf 'fixture-container\n'; }
  docker() {
    [[ "$1" == exec ]] || fail "unexpected docker call: $*"
    printf '{"integrity":"ok","schema":"1"}\n'
  }
  result="$(sqlite_baseline)"
  assert_eq "$(jq -r type <<<"$result")" object
  assert_eq "$(jq -r '.integrity + ":" + .schema' <<<"$result")" "ok:1"
  docker() { printf '{"integrity":"corrupt","schema":"1"}\n'; }
  if sqlite_baseline >/dev/null 2>&1; then fail corrupt-sqlite-accepted; fi
)
ok "sqlite_baseline returns a validated JSON object and fails closed"

(
  sqlite_file="$(mktemp)"
  trap 'rm -f "$sqlite_file"' EXIT
  node -e '
    const {DatabaseSync}=require("node:sqlite");
    const db=new DatabaseSync(process.argv[1]);
    db.exec("CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO metadata(key,value) VALUES(?,?)").run("schema_version","1");
    db.close();
  ' "$sqlite_file"
  container_id() { printf 'fixture-container\n'; }
  docker() {
    [[ "$1" == "exec" && "$2" == "fixture-container" && "$3" == "node" && "$4" == "-e" ]] || fail "unexpected docker call: $*"
    local code
    code="$(printf '%s' "$5" | sed "s#/data/fusion.sqlite#$sqlite_file#g")"
    node -e "$code"
  }
  result="$(sqlite_baseline)"
  assert_eq "$(jq -r '.integrity + ":" + .schema' <<<"$result")" "ok:1"
)
ok "sqlite_baseline executes the actual SQLite metadata query"


(
  docker() {
    jq -n --arg digest "$NEW" '[{
      RepoDigests:["ghcr.io/mkaand/changd-fusion@"+$digest],Os:"linux",Architecture:"amd64",
      Config:{Labels:{
        "org.opencontainers.image.source":"https://github.com/mkaand/changd-fusion",
        "org.opencontainers.image.revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "org.opencontainers.image.version":"0.4.2",
        "io.changd-fusion.sqlite-schema":"1"
      }}
    }]'
  }
  result="$(image_metadata "$NEW")"
  assert_eq "$(jq -r type <<<"$result")" object
  assert_eq "$(jq -r '.digest + ":" + .schema' <<<"$result")" "$NEW:1"
  docker() { printf '[]\n'; }
  if image_metadata "$NEW" >/dev/null 2>&1; then fail malformed-image-accepted; fi
)
ok "image_metadata returns verified metadata and rejects malformed inspection"

(
  HEADERS="$(mktemp)"
  for header in Docker-Content-Digest docker-content-digest DoCkEr-CoNtEnT-DiGeSt; do
    printf 'HTTP/2 200\r\n%s: %s\r\ncontent-type: application/json\r\n\r\n' "$header" "$NEW" >"$HEADERS"
    assert_eq "$(parse_digest_header "$HEADERS")" "$NEW"
  done
  printf 'HTTP/2 200\r\nDocker-Content-Digest: latest\r\n\r\n' >"$HEADERS"
  if parse_digest_header "$HEADERS" >/dev/null; then fail invalid-digest-header-accepted; fi
  printf 'HTTP/2 200\r\ncontent-type: application/json\r\n\r\n' >"$HEADERS"
  if parse_digest_header "$HEADERS" >/dev/null; then fail missing-digest-header-accepted; fi
  printf 'Docker-Content-Digest: %s\r\ndocker-content-digest: %s\r\n' "$NEW" "$NEW" >"$HEADERS"
  if parse_digest_header "$HEADERS" >/dev/null; then fail ambiguous-digest-header-accepted; fi
)
ok "registry digest parsing is case-insensitive, CRLF-safe and fail-closed"

(
  FUSION_PROJECT_NAME=changd-fusion
  TEST_DIR="$(mktemp -d)"
  FUSION_PROJECT_DIR="$TEST_DIR"
  FUSION_HEALTH_URL=http://127.0.0.1:8127/api/v1/health
  FUSION_CONTRACT_FILE="$(mktemp)"
  COMPOSE_FIXTURE="$(mktemp)"
  mkdir -p "$TEST_DIR/docker"
  cat >"$TEST_DIR/docker/chromium-seccomp.json" <<'JSON'
{
  "syscalls": [{"action": "SCMP_ACT_ERRNO", "names": ["clone3", "io_uring_setup"]}],
  "defaultAction": "SCMP_ACT_ERRNO",
  "architectures": ["SCMP_ARCH_X86_64"]
}
JSON
  cat >"$FUSION_CONTRACT_FILE" <<'JSON'
{
  "format":1,"project":"changd-fusion","service":"fusion","container_name":"changd-fusion",
  "data_mount":[{"type":"volume","source":"changd-fusion-data","destination":"/data","rw":true}],
  "ports":[{"container":"3000/tcp","bindings":[{"host_ip":"127.0.0.1","host_port":"8127"}]}],
  "networks":["changd-fusion_default"],
  "environment":[
    {"key":"FUSION_DATA_DIR","value":"/data"},
    {"key":"PLAYWRIGHT_EXECUTABLE_PATH","value":"/usr/bin/chromium"},
    {"key":"PORT","value":"3000"},
    {"key":"PUBLIC_URL","value":"http://localhost:8127"}
  ],
  "security_opt":["seccomp={\"architectures\":[\"SCMP_ARCH_X86_64\"],\"defaultAction\":\"SCMP_ACT_ERRNO\",\"syscalls\":[{\"names\":[\"clone3\",\"io_uring_setup\"],\"action\":\"SCMP_ACT_ERRNO\"}]}"],
  "memory":1677721600,"pids_limit":256,"shm_size":268435456,"restart":"unless-stopped"
}
JSON
  cat >"$COMPOSE_FIXTURE" <<JSON
{
  "name":"changd-fusion",
  "services":{"fusion":{
    "container_name":"changd-fusion",
    "image":"$IMAGE_REPOSITORY@$NEW",
    "volumes":[{"type":"volume","source":"changd-fusion-data","target":"/data","volume":{}}],
    "ports":[{"host_ip":"127.0.0.1","target":3000,"published":"8127","protocol":"tcp"}],
    "networks":{"default":null},
    "environment":{"FUSION_DATA_DIR":"/data","PLAYWRIGHT_EXECUTABLE_PATH":"/usr/bin/chromium","PORT":"3000","PUBLIC_URL":"http://localhost:8127"},
    "security_opt":["seccomp=./docker/chromium-seccomp.json"],
    "mem_limit":"1677721600","pids_limit":256,"shm_size":"268435456","restart":"unless-stopped"
  }},
  "volumes":{"changd-fusion-data":{"name":"changd-fusion-data"}},
  "networks":{"default":{"name":"changd-fusion_default"}}
}
JSON
  compose() { cat "$COMPOSE_FIXTURE"; }
  verify_target_contract "$NEW"
  jq '.syscalls[0].names += ["unshare"]' "$TEST_DIR/docker/chromium-seccomp.json" >"$TEST_DIR/docker/chromium-seccomp.json.next"
  mv "$TEST_DIR/docker/chromium-seccomp.json.next" "$TEST_DIR/docker/chromium-seccomp.json"
  if verify_target_contract "$NEW" >/dev/null 2>&1; then fail changed-seccomp-profile-accepted; fi
  jq '.syscalls[0].names |= map(select(. != "unshare"))' "$TEST_DIR/docker/chromium-seccomp.json" >"$TEST_DIR/docker/chromium-seccomp.json.next"
  mv "$TEST_DIR/docker/chromium-seccomp.json.next" "$TEST_DIR/docker/chromium-seccomp.json"
  jq '.volumes["changd-fusion-data"].name="foreign-data"' "$COMPOSE_FIXTURE" >"$COMPOSE_FIXTURE.next"
  mv "$COMPOSE_FIXTURE.next" "$COMPOSE_FIXTURE"
  if verify_target_contract "$NEW" >/dev/null 2>&1; then fail changed-data-volume-accepted; fi
  jq '.volumes["changd-fusion-data"].name="changd-fusion-data" | .services.fusion.environment.PUBLIC_URL="http://changed.invalid"' \
    "$COMPOSE_FIXTURE" >"$COMPOSE_FIXTURE.next"
  mv "$COMPOSE_FIXTURE.next" "$COMPOSE_FIXTURE"
  if verify_target_contract "$NEW" >/dev/null 2>&1; then fail changed-environment-accepted; fi
  jq '.services.fusion.environment.PUBLIC_URL="http://localhost:8127" | .services.fusion.container_name="foreign-container"' \
    "$COMPOSE_FIXTURE" >"$COMPOSE_FIXTURE.next"
  mv "$COMPOSE_FIXTURE.next" "$COMPOSE_FIXTURE"
  if verify_target_contract "$NEW" >/dev/null 2>&1; then fail changed-container-name-accepted; fi
)
ok "seccomp JSON normalization accepts equivalent profiles and blocks profile or other contract drift"

setup_orchestrator() {
  TEST_DIR="$(mktemp -d)"
  FUSION_STATE_DIR="$TEST_DIR"
  STATE_FILE="$TEST_DIR/state.json"
  STATE="$(jq -n --arg digest "$OLD" --argjson baseline "$BASELINE" \
    '{format:1,healthy_digest:$digest,previous_digest:null,version:"0.4.1",failed_digests:[],baseline:$baseline}')"
  printf '%s\n' "$STATE" >"$STATE_FILE"
  FUSION_PROJECT_DIR="$TEST_DIR"
  FUSION_MIN_FREE_MB=1
  FUSION_HEALTH_URL=http://127.0.0.1:8127/api/v1/health
  MUTATIONS="$TEST_DIR/mutations"
  : >"$MUTATIONS"
  compose_preflight() { :; }
  verify_contract() { :; }
  verify_target_contract() { :; }
  check_disk() { :; }
  candidate_presence() { printf "false\n"; }
  FUSION_SINGLE_IMAGE_RETENTION=1
  RUNNING="$TEST_DIR/running"
  printf '%s\n' "$OLD" >"$RUNNING"
  current_digest() { cat "$RUNNING"; }
  docker() { [[ "$1" == pull ]]; }
  image_metadata() {
    local version=0.4.2
    [[ "$1" != "$OLD" ]] || version=0.4.1
    jq -n --arg digest "$1" --arg version "$version" '{digest:$digest,revision:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",version:$version,schema:"1",image_id:$digest}'
  }
  registry_identity() { jq -cn --arg digest "$1" '{manifest_digest:$digest,config_digest:$digest}'; }
  trusted_master_sha() { printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n'; }
  sqlite_baseline() { printf '%s\n' "$BASELINE"; }
  apply_digest() {
    jq -e '.phase=="prepared"' "$(journal_path)" >/dev/null || fail apply-without-journal
    printf '%s\n' "$1" >>"$MUTATIONS"
    printf '%s\n' "$1" >"$RUNNING"
  }
  wait_healthy() { :; }
  rollback_runtime_guard() { :; }
  CLEANED="$TEST_DIR/cleaned"
  : >"$CLEANED"
  remove_verified_release() {
    [[ ! -e "$(journal_path)" ]] || fail cleanup-during-transaction
    [[ "$(jq -r .digest <<<"$1")" != "$(current_digest)" ]] || fail active-cleanup
    printf '%s\n' "$(jq -r .digest <<<"$1")" >>"$CLEANED"
  }
  notify() { :; }
}

(
  setup_orchestrator
  discover_digest() { printf '%s\n' "$OLD"; }
  run_update
  [[ ! -s "$MUTATIONS" ]] || fail no-op-mutated
  assert_eq "$(jq -r .healthy_digest "$STATE_FILE")" "$OLD"
)
ok "legacy state is verified and upgraded without container mutation on no-update"

(
  setup_orchestrator
  verify_target_contract() { return 1; }
  if bootstrap_state >/dev/null 2>&1; then fail bootstrap-contract-drift-accepted; fi
  assert_eq "$(jq -r .version "$STATE_FILE")" "0.4.1"
  verify_target_contract() { :; }
  image_metadata() { jq -n --arg digest "$1" '{digest:$digest,revision:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",version:"0.4.9",schema:"2"}'; }
  if bootstrap_state >/dev/null 2>&1; then fail bootstrap-schema-drift-accepted; fi
  assert_eq "$(jq -r .version "$STATE_FILE")" "0.4.1"
)
ok "manual bootstrap refuses target contract and image/SQLite schema mismatch"

(
  setup_orchestrator
  image_metadata() { jq -n --arg digest "$1" '{digest:$digest,revision:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",version:"0.4.9",schema:"2"}'; }
  sqlite_baseline() { printf '{"integrity":"ok","schema":"2"}\n'; }
  bootstrap_state
  assert_eq "$(jq -r '.version + ":" + .baseline.schema' "$STATE_FILE")" "0.4.9:2"
  assert_eq "$(jq -r .healthy_digest "$STATE_FILE")" "$OLD"
  [[ ! -s "$MUTATIONS" ]] || fail bootstrap-mutated-container
)
ok "manual bootstrap records a matching immutable image and SQLite schema without recreation"

(
  setup_orchestrator
  discover_digest() { printf '%s\n' "$NEW"; }
  run_update
  assert_eq "$(cat "$MUTATIONS")" "$NEW"
  assert_eq "$(jq -r .healthy_digest "$STATE_FILE")" "$NEW"
  assert_eq "$(jq -r .previous_digest "$STATE_FILE")" "$OLD"
  assert_eq "$(cat "$CLEANED")" "$OLD"
  jq -e --arg old "$OLD" --arg new "$NEW" '.history[$old].accepted and .history[$new].accepted and .pending_cleanup == [] and .last_transaction.outcome == "committed"' "$STATE_FILE" >/dev/null
  [[ ! -e "$(journal_path)" ]] || fail residual-journal
)
ok "successful update records immutable current and previous digests"

(
  setup_orchestrator
  discover_digest() { printf '%s\n' "$NEW"; }
  wait_healthy() { [[ "$1" == "$OLD" ]]; }
  if run_update; then fail failed-update-returned-success; fi
  assert_eq "$(paste -sd, "$MUTATIONS")" "$NEW,$OLD"
  assert_eq "$(jq -r .healthy_digest "$STATE_FILE")" "$OLD"
  jq -e --arg digest "$NEW" '.failed_digests == [$digest] and (.recovery_required != true)' "$STATE_FILE" >/dev/null
  assert_eq "$(cat "$CLEANED")" "$NEW"
)
ok "failed update rolls back, quarantines and cleans the unused candidate"

(
  setup_orchestrator
  jq '.recovery_required=true' "$STATE_FILE" >"$STATE_FILE.next"
  mv "$STATE_FILE.next" "$STATE_FILE"
  discover_digest() { fail discovery-ran-during-recovery; }
  if run_update; then fail recovery-lock-returned-success; fi
  [[ ! -s "$MUTATIONS" ]] || fail recovery-lock-mutated
)
ok "recovery_required blocks every automatic deployment before discovery"

(
  setup_orchestrator
  jq '.recovery_required=true' "$STATE_FILE" >"$STATE_FILE.next"
  mv "$STATE_FILE.next" "$STATE_FILE"
  image_metadata() { jq -n --arg digest "$1" '{digest:$digest,revision:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",version:"0.4.1",schema:"1",image_id:$digest}'; }
  recover_state
  jq -e --arg digest "$OLD" '.healthy_digest==$digest and (.recovery_required != true) and .recovered_at' "$STATE_FILE" >/dev/null
)
ok "manual recover-state validates runtime, image, health and SQLite before unlock"

(
  setup_orchestrator
  discover_digest() { printf '%s\n' "$NEW"; }
  image_metadata() {
    local schema=2 version=0.4.2
    if [[ "$1" == "$OLD" ]]; then schema=1; version=0.4.1; fi
    jq -n --arg digest "$1" --arg schema "$schema" --arg version "$version" '{digest:$digest,revision:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",version:$version,schema:$schema,image_id:$digest}'
  }
  if run_update; then fail schema-change-returned-success; fi
  [[ ! -s "$MUTATIONS" ]] || fail schema-change-mutated
  assert_eq "$(cat "$CLEANED")" "$NEW"
)
ok "SQLite schema mismatch blocks before mutation and removes the unused pull"

(
  setup_orchestrator
  discover_digest() { printf '%s\n' "$NEW"; }
  verify_target_contract() { [[ "$1" == "$OLD" ]]; }
  if run_update; then fail target-contract-drift-returned-success; fi
  [[ ! -s "$MUTATIONS" ]] || fail target-contract-drift-mutated
  assert_eq "$(cat "$CLEANED")" "$NEW"
)
ok "target Compose drift blocks and cleans the pull before container recreation"

sqlite_compatible \
  '{"integrity":"ok","schema":"1","counts":{"users":10,"monitors":20,"captures":30,"events":40,"channels":5}}' \
  '{"integrity":"ok","schema":"1","counts":{"users":1,"monitors":0,"captures":2,"events":3,"channels":0}}' \
  || fail natural-record-count-change-rejected
if sqlite_compatible "$BASELINE" '{"integrity":"ok","schema":"2"}'; then fail schema-change-accepted; fi
! grep -Eq 'SELECT count|\.counts|baseline_preserved' "$ROOT/deploy/simple-updater.sh" || fail record-count-gate-present
ok "deployment acceptance ignores record counts while preserving integrity and schema gates"

(
  FUSION_IMAGE_REF=
  CAPTURE="$(mktemp)"
  compose() { printf '%s\n' "$*" >"$CAPTURE"; }
  apply_digest "$NEW"
  assert_eq "$(cat "$CAPTURE")" "up -d --no-build --no-deps --pull never fusion"
  if apply_digest latest; then fail mutable-tag-accepted; fi
)
ok "deployment is digest-only, no-build and fusion-service scoped"

(
  FUSION_PROJECT_NAME=changd-fusion
  FUSION_HEALTH_URL=http://127.0.0.1:8127/api/v1/health
  contract='{
    "format":1,"project":"changd-fusion","service":"fusion","container_name":"changd-fusion",
    "data_mount":[{"type":"volume","source":"changd-fusion-data","destination":"/data","rw":true}],
    "ports":[{"container":"3000/tcp","bindings":[{"host_ip":"127.0.0.1","host_port":"8127"}]}],
    "networks":["changd-fusion_default"],"environment":[],
    "security_opt":["seccomp=/opt/changd-fusion/docker/chromium-seccomp.json"],
    "memory":1677721600,"pids_limit":256,"shm_size":268435456,"restart":"unless-stopped"
  }'
  validate_contract_shape <<<"$contract"
  if validate_contract_shape <<<"$(jq '.container_name="foreign-container"' <<<"$contract")"; then fail foreign-container-accepted; fi
  if validate_contract_shape <<<"$(jq '.ports[0].bindings[0].host_ip="0.0.0.0"' <<<"$contract")"; then fail public-bind-accepted; fi
  if validate_contract_shape <<<"$(jq '.data_mount[0].destination="/tmp"' <<<"$contract")"; then fail wrong-volume-accepted; fi
)
ok "runtime contract pins loopback port, /data volume and positive resource limits"

(
  for compose_file in docker-compose.yml compose.simple.yml; do
    model="$(docker compose -f "$ROOT/$compose_file" config --format json)"
    jq -e --arg image "$IMAGE_REPOSITORY" '
      .name == "changd-fusion" and
      (.services | keys) == ["fusion"] and
      .services.fusion.container_name == "changd-fusion" and
      (.services.fusion.volumes | length) == 1 and
      .services.fusion.volumes[0].source == "changd-fusion-data" and
      .services.fusion.volumes[0].target == "/data" and
      .volumes["changd-fusion-data"].name == "changd-fusion-data" and
      (.services.fusion.networks | keys) == ["default"] and
      .networks.default.name == "changd-fusion_default"
    ' <<<"$model" >/dev/null || fail "nonstandard-compose-identity:$compose_file"
  done
)
ok "both Simple Compose entrypoints resolve the standardized Docker identities"

(
  FUSION_PROJECT_NAME=changd-fusion
  FUSION_PROJECT_DIR="$ROOT"
  FUSION_COMPOSE_FILES="$ROOT/docker-compose.yml:$ROOT/docker-compose.ghcr.yml"
  FUSION_CONTRACT_FILE="$ROOT/.unused-contract"
  FUSION_STATE_DIR="$ROOT/.unused-state"
  FUSION_HEALTH_URL=http://127.0.0.1:8127/api/v1/health
  validate_config
  FUSION_PROJECT_NAME=changd-fusion-simple
  if validate_config >/dev/null 2>&1; then fail legacy-project-name-accepted; fi
)
ok "updater configuration requires the standardized Compose project"

(
  setup_orchestrator
  discover_digest() { printf '%s\n' "$NEW"; }
  remove_verified_release() { return 1; }
  run_update
  jq -e --arg old "$OLD" '.pending_cleanup==[$old] and .last_transaction.outcome=="committed"' "$STATE_FILE" >/dev/null
  [[ ! -e "$(journal_path)" ]] || fail journal-not-cleared
  assert_eq "$(cat "$MUTATIONS")" "$NEW"
  discover_digest() { printf '%s\n' "$NEW"; }
  remove_verified_release() { printf '%s\n' "$(jq -r .digest <<<"$1")" >>"$CLEANED"; }
  run_update
  assert_eq "$(cat "$CLEANED")" "$OLD"
  jq -e '.pending_cleanup==[]' "$STATE_FILE" >/dev/null
)
ok "cleanup failure never rolls back a healthy deployment and is retried on NO_UPDATE"

(
  setup_orchestrator
  FUSION_SINGLE_IMAGE_RETENTION=0
  discover_digest() { printf '%s\n' "$NEW"; }
  run_update
  [[ ! -s "$CLEANED" ]] || fail cleanup-without-activation
  jq -e --arg old "$OLD" '.pending_cleanup==[$old]' "$STATE_FILE" >/dev/null
)
ok "retention deletion requires explicit host opt-in"

(
  setup_orchestrator
  load_live_state
  start_transaction "$NEW" update "$LIVE" "$BEFORE"
  # Interrupted before Compose; no deployment or quarantine.
  load_state
  recover_transaction
  jq -e --arg old "$OLD" --arg new "$NEW" '.healthy_digest==$old and .failed_digests==[] and .pending_cleanup==[$new] and .last_transaction.outcome=="aborted"' "$STATE_FILE" >/dev/null
  [[ ! -s "$MUTATIONS" && ! -e "$(journal_path)" ]] || fail pulling-recovery-mutated
)
ok "crash during verified pull preserves active and durably queues candidate"

prepare_fixture() {
  load_live_state
  start_transaction "$NEW" update "$LIVE" "$BEFORE"
  JOURNAL="$(jq -c --argjson candidate "$(verified_release "$NEW")" '.phase="prepared" | .candidate=$candidate' <<<"$JOURNAL")"
  write_journal "$JOURNAL"
}

(
  setup_orchestrator
  prepare_fixture
  apply_digest "$NEW"
  load_state
  recover_transaction
  assert_eq "$(paste -sd, "$MUTATIONS")" "$NEW,$OLD"
  jq -e --arg old "$OLD" --arg new "$NEW" '.healthy_digest==$old and .failed_digests==[$new] and .pending_cleanup==[$new]' "$STATE_FILE" >/dev/null
  [[ ! -e "$(journal_path)" ]] || fail recovery-journal-remains
)
ok "crash after Compose switch rolls back using the recorded local immutable release"

(
  setup_orchestrator
  prepare_fixture
  apply_digest "$NEW"
  clear_journal() { return 1; }
  if finish_transaction committed "$(verified_release "$NEW")" "$BASELINE" "$(verified_release "$NEW")"; then fail journal-clear-failure-ignored; fi
  clear_journal() { rm -f "$(journal_path)"; }
  load_state
  recover_transaction
  assert_eq "$(cat "$MUTATIONS")" "$NEW"
  jq -e --arg new "$NEW" '.healthy_digest==$new and .last_transaction.outcome=="committed"' "$STATE_FILE" >/dev/null
  [[ ! -e "$(journal_path)" ]] || fail committed-journal-remains
)
ok "crash after durable state commit never rolls back the committed release"

(
  setup_orchestrator
  prepare_fixture
  apply_digest "$NEW"
  wait_healthy() { return 1; }
  if recover_transaction; then fail rollback-failure-accepted; fi
  jq -e '.blocked==true' "$(journal_path)" >/dev/null
  [[ ! -s "$CLEANED" ]] || fail cleanup-after-rollback-failure
  count="$(wc -l <"$MUTATIONS")"
  if recover_transaction; then fail blocked-recovery-accepted; fi
  assert_eq "$(wc -l <"$MUTATIONS")" "$count"
  wait_healthy() { :; }
  recover_transaction manual
  [[ ! -e "$(journal_path)" ]] || fail manual-recovery-not-cleared
)
ok "failed rollback preserves both images and blocks automatic retry until manual recovery"

(
  setup_orchestrator
  prepare_fixture
  printf 'invalid' >"$(journal_path)"
  if load_live_state; then fail corrupt-journal-accepted; fi
  [[ ! -s "$MUTATIONS" && ! -s "$CLEANED" ]] || fail corrupt-journal-mutated
)
ok "corrupt journal fails closed"

(
  setup_orchestrator
  discover_digest() { printf '%s\n' "$NEW"; }
  run_update
  run_historical_rollback "$OLD"
  assert_eq "$(paste -sd, "$MUTATIONS")" "$NEW,$OLD"
  jq -e --arg old "$OLD" --arg new "$NEW" '.healthy_digest==$old and .history[$new].accepted and .history[$old].accepted and .pending_cleanup==[]' "$STATE_FILE" >/dev/null
  if run_historical_rollback "$BAD"; then fail unknown-rollback-accepted; fi
)
ok "explicit historical rollback reuses immutable saved identity and rejects unknown releases"

(
  setup_orchestrator
  load_live_state
  queue_legacy "$BAD"
  [[ ! -s "$CLEANED" ]] || fail queue-legacy-deleted
  jq -e --arg bad "$BAD" '.pending_cleanup==[$bad] and .history[$bad].accepted==false' "$STATE_FILE" >/dev/null
  if queue_legacy "$OLD"; then fail active-legacy-queued; fi
)
ok "legacy references are only queued by explicit immutable digest; active is protected"

(
  setup_orchestrator
  jq --arg previous "$BAD" '.previous_digest=$previous' "$STATE_FILE" >"$STATE_FILE.next"
  mv "$STATE_FILE.next" "$STATE_FILE"
  discover_digest() { printf '%s\n' "$OLD"; }
  run_update
  jq -e --arg bad "$BAD" '.history[$bad].accepted and (.pending_cleanup // [])==[]' "$STATE_FILE" >/dev/null
  [[ ! -s "$CLEANED" ]] || fail legacy-cleanup-without-consent
)
ok "legacy rollback metadata is imported without queuing the old image for deletion"

(
  setup_orchestrator
  candidate_presence() { printf "true\n"; }
  discover_digest() { printf '%s\n' "$NEW"; }
  wait_healthy() { [[ "$1" == "$OLD" ]]; }
  if run_update; then fail failed-candidate-accepted; fi
  [[ ! -s "$CLEANED" ]] || fail preexisting-candidate-cleaned
  jq -e --arg new "$NEW" '.failed_digests==[$new] and .pending_cleanup==[]' "$STATE_FILE" >/dev/null
)
ok "a preexisting legacy candidate is not automatically removed after rollback"

(
  setup_orchestrator
  load_live_state
  start_transaction "$NEW" update "$LIVE" "$BEFORE"
  registry_identity() { return 1; }
  recover_transaction
  jq -e --arg new "$NEW" '.history[$new]==null and .pending_cleanup==[]' "$STATE_FILE" >/dev/null
  [[ ! -s "$CLEANED" ]] || fail unverified-candidate-deleted
)
ok "unverified interrupted pulls are preserved and reported"

(
  setup_orchestrator
  discover_digest() { printf '%s\n' "$NEW"; }
  load_live_state
  write_journal() { return 1; }
  if run_update; then fail failed-journal-write-accepted; fi
  [[ ! -s "$MUTATIONS" && ! -s "$CLEANED" ]] || fail mutated-without-durable-journal
)
ok "journal write failure blocks container mutation"

(
  setup_orchestrator
  prepare_fixture
  apply_digest "$NEW"
  write_state() { return 1; }
  if finish_transaction committed "$(verified_release "$NEW")" "$BASELINE" "$(verified_release "$NEW")"; then fail failed-state-write-accepted; fi
  [[ -f "$(journal_path)" && ! -s "$CLEANED" ]] || fail state-failure-lost-protection
)
ok "state write failure leaves the journal and both images intact"

(
  fixture="$(mktemp -d)"
  CONFIG="sha256:$(printf 'c%.0s' {1..64})"
  jq -cn --arg config "$CONFIG" '{schemaVersion:2,mediaType:"application/vnd.oci.image.manifest.v1+json",config:{digest:$config}}' >"$fixture/child"
  CHILD="sha256:$(sha256sum "$fixture/child" | awk '{print $1}')"
  jq -cn --arg child "$CHILD" --arg attestation "$BAD" '{schemaVersion:2,mediaType:"application/vnd.oci.image.index.v1+json",manifests:[{platform:{os:"linux",architecture:"amd64"},digest:$child},{platform:{os:"unknown",architecture:"unknown"},digest:$attestation}]}' >"$fixture/index"
  INDEX="sha256:$(sha256sum "$fixture/index" | awk '{print $1}')"
  curl() {
    local out="" url=""
    while (( $# )); do
      case "$1" in
        -o) out="$2"; shift ;;
        https://*) url="$1" ;;
      esac
      shift
    done
    if [[ "$url" == "$REGISTRY_TOKEN_URL" ]]; then printf '{"token":"fixture"}'; return; fi
    case "${url##*/}" in
      "$INDEX") cp "$fixture/index" "$out" ;;
      "$CHILD") cp "$fixture/child" "$out" ;;
      *) return 1 ;;
    esac
  }
  result="$(registry_identity "$INDEX")"
  assert_eq "$(jq -r .config_digest <<<"$result")" "$CONFIG"
  assert_eq "$(jq -r .manifest_digest <<<"$result")" "$CHILD"
  printf 'tampered' >>"$fixture/child"
  if registry_identity "$INDEX"; then fail tampered-manifest-accepted; fi
)
ok "registry identity hashes the index and platform manifest bytes and rejects tampering"

(
  ID="sha256:$(printf '4%.0s' {1..64})"
  MANIFEST="sha256:$(printf '5%.0s' {1..64})"
  image_metadata() {
    jq -cn --arg digest "$1" --arg id "$IMAGE_ID" '{digest:$digest,revision:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",version:"0.4.2",schema:"1",image_id:$id}'
  }
  registry_identity() { jq -cn --arg config "$ID" --arg manifest "$MANIFEST" '{config_digest:$config,manifest_digest:$manifest}'; }
  for IMAGE_ID in "$ID" "$MANIFEST" "$NEW"; do
    result="$(verified_release "$NEW")"
    assert_eq "$(jq -r .config_digest <<<"$result")" "$ID"
  done
  IMAGE_ID="$BAD"
  if verified_release "$NEW"; then fail unrelated-image-id-accepted; fi
)
ok "classic config and containerd manifest/index identities are verified against the immutable registry chain"

(
  REMOVED="$(mktemp)"
  release="$(jq -cn --arg digest "$NEW" '{digest:$digest,revision:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",version:"0.4.2",schema:"1",manifest_digest:$digest,config_digest:$digest}')"
  verified_release() { printf '%s\n' "$release"; }
  MODE=unused
  docker() {
    case "$1 $2" in
      "image inspect")
        [[ "$3" == "$IMAGE_REPOSITORY@$NEW" ]] || return 1
        case "$MODE" in
          absent|inventory-error) return 1 ;;
          tagged) jq -cn --arg ref "$3" --arg id "$NEW" '[{Id:$id,RepoTags:["project:tag"],RepoDigests:[$ref]}]' ;;
          digest-tag|digest-tag-used) jq -cn --arg ref "$3" --arg id "$NEW" '[{Id:$id,RepoTags:[$ref],RepoDigests:[$ref]}]' ;;
          digest-tag-mixed) jq -cn --arg ref "$3" --arg id "$NEW" '[{Id:$id,RepoTags:[$ref,"ghcr.io/mkaand/changd-fusion:master"],RepoDigests:[$ref]}]' ;;
          foreign-digest-tag) jq -cn --arg ref "$3" --arg id "$NEW" '[{Id:$id,RepoTags:["foreign/repo@"+$id],RepoDigests:[$ref]}]' ;;
          wrong-digest-tag) jq -cn --arg ref "$3" --arg id "$NEW" --arg old "$OLD" '[{Id:$id,RepoTags:["ghcr.io/mkaand/changd-fusion@"+$old],RepoDigests:[$ref]}]' ;;
          shared) jq -cn --arg ref "$3" --arg id "$NEW" '[{Id:$id,RepoTags:[],RepoDigests:[$ref,"foreign/repo@"+$id]}]' ;;
          *) jq -cn --arg ref "$3" --arg id "$NEW" '[{Id:$id,RepoTags:[],RepoDigests:[$ref]}]' ;;
        esac ;;
      "image ls") [[ "$MODE" != inventory-error ]] ;;
      "ps -aq") [[ "$MODE" != ps-error ]] || return 1; printf 'unrelated-container\n' ;;
      "inspect unrelated-container")
        [[ "$MODE" != inspect-error ]] || return 1
        local id="$OLD"
        [[ "$MODE" != used && "$MODE" != digest-tag-used ]] || id="$NEW"
        jq -cn --arg id "$id" '[{Image:$id,Config:{Image:"unrelated:tag"}}]' ;;
      "image rm") printf '%s\n' "$3" >>"$REMOVED" ;;
      *) fail "unexpected docker call: $*" ;;
    esac
  }
  remove_verified_release "$release"
  assert_eq "$(cat "$REMOVED")" "$IMAGE_REPOSITORY@$NEW"
  : >"$REMOVED"
  MODE=digest-tag
  remove_verified_release "$release"
  assert_eq "$(cat "$REMOVED")" "$IMAGE_REPOSITORY@$NEW"
  : >"$REMOVED"
  for MODE in used digest-tag-used tagged digest-tag-mixed foreign-digest-tag wrong-digest-tag shared ps-error inspect-error inventory-error; do
    if remove_verified_release "$release"; then fail "unsafe-cleanup-$MODE"; fi
    [[ ! -s "$REMOVED" ]] || fail "unsafe-removal-$MODE"
  done
  MODE=absent
  remove_verified_release "$release"
  [[ ! -s "$REMOVED" ]] || fail absent-removal
)
ok "cleanup permits only the exact immutable reference (including containerd RepoTags) and protects mutable/foreign aliases and inventory errors"

grep -q "if: github.event_name == 'push' && github.ref == 'refs/heads/master'" "$ROOT/.github/workflows/simple-ci.yml"
grep -q 'needs: \[sqlite-and-code, container-build\]' "$ROOT/.github/workflows/simple-ci.yml"
grep -q 'push: true' "$ROOT/.github/workflows/simple-ci.yml"
grep -q 'SCHEMA_VERSION' "$ROOT/.github/workflows/simple-ci.yml"
grep -q 'io.changd-fusion.sqlite-schema=\${{ env.SQLITE_SCHEMA_VERSION }}' "$ROOT/.github/workflows/simple-ci.yml"
! grep -q 'io.changd-fusion.sqlite-schema=1' "$ROOT/.github/workflows/simple-ci.yml"
expected_schema="$(node -e 'import("./simple/db.mjs").then(({SCHEMA_VERSION})=>console.log(SCHEMA_VERSION))')"
[[ "$expected_schema" =~ ^[0-9]+$ ]]
publish_job="$(sed -n '/^  publish-image:/,$p' "$ROOT/.github/workflows/simple-ci.yml")"
grep -q 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020' <<<"$publish_job"
grep -q "node-version: '24'" <<<"$publish_job"
[[ "$(node -p 'process.versions.node.split(".")[0]')" == 24 ]]
ok "image publication uses Node 24 after successful master CI and derives the real schema version"

printf '1..%d\n' "$PASS"
