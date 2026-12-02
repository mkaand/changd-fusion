import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openSimpleDatabase, saveMonitor } from "./db.mjs";
import { createMonitorDeletionJobs } from "./monitor-deletion-jobs.mjs";

function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), "fusion-durable-delete-"));
  const filename = path.join(directory, "fusion.sqlite");
  const db = openSimpleDatabase(filename);
  const userId = randomUUID(), monitorId = randomUUID(), otherId = randomUUID();
  db.prepare("INSERT INTO users(id,email,password_hash,payload) VALUES(?,?,?,?)")
    .run(userId, "deletion@example.com", "hash", "{}");
  for (const id of [monitorId, otherId])
    saveMonitor(db, {id, name:"Test", url:"https://example.com", next_run:new Date().toISOString(), enabled:true, paused:false}, userId);
  return {directory, filename, db, userId, monitorId, otherId,
    close() {db.close(); rmSync(directory, {recursive:true, force:true});}};
}

test("returns a durable receipt before a long deletion completes and deduplicates repeat requests", async () => {
  const f = fixture();
  let resolveWorker, calls = 0;
  const operation = new Promise((resolve) => {resolveWorker = resolve;});
  try {
    const jobs = createMonitorDeletionJobs(f.db, {filename:f.filename, deleteFn:async () => {calls++;return operation;}});
    const start = jobs.begin({userId:f.userId, monitorId:f.monitorId, monitorName:"Old monitor"});
    assert.equal(start.job.status,"running");
    assert.match(start.job.id, /^[0-9a-f-]{36}$/);
    assert.equal(jobs.list(f.userId)[0].status,"running");
    const same = jobs.begin({userId:f.userId, monitorId:f.monitorId, monitorName:"Old monitor"});
    assert.equal(same.job.id, start.job.id, "repeated requests must not initiate another deletion");
    assert.throws(() => jobs.begin({userId:f.userId, monitorId:f.otherId, monitorName:"Other"}), {status:409});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls,1);
    assert.equal(jobs.list(f.userId)[0].status,"running");
    f.db.prepare("DELETE FROM monitors WHERE id=?").run(f.monitorId);
    resolveWorker(1);
    assert.equal((await start.completed).status,"succeeded");
    assert.equal(jobs.list(f.userId)[0].status,"succeeded");
    assert.equal(jobs.list("another-user").length,0,"receipts must be owner-scoped");
    assert.equal(f.db.prepare("SELECT count(*) n FROM monitors WHERE id=?").get(f.otherId).n,1);
  } finally {f.close();}
});

test("failed worker records a sanitized error, does not remove the monitor, and permits explicit retry", async () => {
  const f = fixture();
  let count=0;
  try {
    const jobs = createMonitorDeletionJobs(f.db,{filename:f.filename,deleteFn:async () => {
      if(++count === 1) throw Object.assign(Error("Sensitive information"), {code:"SQLITE_BUSY"});
      return f.db.prepare("DELETE FROM monitors WHERE id=? AND user_id=?").run(f.monitorId, f.userId).changes;
    }});
    const first=jobs.begin({userId:f.userId,monitorId:f.monitorId,monitorName:"Busy"});
    assert.deepEqual(((await first.completed).status), "failed");
    assert.equal(jobs.list(f.userId)[0].error_code,"SQLITE_BUSY");
    assert.equal(JSON.stringify(jobs.list(f.userId)).includes("Sensitive information"),false);
    assert.equal(f.db.prepare("SELECT count(*) n FROM monitors WHERE id=?").get(f.monitorId).n,1);
    const second=jobs.begin({userId:f.userId,monitorId:f.monitorId,monitorName:"Busy"});
    assert.notEqual(second.job.id,first.job.id);
    assert.equal((await second.completed).status,"succeeded");
    assert.equal(jobs.list(f.userId).length,2);
    assert.equal(f.db.prepare("SELECT count(*) n FROM monitors WHERE id=?").get(f.otherId).n,1);
  } finally {f.close();}
});

test("after restart a previously running receipt is reconciled with actual SQLite commit state", async () => {
  const f = fixture();
  const never = new Promise(() => {});
  try {
    const paused = createMonitorDeletionJobs(f.db,{filename:f.filename,deleteFn:()=>never});
    const inFlight = paused.begin({userId:f.userId,monitorId:f.monitorId,monitorName:"Before restart"});
    const afterRestart = createMonitorDeletionJobs(f.db,{filename:f.filename});
    assert.equal(afterRestart.list(f.userId)[0].status,"interrupted");
    assert.equal(afterRestart.list(f.userId)[0].error_code,"operation_interrupted");
    // Simulate a committed deletion whose completion receipt was not written.
    f.db.prepare("DELETE FROM monitors WHERE id=?").run(f.monitorId);
    const row=JSON.parse(f.db.prepare("SELECT value FROM metadata WHERE key=?").get("monitor_deletions:"+f.userId).value);
    row[0].status="running";
    f.db.prepare("UPDATE metadata SET value=? WHERE key=?")
      .run(JSON.stringify(row),"monitor_deletions:"+f.userId);
    assert.equal(afterRestart.list(f.userId)[0].status,"succeeded");
    assert.equal(afterRestart.list(f.userId)[0].error_code,null);
    assert.equal(inFlight.job.status,"running","original request was never auto-retried");
  } finally {f.close();}
});
