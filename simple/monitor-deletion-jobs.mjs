import { randomUUID } from "node:crypto";
import { deleteMonitorInWorker } from "./monitor-deletion.mjs";

const PREFIX = "monitor_deletions:";
const KEEP = 30;
const terminal = new Set(["succeeded", "failed", "interrupted"]);

// Existing SQLite metadata table stores bounded, owner-scoped job receipts.
// No new service, container, database schema version or migration.
export function createMonitorDeletionJobs(db, { filename, deleteFn = deleteMonitorInWorker, clock = Date.now, log = console } = {}) {
  if (!filename) throw Error("monitor_deletion_database_required");
  const find = db.prepare("SELECT 1 FROM monitors WHERE id=? AND user_id=?");
  const read = db.prepare("SELECT value FROM metadata WHERE key=?");
  const write = db.prepare("INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  let active = null;

  const load = (userId) => {
    const raw = read.get(PREFIX + userId)?.value;
    return raw ? JSON.parse(raw) : [];
  };
  const save = (userId, items) =>
    write.run(PREFIX + userId, JSON.stringify(items.slice(0, KEEP)));
  const publicJob = (job) => ({
    id: job.id, monitor_id: job.monitor_id, monitor_name: job.monitor_name,
    status: job.status, started_at: job.started_at, finished_at: job.finished_at ?? null,
    duration_ms: job.duration_ms ?? null, error_code: job.error_code ?? null,
  });
  const safeError = (error) => {
    const code = typeof error?.code === "string" ? error.code : "";
    return ["SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_FULL", "SQLITE_CONSTRAINT_FOREIGNKEY", "SQLITE_IOERR"].includes(code)
      ? code : "monitor_delete_failed";
  };

  // A worker cannot outlive its owning Node process. After a restart an
  // incomplete receipt is reconciled with committed SQLite state, not retried
  // automatically. This avoids duplicate destructive operations.
  function list(userId) {
    const entries = load(userId);
    let changed = false;
    for (const job of entries) {
      if (job.status !== "running" || active?.job.id === job.id) continue;
      job.status = find.get(job.monitor_id, userId) ? "interrupted" : "succeeded";
      job.finished_at = new Date(clock()).toISOString();
      job.error_code = job.status === "interrupted" ? "operation_interrupted" : null;
      changed = true;
    }
    if (changed) save(userId, entries);
    return entries.map(publicJob);
  }

  function begin({ userId, monitorId, monitorName }) {
    list(userId);
    if (active) {
      if (active.job.monitor_id === monitorId && active.userId === userId)
        return { job: publicJob(active.job), completed: active.completed };
      const error = Error("Another monitor deletion is in progress");
      error.status = 409;
      throw error;
    }
    const timestamp = clock();
    const job = {
      id: randomUUID(), monitor_id: monitorId, monitor_name: monitorName,
      status: "running", started_at: new Date(timestamp).toISOString(),
    };
    save(userId, [job, ...load(userId)]);
    // Start after the immediate HTTP response can be scheduled; the worker
    // continues independently of any browser connection or client timeout.
    const completed = Promise.resolve().then(() => deleteFn(filename, monitorId, userId))
      .then((deleted) => {
        if (deleted !== 1 && find.get(monitorId, userId))
          throw Object.assign(Error("Monitor was not deleted"), { code: "MONITOR_NOT_DELETED" });
        return { status: "succeeded", error_code: null };
      })
      .catch((error) => ({ status: "failed", error_code: safeError(error) }))
      .then((result) => {
        const now = clock();
        const current = load(userId);
        const entry = current.find((item) => item.id === job.id);
        if (entry) {
          Object.assign(entry, result, {
            finished_at: new Date(now).toISOString(), duration_ms: Math.max(0, now - timestamp),
          });
          save(userId, current);
        }
        log.info?.(JSON.stringify({
          operation: "monitor_delete", status: result.status,
          duration_ms: Math.max(0, now - timestamp), code: result.error_code,
        }));
        return publicJob(entry ?? { ...job, ...result, finished_at: new Date(now).toISOString() });
      })
      .catch((error) => {
        // A detached HTTP operation must never leave an unhandled rejection
        // that can terminate the whole Node process if receipt persistence fails.
        log.error?.(JSON.stringify({ operation: "monitor_delete", status: "receipt_error", code: safeError(error) }));
        return publicJob({ ...job, status: "failed", error_code: "receipt_write_failed",
          finished_at: new Date(clock()).toISOString() });
      })
      .finally(() => { if (active?.job.id === job.id) active = null; });
    active = { job, userId, completed };
    return { job: publicJob(job), completed };
  }

  return { begin, list, isDeleting: () => Boolean(active), isTerminal: (status) => terminal.has(status) };
}
