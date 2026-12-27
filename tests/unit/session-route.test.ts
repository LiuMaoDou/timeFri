import assert from "node:assert/strict";
import test from "node:test";

import { createSessionHandlers } from "../../app/api/session/route.ts";
import { createSessionStore } from "../../lib/session-store.ts";

test("GET /api/session returns null before a session starts", async () => {
  const store = createSessionStore(":memory:");
  const handlers = createSessionHandlers(store, Date.now, false);

  const response = await handlers.GET();

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, session: null, wechatReminderEnabled: null });
  store.close();
});

test("POST /api/session creates and returns the shared session", async () => {
  const store = createSessionStore(":memory:");
  const handlers = createSessionHandlers(store);

  const response = await handlers.POST(
    new Request("http://localhost/api/session", {
      method: "POST",
      body: JSON.stringify({
        id: "session-1",
        eventName: "  Write plan  ",
        startAt: 1000,
        reminderMinutes: 45,
      }),
    }),
  );

  assert.equal(response.status, 201);
  assert.equal((await response.json()).session.eventName, "Write plan");
  assert.equal(store.get()?.id, "session-1");
  assert.equal(store.get()?.reminderMinutes, 45);
  store.close();
});

test("POST /api/session rejects invalid input and an existing session", async () => {
  const store = createSessionStore(":memory:");
  const handlers = createSessionHandlers(store);

  const invalidResponse = await handlers.POST(
    new Request("http://localhost/api/session", {
      method: "POST",
      body: JSON.stringify({ id: "", eventName: "", startAt: "now" }),
    }),
  );
  assert.equal(invalidResponse.status, 400);
  assert.equal((await invalidResponse.json()).code, "INVALID_INPUT");

  store.create({ id: "session-1", eventName: "First", startAt: 1000 });
  const conflictResponse = await handlers.POST(
    new Request("http://localhost/api/session", {
      method: "POST",
      body: JSON.stringify({
        id: "session-2",
        eventName: "Second",
        startAt: 2000,
      }),
    }),
  );
  assert.equal(conflictResponse.status, 409);
  assert.equal((await conflictResponse.json()).code, "SESSION_EXISTS");
  store.close();
});

test("PATCH /api/session appends a trimmed entry", async () => {
  const store = createSessionStore(":memory:");
  const handlers = createSessionHandlers(store, () => 2000);
  store.create({ id: "session-1", eventName: "Write", startAt: 1000 });

  const response = await handlers.PATCH(
    new Request("http://localhost/api/session", {
      method: "PATCH",
      body: JSON.stringify({
        sessionId: "session-1",
        content: "  Saved note  ",
      }),
    }),
  );

  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).session.entries, ["Saved note"]);
  assert.equal(store.get()?.updatedAt, 2000);
  store.close();
});

test("PATCH /api/session rejects stale sessions and oversized entries", async () => {
  const store = createSessionStore(":memory:");
  const handlers = createSessionHandlers(store);
  store.create({ id: "session-1", eventName: "Write", startAt: 1000 });

  const staleResponse = await handlers.PATCH(
    new Request("http://localhost/api/session", {
      method: "PATCH",
      body: JSON.stringify({ sessionId: "session-old", content: "Note" }),
    }),
  );
  assert.equal(staleResponse.status, 409);
  assert.equal((await staleResponse.json()).code, "SESSION_CHANGED");

  const oversizedResponse = await handlers.PATCH(
    new Request("http://localhost/api/session", {
      method: "PATCH",
      body: JSON.stringify({
        sessionId: "session-1",
        content: "x".repeat(2001),
      }),
    }),
  );
  assert.equal(oversizedResponse.status, 400);
  store.close();
});

test("DELETE /api/session ends the matching session without requiring Flomo", async () => {
  const store = createSessionStore(":memory:");
  const handlers = createSessionHandlers(store);
  store.create({ id: "session-1", eventName: "Write", startAt: 1000 });
  store.append("session-1", "Saved note", 2000);

  const response = await handlers.DELETE(
    new Request("http://localhost/api/session", {
      method: "DELETE",
      body: JSON.stringify({ sessionId: "session-1" }),
    }),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(store.get(), null);
  store.close();
});

test("DELETE /api/session rejects invalid and stale session ids", async () => {
  const store = createSessionStore(":memory:");
  const handlers = createSessionHandlers(store);
  store.create({ id: "session-1", eventName: "Write", startAt: 1000 });

  const invalidResponse = await handlers.DELETE(
    new Request("http://localhost/api/session", {
      method: "DELETE",
      body: JSON.stringify({ sessionId: "" }),
    }),
  );
  assert.equal(invalidResponse.status, 400);
  assert.equal((await invalidResponse.json()).code, "INVALID_INPUT");

  const staleResponse = await handlers.DELETE(
    new Request("http://localhost/api/session", {
      method: "DELETE",
      body: JSON.stringify({ sessionId: "session-old" }),
    }),
  );
  const staleBody = await staleResponse.json();
  assert.equal(staleResponse.status, 409);
  assert.equal(staleBody.code, "SESSION_CHANGED");
  assert.equal(staleBody.session.id, "session-1");
  assert.notEqual(store.get(), null);
  store.close();
});

test("PATCH /api/session pauses and resumes using server time and the current version", async () => {
  const store = createSessionStore(":memory:");
  store.create({ id: "s", eventName: "Write", startAt: 1000 });
  let now = 2000;
  const handlers = createSessionHandlers(store, () => now);
  const update = (action: string, version: number, sessionId = "s") =>
    handlers.PATCH(new Request("http://localhost/api/session", {
      method: "PATCH",
      body: JSON.stringify({ sessionId, action, version }),
    }));

  assert.equal((await update("stop", 1)).status, 400);
  assert.equal((await update("pause", 1, "old")).status, 409);
  const paused = await update("pause", 1);
  assert.equal(paused.status, 200);
  assert.equal((await paused.json()).session.pausedAt, 2000);

  now = 6000;
  const stale = await update("resume", 1);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).session.pausedAt, 2000);
  const resumed = await update("resume", 2);
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json()).session.pausedMs, 4000);
  assert.equal(store.get()?.pausedAt, null);
  store.close();
});

test("session sync includes the shared preference even when the timer has not changed", async () => {
  const store = createSessionStore(":memory:");
  const handlers = createSessionHandlers(store, Date.now, true);
  const before = await handlers.GET();
  assert.equal((await before.json()).wechatReminderEnabled, true);
  store.setWeChatReminderEnabled(false);
  const after = await handlers.GET();
  assert.equal((await after.json()).wechatReminderEnabled, false);
  store.close();
});
