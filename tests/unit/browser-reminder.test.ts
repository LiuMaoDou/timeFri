import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import {
  browserReminderState,
  setBrowserReminders,
  showBrowserReminder,
} from "../../lib/browser-reminder.ts";

const marker = { sessionId: "focus", interval: 2, minutes: 25 };

function mockBrowser(t: TestContext, permission: NotificationPermission) {
  const storage = new Map<string, string>();
  const sent: NotificationOptions[] = [];
  const browser = {
    isSecureContext: true,
    localStorage: {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    Notification: class {
      static permission = permission;
      static requestPermission = t.mock.fn(async () => {
        this.permission = "granted";
        return this.permission;
      });
      constructor(_title: string, options: NotificationOptions) {
        sent.push(options);
      }
    },
    navigator: {},
  };
  Object.defineProperty(globalThis, "window", { value: browser, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, "window"); });
  return { browser, sent };
}

test("only an explicit opt-in requests permission, and disabling persists", async (t) => {
  const { browser, sent } = mockBrowser(t, "default");
  await showBrowserReminder(marker, () => true);
  assert.equal(sent.length, 0);
  assert.equal(browser.Notification.requestPermission.mock.callCount(), 0);
  assert.equal(await setBrowserReminders(true), "enabled");
  assert.equal(browser.Notification.requestPermission.mock.callCount(), 1);
  await showBrowserReminder(marker, () => true);
  assert.equal(sent[0].tag, "timeFri-focus-2");
  assert.match(sent[0].body ?? "", /50 分钟/);

  await setBrowserReminders(false);
  assert.equal(browserReminderState(), "disabled");
  await showBrowserReminder(marker, () => true);
  assert.equal(sent.length, 1);
  await setBrowserReminders(true);
  assert.equal(browser.Notification.requestPermission.mock.callCount(), 1);
});

test("blocked and unsupported environments do not try to send or prompt", async (t) => {
  const { browser, sent } = mockBrowser(t, "denied");
  assert.equal(await setBrowserReminders(true), "denied");
  await showBrowserReminder(marker, () => true);
  browser.isSecureContext = false;
  assert.equal(await setBrowserReminders(true), "unsupported");
  await showBrowserReminder(marker, () => true);
  assert.equal(sent.length, 0);
  assert.equal(browser.Notification.requestPermission.mock.callCount(), 0);
});

test("mobile delivery checks the session again after worker activation", async (t) => {
  const { browser } = mockBrowser(t, "granted");
  const showNotification = t.mock.fn();
  const register = t.mock.fn(async () => {});
  Object.assign(browser.navigator, {
    serviceWorker: { register, ready: Promise.resolve({ showNotification }) },
  });
  browser.Notification = new Proxy(browser.Notification, {
    construct() {
      throw new TypeError("Use service worker notifications");
    },
  });

  let active = true;
  const pending = showBrowserReminder(marker, () => active);
  active = false;
  await pending;
  assert.equal(showNotification.mock.callCount(), 0);
  await showBrowserReminder(marker, () => true);
  assert.equal(showNotification.mock.callCount(), 1);
});

test("disabling still works when storage is readable but writes are blocked", async (t) => {
  const { browser, sent } = mockBrowser(t, "granted");
  const save = browser.localStorage.setItem;
  browser.localStorage.setItem = () => { throw new Error("Storage full"); };
  await setBrowserReminders(false);
  assert.equal(browserReminderState(), "disabled");
  await showBrowserReminder(marker, () => true);
  assert.equal(sent.length, 0);
  browser.localStorage.setItem = save;
  await setBrowserReminders(true);
});
