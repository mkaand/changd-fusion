import { Worker } from "node:worker_threads";

// Do not use DatabaseSync on the request thread: cascades can scan many
// capture/event/notification rows and starve HTTP healthchecks.
export function deleteMonitorInWorker(filename, id, userId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(new URL("./monitor-delete.worker.mjs", import.meta.url), {
      workerData: { filename, id, userId },
    });
    worker.once("message", (result) => {
      if (settled) return;
      settled = true;
      resolve(result.deleted);
    });
    worker.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    worker.once("exit", (code) => {
      if (settled) return;
      settled = true;
      reject(new Error("monitor_delete_worker_exited_" + code));
    });
  });
}
