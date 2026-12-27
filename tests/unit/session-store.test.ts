import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  SessionChangedError,
  SessionExistsError,
  createSessionStore,
} from "../../lib/session-store.ts";

function withDatabase(
  run: (databasePath: string) => void | Promise<void>,
): () => Promise<void> {
  return async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "timefri-store-"));
    const databasePath = path.join(directory, "test.sqlite");

    try {
      await run(databasePath);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

test(
  "session store starts empty and creates one active session",
  withDatabase((databasePath) => {
    const store = createSessionStore(databasePath);

    assert.equal(store.get(), null);
    const session = store.create({
      id: "session-1",
      eventName: "Write plan",
      startAt: 1000,
    });

    assert.deepEqual(session, {
      id: "session-1",
      eventName: "Write plan",
      startAt: 1000,
      reminderMinutes: 25,
      pausedAt: null,
      pausedMs: 0,
      entries: [],
      version: 1,
      updatedAt: 1000,
    });
    store.close();
  }),
);

test(
  "session store rejects a second active session",
  withDatabase((databasePath) => {
    const store = createSessionStore(databasePath);
    store.create({ id: "session-1", eventName: "First", startAt: 1000 });

    assert.throws(
      () =>
        store.create({ id: "session-2", eventName: "Second", startAt: 2000 }),
      SessionExistsError,
    );
    store.close();
  }),
);

test(
  "session store appends entries in order and increments its version",
  withDatabase((databasePath) => {
    const store = createSessionStore(databasePath);
    store.create({ id: "session-1", eventName: "Write", startAt: 1000 });

    store.append("session-1", "First entry", 2000);
    const session = store.append("session-1", "Second entry", 3000);

    assert.deepEqual(session.entries, ["First entry", "Second entry"]);
    assert.equal(session.version, 3);
    assert.equal(session.updatedAt, 3000);
    store.close();
  }),
);

test(
  "session store rejects changes for a replaced session",
  withDatabase((databasePath) => {
    const store = createSessionStore(databasePath);
    store.create({ id: "session-1", eventName: "Write", startAt: 1000 });

    assert.throws(
      () => store.append("session-old", "Lost entry", 2000),
      SessionChangedError,
    );
    assert.throws(() => store.delete("session-old"), SessionChangedError);
    store.close();
  }),
);

test(
  "session store persists entries after reopening and can delete the session",
  withDatabase((databasePath) => {
    const firstStore = createSessionStore(databasePath);
    firstStore.create({
      id: "session-1",
      eventName: "Persist me",
      startAt: 1000,
      reminderMinutes: 45,
    });
    firstStore.append("session-1", "Saved entry", 2000);
    firstStore.close();

    const secondStore = createSessionStore(databasePath);
    assert.deepEqual(secondStore.get()?.entries, ["Saved entry"]);
    assert.equal(secondStore.get()?.reminderMinutes, 45);
    assert.equal(secondStore.delete("session-1"), true);
    assert.equal(secondStore.get(), null);
    secondStore.close();
  }),
);

test(
  "session store migrates an existing session to the default reminder interval",
  withDatabase((databasePath) => {
    const legacyDatabase = new Database(databasePath);
    legacyDatabase.exec(`
      CREATE TABLE active_session (
        singleton_key INTEGER PRIMARY KEY CHECK (singleton_key = 1),
        id TEXT NOT NULL UNIQUE,
        event_name TEXT NOT NULL,
        start_at INTEGER NOT NULL,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE session_entry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        content TEXT NOT NULL,
        UNIQUE (session_id, position),
        FOREIGN KEY (session_id) REFERENCES active_session(id) ON DELETE CASCADE
      );
      INSERT INTO active_session
        (singleton_key, id, event_name, start_at, version, updated_at)
      VALUES (1, 'legacy-session', 'Legacy', 1000, 1, 1000);
    `);
    legacyDatabase.close();

    const store = createSessionStore(databasePath);
    assert.equal(store.get()?.reminderMinutes, 25);
    assert.equal(store.get()?.pausedAt, null);
    assert.equal(store.get()?.pausedMs, 0);
    store.close();
  }),
);

test(
  "pauses survive reopening and only completed breaks accumulate",
  withDatabase((databasePath) => {
    const store = createSessionStore(databasePath);
    store.create({ id: "s", eventName: "Read", startAt: 1000 });
    const paused = store.setPaused("s", true, 1, 2500);
    assert.equal(paused.version, 2);
    assert.equal(paused.pausedAt, 2500);
    store.append("s", "During break", 3000);
    store.close();

    const reopened = createSessionStore(databasePath);
    assert.equal(reopened.get()?.pausedAt, 2500);
    const resumed = reopened.setPaused("s", false, 3, 4500);
    assert.equal(resumed.pausedAt, null);
    assert.equal(resumed.pausedMs, 2000);
    reopened.setPaused("s", true, 4, 5000);
    const final = reopened.setPaused("s", false, 5, 8000);
    assert.equal(final.pausedMs, 5000);
    assert.equal(final.startAt, 1000);
    assert.deepEqual(final.entries, ["During break"]);
    reopened.close();
  }),
);

test(
  "WeChat preferences survive session deletion and server restarts",
  withDatabase((databasePath) => {
    const store = createSessionStore(databasePath);
    assert.equal(store.isWeChatReminderEnabled(), true);
    store.setWeChatReminderEnabled(false);
    store.create({ id: "a", eventName: "Write", startAt: 0 });
    store.delete("a");
    store.close();
    const reopened = createSessionStore(databasePath);
    assert.equal(reopened.isWeChatReminderEnabled(), false);
    reopened.setWeChatReminderEnabled(true);
    assert.equal(reopened.isWeChatReminderEnabled(), true);
    reopened.close();
  }),
);
