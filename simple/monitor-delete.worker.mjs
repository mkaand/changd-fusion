import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

// A dedicated SQLite connection keeps large ON DELETE CASCADE statements
// off the HTTP/healthcheck event loop. SQLite enforces one writer via WAL.
let db;
try {
  db = new DatabaseSync(workerData.filename, { enableForeignKeyConstraints: true });
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  const result = db.prepare("DELETE FROM monitors WHERE id=? AND user_id=?")
    .run(workerData.id, workerData.userId);
  parentPort.postMessage({ deleted: result.changes });
} finally {
  db?.close();
}
