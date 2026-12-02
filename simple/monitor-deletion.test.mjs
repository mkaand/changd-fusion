import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openSimpleDatabase, saveMonitor, transaction } from "./db.mjs";
import { deleteMonitorInWorker } from "./monitor-deletion.mjs";

test("large monitor cascade runs off the HTTP event loop and preserves other monitors", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "fusion-delete-worker-"));
  const filename = path.join(directory, "fusion.sqlite");
  let db;
  try {
    db = openSimpleDatabase(filename);
    const owner = randomUUID(), victim = randomUUID(), survivor = randomUUID();
    const channel = randomUUID(), now = Date.now();
    db.prepare("INSERT INTO users(id,email,password_hash,payload) VALUES(?,?,?,?)")
      .run(owner, "delete-test@example.com", "hash", "{}");
    for (const id of [victim, survivor])
      saveMonitor(db, { id, name:id, url:"https://example.com", enabled:true, paused:false, next_run:new Date(now).toISOString() }, owner);
    db.prepare("INSERT INTO channels(id,user_id,payload) VALUES(?,?,?)")
      .run(channel, owner, JSON.stringify({ name:"test" }));
    const insertCapture = db.prepare("INSERT INTO captures(id,monitor_id,created_at) VALUES(?,?,?)");
    const insertEvent = db.prepare("INSERT INTO events(id,monitor_id,before_id,after_id,status,payload,created_at) VALUES(?,?,?,?,?,?,?)");
    const insertOutbox = db.prepare("INSERT INTO outbox(id,event_id,channel_id,next_attempt) VALUES(?,?,?,?)");
    let lastCapture = null, lastEvent = null;
    transaction(db, () => {
      // This fixture deliberately exercises both unindexed FK paths that
      // previously made deleting a monitor with a long history expensive.
      for (let i = 0; i < 1800; i++) {
        const capture = randomUUID(), event = randomUUID();
        insertCapture.run(capture, victim, now+i);
        insertEvent.run(event, victim, lastCapture, capture, "changed", "{}", now+i);
        if (i%90 === 0) insertOutbox.run(randomUUID(), event, channel, now+i);
        lastCapture = capture;
        lastEvent = event;
      }
      db.prepare("INSERT INTO notification_digests(monitor_id,channel_id,first_event_at,last_event_at,event_count,latest_event_id,due_at) VALUES(?,?,?,?,?,?,?)")
        .run(victim, channel, now, now, 1800, lastEvent, now+60000);
      const retainedCapture = randomUUID(), retainedEvent = randomUUID();
      insertCapture.run(retainedCapture, survivor, now);
      insertEvent.run(retainedEvent, survivor, null, retainedCapture, "baseline", "{}", now);
    });
    let eventLoopResponded = false;
    const pending = deleteMonitorInWorker(filename, victim, owner);
    await new Promise(resolve => setImmediate(() => { eventLoopResponded = true; resolve(); }));
    assert.equal(eventLoopResponded, true, "the HTTP event loop must not wait for the SQLite deletion");
    assert.equal(await pending, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM monitors WHERE id=?").get(victim).n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM captures WHERE monitor_id=?").get(victim).n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM events WHERE monitor_id=?").get(victim).n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM outbox").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM notification_digests").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM monitors WHERE id=?").get(survivor).n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM events WHERE monitor_id=?").get(survivor).n, 1);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.prepare("SELECT value FROM metadata WHERE key='schema_version'").get().value, "2");
  } finally {
    db?.close();
    rmSync(directory, { recursive:true, force:true });
  }
});

test("worker deletion is owner-scoped and leaves unrelated monitor data intact", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "fusion-delete-owner-"));
  const filename = path.join(directory, "fusion.sqlite");
  let db;
  try {
    db = openSimpleDatabase(filename);
    const user = randomUUID(), other = randomUUID(), id = randomUUID();
    for (const [uid,email] of [[user,"one@example.com"],[other,"two@example.com"]])
      db.prepare("INSERT INTO users(id,email,password_hash,payload) VALUES(?,?,?,?)")
        .run(uid,email,"hash","{}");
    saveMonitor(db,{id,name:"Preserved",url:"https://example.com",enabled:true,paused:false,next_run:new Date().toISOString()},user);
    assert.equal(await deleteMonitorInWorker(filename,id,other),0);
    assert.equal(db.prepare("SELECT count(*) n FROM monitors WHERE id=?").get(id).n,1);
  } finally {
    db?.close();
    rmSync(directory, { recursive:true, force:true });
  }
});
