import type { ReminderMarker } from "./reminder.ts";

const PREFERENCE_KEY = "timeFri.browserReminders.v1";
let disabledInMemory = false;

export type BrowserReminderState =
  | "unsupported"
  | "denied"
  | "default"
  | "enabled"
  | "disabled";

export function browserReminderState(): BrowserReminderState {
  if (
    typeof window === "undefined" ||
    !window.isSecureContext ||
    !window.Notification?.requestPermission
  ) {
    return "unsupported";
  }
  const permission = window.Notification.permission;
  if (permission !== "granted") return permission;

  try {
    return window.localStorage.getItem(PREFERENCE_KEY) === "off"
      ? "disabled"
      : "enabled";
  } catch {
    return disabledInMemory ? "disabled" : "enabled";
  }
}

// Call only from a user gesture. A timer must never open a permission prompt.
export async function setBrowserReminders(
  enabled: boolean,
): Promise<BrowserReminderState> {
  const state = browserReminderState();
  if (state === "unsupported" || state === "denied") return state;
  if (enabled && state === "default") {
    const permission = await window.Notification.requestPermission();
    if (permission !== "granted") return permission;
  }

  disabledInMemory = !enabled;
  try {
    window.localStorage.setItem(PREFERENCE_KEY, enabled ? "on" : "off");
  } catch {
    // Keep the preference in this tab.
  }
  return enabled ? "enabled" : "disabled";
}

export async function showBrowserReminder(
  marker: ReminderMarker,
  stillCurrent: () => boolean,
): Promise<void> {
  if (browserReminderState() !== "enabled" || !stillCurrent()) return;

  const title = "timeFri · 该远眺啦";
  const options: NotificationOptions = {
    body: `已专注 ${marker.minutes * marker.interval} 分钟，看看远处，放松一下眼睛。`,
    tag: `timeFri-${marker.sessionId}-${marker.interval}`,
    icon: "/favicon.png",
  };

  try {
    const notice = new window.Notification(title, options);
    notice.onclick = () => {
      window.focus();
      notice.close();
    };
  } catch (error) {
    // Some mobile browsers only support service worker notifications.
    const workers = window.navigator.serviceWorker;
    if (!workers) throw error;
    await workers.register("/reminder-sw.js");
    const registration = await workers.ready;
    if (stillCurrent() && browserReminderState() === "enabled") {
      await registration.showNotification(title, options);
    }
  }
}
