# Optional immutable GHCR deployment

This is an opt-in host-side updater for the single-container SQLite architecture. It does not add an updater container, Worker, PostgreSQL or a production build. GitHub has no host credentials: a root-owned systemd timer on the server initiates read-only GitHub/GHCR checks and narrowly scoped Docker Compose operations.

## Requirements and trust boundary

- Linux x86-64, Bash, Docker Engine, Docker Compose v2, `curl`, `jq`, `flock` and coreutils
- A reviewed clone containing the matching `docker-compose.ghcr.yml` and `deploy/simple-updater.sh`
- Public anonymous pull access to `ghcr.io/mkaand/changd-fusion`; the updater intentionally has no credential fallback
- Public read access to the repository master commit API
- At least 2 GiB free by default on the project filesystem and Docker image store (configurable upward); for a containerd-backed store, also check its actual data root
- Root-owned configuration/state (`0700` directory, `0600` files)

Access to `/var/run/docker.sock` is effectively root access. The service therefore runs reviewed local code as root, validates the Compose project and service labels, and mutates only `fusion`. It never uses `down`, removes volumes, builds images, prunes Docker globally or operates on another Compose project.

The updater accepts only the standardized Docker identity: project `changd-fusion`, container `changd-fusion`, service `fusion`, named volume `changd-fusion-data`, network `changd-fusion_default`, and GHCR repository `ghcr.io/mkaand/changd-fusion`. Both the running container and the candidate-digest-resolved Compose configuration must match it exactly.

The published image has immutable digest, source/revision/version and SQLite schema labels. Publication occurs only for a `master` push after the existing SQLite/code and real-container CI jobs succeed. The updater independently requires the image revision to equal GitHub's current `master` SHA. A new SQLite schema is never applied automatically.

### Platinum Headless Shell transition (separate production approval required)

The v0.4.9 image contains Playwright 1.64.0 Chromium Headless Shell revision 1248 and uses its executable under `/ms-playwright`. The normal base Compose file supplies that path, the existing seccomp profile, the single `/data` volume and the configured `FUSION_SIMPLE_PUBLIC_URL`. Do not keep experimental `/run` mounts or temporary browser-path overrides in the target Compose stack. Preserve the actual public URL; `http://localhost:8127` is only the install default.

This release also adds `channel_test_deliveries` and migrates SQLite schema 1 to 2 on first application start. The updater deliberately refuses the automatic 1→2 schema change and any runtime contract drift. The transition therefore needs a separately approved maintenance window: disable the updater timer, inspect the current contract and healthy digest, arrange an offline SQLite backup and a rollback plan, then manually pin the reviewed v0.4.9 GHCR digest using the **normal** Compose files and `up -d --no-build --no-deps fusion`. Verify health, browser Preview/capture, and SQLite schema 2 before recording the new contract with `snapshot-contract`, `bootstrap-state` and `verify`. Review the results before enabling the timer again. A rollback to a schema-1 image requires restoring the matching offline database backup; the automatic updater will not attempt it.

Keep Golden/local-only images, their tag/digest references, and recovery resources untouched. Legacy images are never swept automatically by the retention updater; each registry-backed legacy digest must be explicitly reviewed and queued before it can be considered for deletion.

## One-time installation (manual approval required)

These steps are examples; choose generic host paths appropriate for your installation. Do not enable the timer until the contract and bootstrap output have been reviewed.

1. Confirm the installation already uses the standardized project, container, network and `changd-fusion-data` volume. Older `changd-fusion-simple_simple-data` volumes are never renamed or adopted automatically; stop the old service and complete the controlled offline migration in the root README before configuring the updater. Copy `deploy/changd-fusion-updater.env.example` to `/etc/changd-fusion/updater.env`, make it root-owned mode `0600`, and set the exact existing paths and health URL. The final Compose file must be this repository's `docker-compose.ghcr.yml`.
2. Back up `/data` using the offline procedure in the root README.
3. Pin a reviewed, healthy initial image manually and start only the `fusion` service without building:

   ```sh
   export FUSION_IMAGE_REF='ghcr.io/mkaand/changd-fusion@sha256:<reviewed-digest>'
   docker compose --project-name 'changd-fusion' \
     -f '<existing-base-compose>' -f '<repo>/docker-compose.ghcr.yml' \
     up -d --no-build --no-deps fusion
   ```

4. With the environment file loaded, record and review the immutable runtime contract. It includes the project/service identity, loopback port, named `/data` volume, networks, declared environment values, seccomp, memory, PID/SHM and restart settings. Protect it because environment values may be sensitive.

   ```sh
   set -a; . /etc/changd-fusion/updater.env; set +a
   /opt/changd-fusion/deploy/simple-updater.sh snapshot-contract
   jq . "$FUSION_CONTRACT_FILE"
   /opt/changd-fusion/deploy/simple-updater.sh bootstrap-state
   /opt/changd-fusion/deploy/simple-updater.sh verify
   ```

   Bootstrap refuses a locally built or mutable-tag-only running image. This guarantees a known immutable rollback target before automation begins.

5. Copy the reviewed service and timer to `/etc/systemd/system/`, adjust only generic installation paths if needed, run `systemctl daemon-reload`, and execute one manual `systemctl start changd-fusion-updater.service`. Review `journalctl -u changd-fusion-updater.service` and application health. Enabling `changd-fusion-updater.timer` is a separate manual approval. The timer checks every five minutes with a small randomized delay and is disabled in the repository.

## Update and failure behavior

Each run uses the existing exclusive `flock`. The updater reconciles any durable transaction before registry discovery or a new deployment. It verifies the immutable master digest and revision, OCI manifest/index and linux/amd64 child manifest bytes, config digest, local image identity, Compose runtime contract, Docker health, loopback health response and SQLite integrity/schema. There are no record-count deployment gates or automatic schema migrations. Compose replacement and local rollback are scoped to:

```text
up -d --no-build --no-deps --pull never fusion
```

The candidate is explicitly pulled by immutable digest before deployment. A local rollback never attempts a registry pull. The named data volume, other services and backups remain untouched. Docker root and project free space are checked before pulls; containerd-backed stores additionally check `FUSION_CONTAINERD_STORE_DIR` (default `/var/lib/containerd`; validate the actual path on the host).

### Durable transaction and retention

- State remains format 1, with backward-compatible `history`, `pending_cleanup`, `legacy_digests` and `last_transaction` fields. The running release is verified and recorded on first use. A legacy recorded rollback digest is imported only if provable, otherwise its immutable reference is preserved for review. This does not schedule deletion.
- `transaction.json` records the current release, state hash, target digest and SQLite baseline and whether the candidate reference preexisted before pulling. Before any Compose mutation, the same journal is atomically updated with the verified candidate metadata and prepared phase. File and filesystem syncs precede progression.
- Only after candidate health, runtime contract and SQLite checks pass does the updater atomically commit state/history and close the journal. It then queues/removes the formerly active immutable image, but **only** when `FUSION_SINGLE_IMAGE_RETENTION=1`. With retention disabled, the queue is maintained without deletion.
- On failed candidate deployment, the still-local previous image is restored and validated; rejection and pending cleanup are committed before closing the journal. If rollback cannot be validated, the journal is marked blocked and both releases are preserved. The automatic timer does not retry blocked recovery. An uncommitted interrupted prepared phase rolls back conservatively; a committed state with a leftover journal is validated and finalized without a second deployment. An interrupted pull is reconciled against the unchanged active image; unverified or preexisting unqueued references are preserved and reported.
- Cleanup is isolated from deployment success. Only recorded, registry-verifiable, exclusively owned immutable references are eligible. Classic config and containerd manifest/index IDs are checked against the registry descriptor graph. Mutable-tagged/shared images, images referenced by **any** running or stopped container, active image identity, unknown ownership, registry failures, inspection errors and open journals are protected. A containerd-backed store may report the exact same immutable repository@digest under RepoTags as well as RepoDigests; this duplicate representation is not a mutable alias. Any other tag/reference still blocks deletion. Removal is by exact repository@digest with no force and no global prune. The final Docker deletion must succeed; otherwise the entry remains pending. Safe no-update or later successful transactions retry pending entries. Unrelated Docker resources are never enumerated for removal.
- During a normal update there may be two releases temporarily. Once cleanup succeeds and no explicitly preserved legacy images remain, steady state has one local application image. Shared layers mean reclaimed bytes need not equal nominal image size.

`retention-status` prints only state/history and transaction metadata (not notification secrets or runtime environment values). Each accepted release records its immutable index/manifest digest, platform manifest, OCI config, revision, version and schema. Historical rollback is possible only while GHCR retains those exact manifests/configs and anonymous access. Keep immutable commit-tagged releases in GHCR; do not use mutable master as a rollback reference. With the timer stopped and explicit approval, run `rollback sha256:<recorded-digest>` (same schema and runtime contract only). It re-pulls and checks the exact accepted history metadata and uses the same transaction mechanism. Keep the timer stopped until the operator decides to resume automatic master deployment.

If an open journal is blocked, stop the timer and inspect the current container, journal, recorded state and local image IDs. After resolving the underlying problem and receiving approval, run `recover-transaction` to explicitly retry the recorded recovery. Never overwrite or delete the journal to bypass a mismatch. For pre-retention legacy `recovery_required` state without a journal, `recover-state` remains available after manual recovery. Schema changes require a separately approved maintenance procedure and consistent offline backup.

### Existing installation rollout (separate production approval)

A GitHub/GHCR application publication does **not** install the host-side updater under `/opt/changd-fusion/deploy/`. The systemd unit deliberately keeps the project directory read-only; do not implement an unreviewed root self-update via a mutable branch or application container. The following is the one-time deployment contract for an existing installation:

1. Read-only inventory: record actual running digest, Docker storage driver and per-store filesystem, all project image references/IDs and container consumers, existing updater source hash, loaded unit/timer/environment (redact secrets), state and journal presence, health and SQLite schema. Verify the installed script and current state are consistent. Do not infer that previous legacy cleanup occurred.
2. After separate approval, stop only the Changd Fusion timer and wait for its updater service/lock to become idle. Preserve the current root-owned host script and a consistent copy of the updater state directory/configuration. Do not modify the database, volume, Compose/security contract or other services.
3. Fetch the exact reviewed **merged GitHub commit** (not a mutable branch or image tag), verify the updater file against its reviewed Git blob or independently reviewed SHA-256, syntax-check it and atomically install it at the existing host-side path with root ownership and existing executable mode. Do not rebuild, reset the repository, run arbitrary remote scripts, or edit source on the server. The existing unit/timer need no change. Keep `FUSION_SINGLE_IMAGE_RETENTION=0` initially. Verify the new script with the existing state/contract; do **not** re-bootstrap or regenerate the contract.
4. With the timer still stopped, review retention status and perform one separately approved normal updater check with cleanup disabled to migrate metadata. Confirm expected digest, health, schema, and unchanged runtime/volume/network. Enable retention only after reviewing the evidence and approval. A later safe no-update run processes the verified queue.
5. Existing local images not in the queue are protected. After an explicit per-digest legacy cleanup approval, use `queue-legacy sha256:<reviewed-digest>` (registry-backed immutable references only), then let a validated no-update cycle handle the queue. Tagged/shared, unknown, registry-missing or running images remain protected, even if more than one image is left. Never force-delete or remove aliases merely to reach a count. Keep the timer disabled during manual commands and resume it only with explicit approval.

Rollback of a host script installation before any transaction is prepared may restore the reviewed saved script/configuration. Once the new updater has created a journal or cleaned an old image, do not revert the updater or overwrite state blindly; first reconcile the new state and ensure the old updater's rollback assumptions hold.

## Notifications

Set both `FUSION_TELEGRAM_BOT_TOKEN` and `FUSION_TELEGRAM_CHAT_ID` in the protected host environment file to receive successful version changes and critical update/rollback failures. Tokens are neither committed nor logged. The application's encrypted notification configuration is deliberately not extracted from SQLite. With no updater-specific credentials, deployment still works and emits only local journal messages; no-update checks without pending cleanup remain silent.

## Recovery and configuration changes

Stop the timer before any intentional Compose change. After reviewing the new port, network, environment, volume and security contract, run `snapshot-contract` manually again. Never regenerate the contract merely to bypass an unexpected mismatch. Never remove or replace the `/data` volume, restore over a live SQLite database, or use broad Docker prune commands.
