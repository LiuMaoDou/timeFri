import assert from "node:assert/strict";
import test from "node:test";

import { createReminderHandlers } from "../../app/api/reminder/route.ts";
import { createSessionStore } from "../../lib/session-store.ts";

test("POST /api/reminder delivers and deduplicates the current interval", async () => {
  const store = createSessionStore(":memory:");
  store.create({
    id: "session-1",
    eventName: "Focus",
    startAt: 0,
    reminderMinutes: 1,
  });
  let deliveries = 0;
  let deliveredMessage: { text: string; desp: string } | null = null;
  const handlers = createReminderHandlers(
    store,
    async (message) => {
      deliveries += 1;
      deliveredMessage = message;
    },
    () => 60_000,
  );
  const request = () =>
    new Request("http://localhost/api/reminder", {
      method: "POST",
      body: JSON.stringify({ sessionId: "session-1", interval: 1 }),
    });

  const firstResponse = await handlers.POST(request());
  const secondResponse = await handlers.POST(request());

  assert.equal(firstResponse.status, 200);
  assert.equal((await firstResponse.json()).delivered, true);
  assert.equal(secondResponse.status, 200);
  assert.equal((await secondResponse.json()).deduplicated, true);
  assert.equal(deliveries, 1);
  assert.deepEqual(deliveredMessage, {
    text: "远眺提醒 1",
    desp: "该远眺啦~\n\n当前任务：Focus\n已持续：1 × 1 分钟",
  });
  store.close();
});

test("GET and POST /api/reminder report a missing Xtuis configuration", async () => {
  const store = createSessionStore(":memory:");
  const handlers = createReminderHandlers(store, null);

  const statusResponse = await handlers.GET();
  const sendResponse = await handlers.POST(
    new Request("http://localhost/api/reminder", {
      method: "POST",
      body: JSON.stringify({ sessionId: "session-1", interval: 1 }),
    }),
  );

  assert.deepEqual(await statusResponse.json(), {
    ok: true,
    wechatNotificationConfigured: false,
    wechatReminderEnabled: null,
  });
  assert.equal(sendResponse.status, 503);
  assert.equal((await sendResponse.json()).code, "NOT_CONFIGURED");
  store.close();
});

test("POST /api/reminder rejects stale and unrelated reminders", async () => {
  const store = createSessionStore(":memory:");
  store.create({
    id: "session-1",
    eventName: "Focus",
    startAt: 0,
    reminderMinutes: 1,
  });
  const handlers = createReminderHandlers(store, async () => {}, () => 60_000);

  const staleResponse = await handlers.POST(
    new Request("http://localhost/api/reminder", {
      method: "POST",
      body: JSON.stringify({ sessionId: "session-1", interval: 2 }),
    }),
  );
  const unrelatedResponse = await handlers.POST(
    new Request("http://localhost/api/reminder", {
      method: "POST",
      body: JSON.stringify({ sessionId: "session-2", interval: 1 }),
    }),
  );

  assert.equal(staleResponse.status, 409);
  assert.equal(unrelatedResponse.status, 400);
  store.close();
});

test("reminders stop during breaks and resume with the remaining time", async () => {
  const store = createSessionStore(":memory:");
  store.create({ id: "s", eventName: "Read", startAt: 0, reminderMinutes: 1 });
  let now = 60_000;
  let deliveries = 0;
  const handlers = createReminderHandlers(store, async () => {
    deliveries += 1;
  }, () => now);
  const send = () => handlers.POST(new Request("http://localhost/api/reminder", {
    method: "POST",
    body: JSON.stringify({ sessionId: "s", interval: 1 }),
  }));

  store.setPaused("s", true, 1, 45_000);
  assert.equal((await send()).status, 409);
  store.setPaused("s", false, 2, now);
  assert.equal((await send()).status, 409);
  assert.equal(deliveries, 0);
  now += 15_000;
  assert.equal((await send()).status, 200);
  assert.equal(deliveries, 1);
  store.close();
});

function preferenceRequest(enabled: unknown) {
  return new Request("http://localhost/api/reminder", {
    method: "PATCH",
    body: JSON.stringify({ enabled }),
  });
}

test("a shared switch blocks stale tabs and allows later WeChat reminders", async () => {
  const store = createSessionStore(":memory:");
  store.create({ id: "s", eventName: "Read", startAt: 0, reminderMinutes: 1 });
  let sent = 0;
  const handlers = createReminderHandlers(store, async () => { sent += 1; }, () => 60_000);
  const send = () => handlers.POST(new Request("http://localhost/api/reminder", {
    method: "POST",
    body: JSON.stringify({ sessionId: "s", interval: 1 }),
  }));

  assert.equal((await (await handlers.GET()).json()).wechatReminderEnabled, true);
  assert.equal((await handlers.PATCH(preferenceRequest("false"))).status, 400);
  assert.equal((await handlers.PATCH(preferenceRequest(false))).status, 200);
  assert.equal((await (await handlers.GET()).json()).wechatReminderEnabled, false);
  assert.equal((await (await send()).json()).disabled, true);
  assert.equal(sent, 0);
  assert.equal((await handlers.PATCH(preferenceRequest(true))).status, 200);
  assert.equal((await (await send()).json()).delivered, true);
  assert.equal(sent, 1);
  store.close();
});

test("an unconfigured server cannot enable delivery", async () => {
  const store = createSessionStore(":memory:");
  store.setWeChatReminderEnabled(false);
  const handlers = createReminderHandlers(store, null);
  assert.equal((await handlers.PATCH(preferenceRequest(true))).status, 503);
  assert.equal(store.isWeChatReminderEnabled(), false);
  store.close();
});
