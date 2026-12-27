import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";

import type { ActiveSession, StoredSession } from "./session.ts";

export type { StoredSession } from "./session.ts";

export type CreateSessionInput = Pick<
  ActiveSession,
  "id" | "eventName" | "startAt"
> & {
  reminderMinutes?: number;
};

type SessionRow = {
  id: string;
  event_name: string;
  start_at: number;
  paused_at: number | null;
  paused_ms: number;
  reminder_minutes: number;
  version: number;
  updated_at: number;
};

type EntryRow = {
  content: string;
};

export class SessionExistsError extends Error {
  constructor() {
    super("An active session already exists.");
    this.name = "SessionExistsError";
  }
}

export class SessionChangedError extends Error {
  constructor() {
    super("The active session changed.");
    this.name = "SessionChangedError";
  }
}

export type SessionStore = {
  get(): StoredSession | null;
  isWeChatReminderEnabled(): boolean;
  setWeChatReminderEnabled(enabled: boolean): void;
  create(input: CreateSessionInput): StoredSession;
  append(sessionId: string, content: string, now?: number): StoredSession;
  setPaused(sessionId: string, paused: boolean, version: number, now: number): StoredSession;
  delete(sessionId: string): boolean;
  close(): void;
};

function ensureDatabaseDirectory(databasePath: string) {
  if (databasePath === ":memory:") return;
  mkdirSync(path.dirname(databasePath), { recursive: true });
}

export function createSessionStore(databasePath: string): SessionStore {
  ensureDatabaseDirectory(databasePath);
  const database = new Database(databasePath);

  database.pragma("foreign_keys = ON");
  database.exec(`
    CREATE TABLE IF NOT EXISTS reminder_preferences (
      singleton_key INTEGER PRIMARY KEY CHECK (singleton_key = 1),
      wechat_enabled INTEGER NOT NULL CHECK (wechat_enabled IN (0, 1))
    );

    CREATE TABLE IF NOT EXISTS active_session (
      singleton_key INTEGER PRIMARY KEY CHECK (singleton_key = 1),
      id TEXT NOT NULL UNIQUE,
      event_name TEXT NOT NULL,
      start_at INTEGER NOT NULL,
      paused_at INTEGER,
      paused_ms INTEGER NOT NULL DEFAULT 0,
      reminder_minutes INTEGER NOT NULL DEFAULT 25,
      version INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_entry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      content TEXT NOT NULL,
      UNIQUE (session_id, position),
      FOREIGN KEY (session_id) REFERENCES active_session(id) ON DELETE CASCADE
    );
  `);

  const activeSessionColumns = database
    .prepare<[], { name: string }>("PRAGMA table_info(active_session)")
    .all();
  if (!activeSessionColumns.some((column) => column.name === "reminder_minutes")) {
    database.exec(`
      ALTER TABLE active_session
      ADD COLUMN reminder_minutes INTEGER NOT NULL DEFAULT 25
    `);
  }

  if (!activeSessionColumns.some((column) => column.name === "paused_at")) {
    database.exec("ALTER TABLE active_session ADD COLUMN paused_at INTEGER");
  }
  if (!activeSessionColumns.some((column) => column.name === "paused_ms")) {
    database.exec("ALTER TABLE active_session ADD COLUMN paused_ms INTEGER NOT NULL DEFAULT 0");
  }

  // A missing preference keeps existing installations opted in to configured WeChat reminders.
  const readPreference = database.prepare<[], { wechat_enabled: number }>(
    "SELECT wechat_enabled FROM reminder_preferences WHERE singleton_key = 1",
  );
  const writePreference = database.prepare(`
    INSERT INTO reminder_preferences (singleton_key, wechat_enabled)
    VALUES (1, ?)
    ON CONFLICT(singleton_key) DO UPDATE SET wechat_enabled = excluded.wechat_enabled
  `);

  const selectSession = database.prepare<[], SessionRow>(`
    SELECT id, event_name, start_at, paused_at, paused_ms, reminder_minutes, version, updated_at
    FROM active_session
    WHERE singleton_key = 1
  `);
  const selectEntries = database.prepare<[string], EntryRow>(`
    SELECT content
    FROM session_entry
    WHERE session_id = ?
    ORDER BY position ASC
  `);

  function get(): StoredSession | null {
    const row = selectSession.get();
    if (!row) return null;

    return {
      id: row.id,
      eventName: row.event_name,
      startAt: row.start_at,
      pausedAt: row.paused_at,
      pausedMs: row.paused_ms,
      reminderMinutes: row.reminder_minutes,
      entries: selectEntries.all(row.id).map((entry) => entry.content),
      version: row.version,
      updatedAt: row.updated_at,
    };
  }

  function create(input: CreateSessionInput): StoredSession {
    try {
      database
        .prepare(
          `INSERT INTO active_session
            (singleton_key, id, event_name, start_at, reminder_minutes, version, updated_at)
           VALUES (1, ?, ?, ?, ?, 1, ?)`,
        )
        .run(
          input.id,
          input.eventName,
          input.startAt,
          input.reminderMinutes ?? 25,
          input.startAt,
        );
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint")) {
        throw new SessionExistsError();
      }
      throw error;
    }

    return get() as StoredSession;
  }

  const appendTransaction = database.transaction(
    (sessionId: string, content: string, now: number) => {
      const session = selectSession.get();
      if (!session || session.id !== sessionId) {
        throw new SessionChangedError();
      }

      const position = database
        .prepare<[string], { next_position: number }>(`
          SELECT COALESCE(MAX(position) + 1, 0) AS next_position
          FROM session_entry
          WHERE session_id = ?
        `)
        .get(sessionId)?.next_position ?? 0;

      database
        .prepare(
          `INSERT INTO session_entry (session_id, position, content)
           VALUES (?, ?, ?)`,
        )
        .run(sessionId, position, content);
      database
        .prepare(
          `UPDATE active_session
           SET version = version + 1, updated_at = ?
           WHERE singleton_key = 1 AND id = ?`,
        )
        .run(now, sessionId);

      return get() as StoredSession;
    },
  );

  function append(
    sessionId: string,
    content: string,
    now = Date.now(),
  ): StoredSession {
    return appendTransaction.immediate(sessionId, content, now);
  }

  const setPaused = database.transaction(
    (sessionId: string, paused: boolean, version: number, now: number) => {
      const session = selectSession.get();
      if (!session || session.id !== sessionId || session.version !== version) {
        throw new SessionChangedError();
      }

      if (paused !== (session.paused_at !== null)) {
        const breakMs = session.paused_at === null
          ? 0
          : Math.max(0, now - session.paused_at);
        database
          .prepare(
            `UPDATE active_session
             SET paused_at = ?, paused_ms = paused_ms + ?,
                 version = version + 1, updated_at = ?
             WHERE singleton_key = 1 AND id = ?`,
          )
          .run(paused ? now : null, breakMs, now, sessionId);
      }

      return get() as StoredSession;
    },
  );

  function deleteSession(sessionId: string): boolean {
    const session = selectSession.get();
    if (!session || session.id !== sessionId) {
      throw new SessionChangedError();
    }

    return database
      .prepare("DELETE FROM active_session WHERE singleton_key = 1 AND id = ?")
      .run(sessionId).changes === 1;
  }

  return {
    get,
    isWeChatReminderEnabled: () => readPreference.get()?.wechat_enabled !== 0,
    setWeChatReminderEnabled(enabled) {
      writePreference.run(enabled ? 1 : 0);
    },
    create,
    append,
    setPaused: setPaused.immediate,
    delete: deleteSession,
    close: () => database.close(),
  };
}

const globalStore = globalThis as typeof globalThis & {
  timeFriSessionStore?: SessionStore;
};

export function getSessionStore(): SessionStore {
  if (!globalStore.timeFriSessionStore) {
    const databasePath =
      process.env.TIMEFRI_DATABASE_PATH ??
      path.join(process.cwd(), "data", "timefri.sqlite");
    globalStore.timeFriSessionStore = createSessionStore(databasePath);
  }

  return globalStore.timeFriSessionStore;
}
