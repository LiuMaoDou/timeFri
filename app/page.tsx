"use client";

import {
  FormEvent,
  KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  parseThemePreference,
  resolveTheme,
  type ThemePreference,
} from "../lib/theme";
import {
  getElapsedMs,
  getTimerStartAt,
  parseStoredSession,
  shouldReplaceSession,
  type StoredSession,
} from "../lib/session";
import {
  browserReminderState,
  setBrowserReminders,
  showBrowserReminder,
  type BrowserReminderState,
} from "../lib/browser-reminder";
import {
  DEFAULT_REMINDER_MINUTES,
  getNextReminderDelay,
  getReminderInterval,
  isReminderMarked,
  MAX_REMINDER_MINUTES,
  MIN_REMINDER_MINUTES,
  parseReminderMarker,
  parseReminderMinutes,
  type ReminderMarker,
} from "../lib/reminder";

type Phase =
  | "idle"
  | "settings"
  | "running"
  | "end"
  | "ending"
  | "saving";

const STORAGE_KEY = "timeFri.activeSession.v1";
const THEME_STORAGE_KEY = "timeFri.theme.v1";
const REMINDER_STORAGE_KEY = "timeFri.reminderMinutes.v1";
const REMINDER_MARKER_KEY = "timeFri.reminderFired.v1";

type ReminderNotice = {
  sessionId: string;
  eventName: string;
  minutes: number;
  interval: number;
};

const themeOptions: Array<{
  value: ThemePreference;
  label: string;
  icon: string;
}> = [
  { value: "light", label: "浅色主题", icon: "☀" },
  { value: "dark", label: "深色主题", icon: "☾" },
  { value: "system", label: "跟随系统主题", icon: "▣" },
];

function formatElapsed(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return [hours, minutes, seconds]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

function applyThemePreference(
  preference: ThemePreference,
  persist = false,
) {
  const root = document.documentElement;
  const systemPrefersDark = window.matchMedia(
    "(prefers-color-scheme: dark)",
  ).matches;

  root.dataset.themePreference = preference;
  root.dataset.theme = resolveTheme(preference, systemPrefersDark);

  if (persist) {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, preference);
    } catch {
      // The selected theme still applies when storage is unavailable.
    }
  }
}

async function sendWeChatReminder(
  sessionId: string,
  interval: number,
): Promise<boolean> {
  try {
    const response = await fetch("/api/reminder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, interval }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export default function HomePage() {
  const [now, setNow] = useState<Date | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [session, setSession] = useState<StoredSession | null>(null);
  const [eventName, setEventName] = useState("");
  const [summary, setSummary] = useState("");
  const [summaryError, setSummaryError] = useState("");
  const [reminderMinutes, setReminderMinutes] = useState(() => {
    if (typeof window === "undefined") {
      return DEFAULT_REMINDER_MINUTES;
    }

    try {
      const storedMinutes = parseReminderMinutes(
        window.localStorage.getItem(REMINDER_STORAGE_KEY),
      );
      return storedMinutes ?? DEFAULT_REMINDER_MINUTES;
    } catch {
      return DEFAULT_REMINDER_MINUTES;
    }
  });
  const [reminderError, setReminderError] = useState("");
  const [reminderNotice, setReminderNotice] =
    useState<ReminderNotice | null>(null);
  const [browserReminder, setBrowserReminder] =
    useState<BrowserReminderState | null>(null);
  const [requestingPermission, setRequestingPermission] = useState(false);
  const [reminderRevision, setReminderRevision] = useState(0);
  const [weChatNotificationConfigured, setWeChatNotificationConfigured] =
    useState<boolean | null>(null);
  const [showToast, setShowToast] = useState(false);
  const [toastMessage, setToastMessage] = useState("");
  const [isMutating, setIsMutating] = useState(false);
  const [themePreference, setThemePreference] =
    useState<ThemePreference>("system");
  const sessionRef = useRef<StoredSession | null>(null);
  const mutationInFlightRef = useRef(false);
  const reminderMarkerRef = useRef<ReminderMarker | null>(null);

  useEffect(() => {
    function refreshPermission() {
      setBrowserReminder(browserReminderState());
    }
    const frame = window.requestAnimationFrame(refreshPermission);
    window.addEventListener("focus", refreshPermission);
    window.addEventListener("storage", refreshPermission);
    document.addEventListener("visibilitychange", refreshPermission);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("focus", refreshPermission);
      window.removeEventListener("storage", refreshPermission);
      document.removeEventListener("visibilitychange", refreshPermission);
    };
  }, []);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      setNow(new Date());
    });
    const timer = window.setInterval(() => setNow(new Date()), 1000);

    return () => {
      window.cancelAnimationFrame(frame);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let isActive = true;

    async function checkWeChatNotificationConfiguration() {
      try {
        const response = await fetch("/api/reminder", { cache: "no-store" });
        const body = (await response.json()) as {
          wechatNotificationConfigured?: unknown;
        };
        if (isActive) {
          setWeChatNotificationConfigured(
            response.ok && body.wechatNotificationConfigured === true,
          );
        }
      } catch {
        if (isActive) setWeChatNotificationConfigured(false);
      }
    }

    void checkWeChatNotificationConfiguration();
    return () => {
      isActive = false;
    };
  }, []);

  useEffect(() => {
    let isActive = true;

    async function synchronizeSession() {
      if (mutationInFlightRef.current) return;

      try {
        const response = await fetch("/api/session", { cache: "no-store" });
        if (!response.ok) return;

        const body = (await response.json()) as { session?: unknown };
        const incoming =
          body.session === null ? null : parseStoredSession(body.session);
        if (body.session !== null && !incoming) return;
        if (!isActive || mutationInFlightRef.current) return;

        try {
          window.localStorage.removeItem(STORAGE_KEY);
        } catch {
          // Server state remains authoritative when browser storage is unavailable.
        }

        const current = sessionRef.current;
        if (!shouldReplaceSession(current, incoming)) return;

        sessionRef.current = incoming;
        setSession(incoming);
        if (incoming?.pausedAt != null) setReminderNotice(null);
        setPhase((currentPhase) => {
          if (incoming) {
            return currentPhase === "end" && current?.id === incoming.id
              ? "end"
              : "running";
          }
          return currentPhase === "settings" ? "settings" : "idle";
        });
      } catch {
        // Keep the most recent server state and retry on the next poll.
      }
    }

    void synchronizeSession();
    const timer = window.setInterval(synchronizeSession, 3000);

    return () => {
      isActive = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const initialPreference = parseThemePreference(
      root.dataset.themePreference,
    );
    const frame = window.requestAnimationFrame(() => {
      setThemePreference(initialPreference);
      applyThemePreference(initialPreference);
    });

    function handleSystemThemeChange() {
      if (root.dataset.themePreference === "system") {
        applyThemePreference("system");
      }
    }

    mediaQuery.addEventListener("change", handleSystemThemeChange);
    return () => {
      window.cancelAnimationFrame(frame);
      mediaQuery.removeEventListener("change", handleSystemThemeChange);
    };
  }, []);

  const activeSessionId = session?.id ?? null;
  const isPaused = session?.pausedAt != null;
  const activeSessionStartAt =
    session && !isPaused ? getTimerStartAt(session) : null;
  const activeSessionName = session?.eventName ?? "";
  const activeSessionReminderMinutes = session?.reminderMinutes ?? null;
  const visibleReminderNotice =
    !isPaused && reminderNotice?.sessionId === activeSessionId
      ? reminderNotice
      : null;

  useEffect(() => {
    if (!activeSessionId || activeSessionStartAt === null) {
      return;
    }

    const minutes =
      activeSessionReminderMinutes ?? DEFAULT_REMINDER_MINUTES;
    let marker = reminderMarkerRef.current;

    try {
      marker =
        parseReminderMarker(
          window.localStorage.getItem(REMINDER_MARKER_KEY),
        ) ?? marker;
    } catch {
      // The reminder still works in the current tab when storage is unavailable.
    }
    reminderMarkerRef.current = marker;

    const now = Date.now();
    const currentInterval = getReminderInterval(
      activeSessionStartAt,
      minutes,
      now,
    );
    const completedInterval =
      marker?.sessionId === activeSessionId && marker.minutes === minutes
        ? marker.interval
        : 0;

    const reminderIsOverdue =
      currentInterval > 0 &&
      !isReminderMarked(marker, activeSessionId, minutes, currentInterval);
    const delay = reminderIsOverdue
      ? 0
      : getNextReminderDelay(
          activeSessionStartAt,
          minutes,
          completedInterval,
          now,
        );
    let cancelled = false;
    function stillCurrent() {
      const current = sessionRef.current;
      return (
        current !== null &&
        current.id === activeSessionId &&
        current.pausedAt === null &&
        getTimerStartAt(current) === activeSessionStartAt
      );
    }

    const fireReminder = () => {
      if (cancelled || !stillCurrent()) return;
      const firedAt = Date.now();
      const firedInterval = getReminderInterval(
        activeSessionStartAt,
        minutes,
        firedAt,
      );
      let latestMarker = reminderMarkerRef.current;

      try {
        latestMarker =
          parseReminderMarker(
            window.localStorage.getItem(REMINDER_MARKER_KEY),
          ) ?? latestMarker;
      } catch {
        // The current tab can still show the reminder without shared storage.
      }

      if (
        firedInterval > 0 &&
        !isReminderMarked(
          latestMarker,
          activeSessionId,
          minutes,
          firedInterval,
        )
      ) {
        const nextMarker = {
          sessionId: activeSessionId,
          minutes,
          interval: firedInterval,
        };
        reminderMarkerRef.current = nextMarker;

        try {
          window.localStorage.setItem(
            REMINDER_MARKER_KEY,
            JSON.stringify(nextMarker),
          );
        } catch {
          // Continue with the in-page reminder when storage is unavailable.
        }

        setReminderNotice({
          sessionId: activeSessionId,
          eventName: activeSessionName,
          minutes,
          interval: firedInterval,
        });
        void showBrowserReminder(nextMarker, stillCurrent).catch(() => {
          setBrowserReminder(browserReminderState());
          displayToast("浏览器通知发送失败，已显示页面提醒");
        });
        if (weChatNotificationConfigured !== false) {
          void sendWeChatReminder(activeSessionId, firedInterval).then(
            (delivered) => {
              if (!delivered && weChatNotificationConfigured) {
                displayToast("微信提醒发送失败，已显示页面提醒");
              }
            },
          );
        }
      }

      setReminderRevision((revision) => revision + 1);
    };

    const timer = window.setTimeout(() => {
      // Serialize the shared marker check and write across tabs.
      if (navigator.locks) {
        void navigator.locks
          .request("timeFri.reminder", fireReminder)
          .catch(fireReminder);
      } else {
        fireReminder();
      }
    }, delay);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    activeSessionId,
    activeSessionName,
    activeSessionReminderMinutes,
    activeSessionStartAt,
    reminderRevision,
    weChatNotificationConfigured,
  ]);

  useEffect(() => {
    function handleEscape(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape") return;
      if (visibleReminderNotice) {
        setReminderNotice(null);
        return;
      }
      if (phase === "settings") {
        setPhase(session ? "running" : "idle");
      }
      if (phase === "end") {
        setSummaryError("");
        setPhase("running");
      }
    }

    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [phase, session, visibleReminderNotice]);

  const elapsed = useMemo(() => {
    if (!session || !now) return "00:00:00";
    return formatElapsed(getElapsedMs(session, now.getTime()));
  }, [now, session]);

  const clockText = now
    ? new Intl.DateTimeFormat("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).format(now)
    : "--:--:--";

  const dateText = now
    ? new Intl.DateTimeFormat("zh-CN", {
        year: "numeric",
        month: "long",
        day: "numeric",
        weekday: "long",
      }).format(now)
    : "正在读取本地时间";

  function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const minutes = parseReminderMinutes(fields.get("reminderMinutes"));

    if (!minutes) {
      setReminderError(
        `请输入 ${MIN_REMINDER_MINUTES}–${MAX_REMINDER_MINUTES} 之间的整数`,
      );
      return;
    }

    setEventName(String(fields.get("eventName") ?? "").trim());
    setReminderMinutes(minutes);
    try {
      window.localStorage.setItem(REMINDER_STORAGE_KEY, String(minutes));
    } catch {
      // The current reminder still works when storage is unavailable.
    }
    setPhase("idle");
  }

  async function startSession() {
    if (sessionRef.current || mutationInFlightRef.current) return;
    mutationInFlightRef.current = true;
    setIsMutating(true);
    try {
      const nextSession = {
        id: crypto.randomUUID(),
        eventName: eventName || "专注计时",
        startAt: Date.now(),
        reminderMinutes,
      };
      const response = await fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(nextSession),
      });
      const body = (await response.json()) as { session?: unknown };
      const storedSession = parseStoredSession(body.session);

      if (!response.ok || !storedSession) {
        if (storedSession) {
          sessionRef.current = storedSession;
          setSession(storedSession);
          setPhase("running");
          displayToast("已同步正在记录的事件");
          return;
        }
        displayToast("启动失败，请检查服务器后重试");
        return;
      }

      sessionRef.current = storedSession;
      setSession(storedSession);
      setEventName("");
      setNow(new Date());
      setPhase("running");
    } catch {
      displayToast("启动失败，请检查网络后重试");
    } finally {
      mutationInFlightRef.current = false;
      setIsMutating(false);
    }
  }

  async function togglePause() {
    if (!session || mutationInFlightRef.current) return;

    mutationInFlightRef.current = true;
    setIsMutating(true);
    try {
      const response = await fetch("/api/session", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: session.id,
          version: session.version,
          action: isPaused ? "resume" : "pause",
        }),
      });
      const body = (await response.json()) as { session?: unknown };
      const updated = parseStoredSession(body.session);
      if (response.status === 409 && body.session === null) {
        clearFinishedSession("当前事件已在其他浏览器结束");
        return;
      }
      if (!updated || (!response.ok && response.status !== 409)) {
        displayToast("计时状态更新失败，请稍后重试");
        return;
      }
      sessionRef.current = updated;
      setSession(updated);
      setNow(new Date());
      setReminderNotice(null);
      if (response.status === 409) displayToast("已同步最新计时状态");
    } catch {
      displayToast("计时状态更新失败，请检查网络后重试");
    } finally {
      mutationInFlightRef.current = false;
      setIsMutating(false);
    }
  }

  function openEndDialog() {
    setSummary("");
    setSummaryError("");
    setPhase("end");
  }

  function displayToast(message: string) {
    setToastMessage(message);
    setShowToast(true);
    window.setTimeout(() => setShowToast(false), 1800);
  }

  function clearFinishedSession(message: string) {
    sessionRef.current = null;
    setSession(null);
    setEventName("");
    setSummary("");
    setSummaryError("");
    setReminderNotice(null);
    setPhase("idle");
    displayToast(message);
  }

  async function saveProgressEntry() {
    const normalized = summary.trim();
    const activeSession = session;

    if (!normalized) {
      setSummaryError("请输入本次记录内容");
      return;
    }

    if (!activeSession) {
      setSummaryError("没有正在记录的事件");
      setPhase("idle");
      return;
    }

    mutationInFlightRef.current = true;
    setIsMutating(true);
    try {
      const response = await fetch("/api/session", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: activeSession.id,
          content: normalized,
        }),
      });
      const body = (await response.json()) as { session?: unknown };
      const storedSession =
        body.session === null ? null : parseStoredSession(body.session);

      if (!response.ok || !storedSession) {
        if (body.session === null) {
          sessionRef.current = null;
          setSession(null);
          setPhase("idle");
          setSummaryError("当前事件已在其他浏览器结束");
          return;
        }
        if (storedSession) {
          sessionRef.current = storedSession;
          setSession(storedSession);
        }
        setSummaryError("保存失败，请稍后重试");
        return;
      }

      sessionRef.current = storedSession;
      setSession(storedSession);
      setSummary("");
      setSummaryError("");
      setPhase("running");
      displayToast("已保存本次记录");
    } catch {
      setSummaryError("保存失败，请检查网络后重试");
    } finally {
      mutationInFlightRef.current = false;
      setIsMutating(false);
    }
  }

  async function endWithoutFlomo() {
    const activeSession = session;

    if (!activeSession) {
      setSummaryError("没有正在记录的事件");
      setPhase("idle");
      return;
    }

    setPhase("ending");
    mutationInFlightRef.current = true;
    setIsMutating(true);

    try {
      const response = await fetch("/api/session", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: activeSession.id }),
      });

      if (!response.ok) {
        const body = (await response.json()) as { session?: unknown };
        const storedSession =
          body.session === null ? null : parseStoredSession(body.session);

        if (storedSession) {
          sessionRef.current = storedSession;
          setSession(storedSession);
          setSummaryError("结束失败，请稍后重试");
          setPhase("end");
          return;
        }

        if (body.session === null) {
          clearFinishedSession("计时已结束");
          return;
        }

        setSummaryError("结束失败，请稍后重试");
        setPhase("end");
        return;
      }

      clearFinishedSession("计时已结束");
    } catch {
      setSummaryError("结束失败，请检查网络后重试");
      setPhase("end");
    } finally {
      mutationInFlightRef.current = false;
      setIsMutating(false);
    }
  }

  async function finishWithFlomo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const normalized = summary.trim();
    const activeSession = session;

    if (!activeSession) {
      setSummaryError("没有正在记录的事件");
      setPhase("idle");
      return;
    }

    if (!normalized && activeSession.entries.length === 0) {
      setSummaryError("请至少保存一条记录内容");
      return;
    }

    setPhase("saving");
    mutationInFlightRef.current = true;
    setIsMutating(true);

    try {
      const response = await fetch("/api/session/finish", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: activeSession.id,
          finalEntry: normalized || undefined,
        }),
      });

      if (!response.ok) {
        const body = (await response.json()) as { session?: unknown };
        const storedSession =
          body.session === null ? null : parseStoredSession(body.session);

        if (storedSession) {
          sessionRef.current = storedSession;
          setSession(storedSession);
          if (normalized && storedSession.entries.includes(normalized)) {
            setSummary("");
          }
        } else if (body.session === null) {
          sessionRef.current = null;
          setSession(null);
          setPhase("idle");
          setSummaryError("当前事件已在其他浏览器结束");
          return;
        }

        setSummaryError("写入 Flomo 失败，请检查 Webhook 配置或稍后重试");
        setPhase("end");
        return;
      }
    } catch {
      setSummaryError("写入 Flomo 失败，请检查 Webhook 配置或稍后重试");
      setPhase("end");
      return;
    } finally {
      mutationInFlightRef.current = false;
      setIsMutating(false);
    }

    clearFinishedSession("已写入 Flomo，计时已结束");
  }

  function handleSummaryShortcut(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      saveProgressEntry();
    }
  }

  function selectTheme(preference: ThemePreference) {
    applyThemePreference(preference, true);
    setThemePreference(preference);
  }

  async function toggleBrowserReminder() {
    setRequestingPermission(true);
    try {
      const next = await setBrowserReminders(browserReminder !== "enabled");
      setBrowserReminder(next);
      if (next === "default") displayToast("未授权浏览器通知，仍会显示页面提醒");
    } catch {
      setBrowserReminder(browserReminderState());
      displayToast("无法开启通知，请检查浏览器的网站权限");
    } finally {
      setRequestingPermission(false);
    }
  }

  const isRunning = Boolean(session) && !isPaused;
  const browserReminderControl = browserReminder === "unsupported" ? (
    <span className="browser-reminder-hint">
      当前环境不支持通知，请使用支持通知的浏览器并通过 HTTPS 访问
    </span>
  ) : browserReminder === "denied" ? (
    <span className="browser-reminder-hint">
      通知已被阻止，请在浏览器的网站设置中允许通知
    </span>
  ) : (
    <button
      type="button"
      className="browser-reminder-toggle"
      disabled={browserReminder === null || requestingPermission}
      aria-pressed={browserReminder === "enabled"}
      onClick={toggleBrowserReminder}
    >
      {requestingPermission
        ? "等待授权…"
        : browserReminder === "enabled"
          ? "浏览器提醒已开启 · 关闭"
          : "开启浏览器提醒"}
    </button>
  );

  return (
    <main className="app-shell">
      <div className="ambient ambient-one" aria-hidden="true" />
      <div className="ambient ambient-two" aria-hidden="true" />

      <header className="topbar">
        <a className="brand" href="#" aria-label="timeFri 首页">
          time<span>Fri</span>
        </a>
        <div className="topbar-actions">
          <div className="theme-switcher" aria-label="主题设置" role="group">
            {themeOptions.map((option) => (
              <button
                className="theme-option"
                type="button"
                key={option.value}
                title={option.label}
                aria-label={option.label}
                aria-pressed={themePreference === option.value}
                onClick={() => selectTheme(option.value)}
              >
                <span aria-hidden="true">{option.icon}</span>
              </button>
            ))}
          </div>
          <div className={`status-dot ${isRunning ? "is-running" : ""}`} role="status">
            <span aria-hidden="true" />
            {isPaused ? "已暂停" : isRunning ? "记录中" : "空闲"}
          </div>
        </div>
      </header>

      <section className="clock-stage" aria-label="时间记录器">
        {session ? (
          <div className="running-session-hero">
            <p className="session-label">当前任务</p>
            <h1 className="session-name running-session-name" title={session.eventName}>
              {session.eventName}
            </h1>
            <p className="elapsed running-elapsed" aria-label={`已经持续 ${elapsed}`}>
              {elapsed}
            </p>
            <p className="reminder-status">
              <span aria-hidden="true">◷</span>
              {isPaused ? "提醒已暂停" : `每 ${session.reminderMinutes} 分钟提醒一次`}
            </p>
            <div className="reminder-channels" aria-live="polite">
              {browserReminderControl}
              {isPaused ? (
                <span>继续后按剩余时间提醒</span>
              ) : weChatNotificationConfigured && (
                <span>微信提醒已开启</span>
              )}
            </div>
          </div>
        ) : (
          <>
            <p className="date-line">{dateText}</p>
            <h1 className="clock" aria-label={`当前时间 ${clockText}`}>
              {clockText}
            </h1>
          </>
        )}

        <div className={`session-area ${session ? "has-session" : ""}`}>
          {session ? (
            <>
              <p className="date-line session-date-line">{dateText}</p>
              <p className="session-label">当前时间</p>
              <p className="clock session-clock" aria-label={`当前时间 ${clockText}`}>
                {clockText}
              </p>
              {session.entries.length > 0 && (
                <p className="entry-count">已记录 {session.entries.length} 条</p>
              )}
            </>
          ) : (
            <>
              <p className="idle-copy">{eventName || "准备好开始一段专注时间"}</p>
              <button
                type="button"
                className="timer-settings"
                disabled={isMutating}
                onClick={() => {
                  setReminderError("");
                  setPhase("settings");
                }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M3 7h4m6 0h8M3 17h8m6 0h4" />
                  <circle cx="10" cy="7" r="3" />
                  <circle cx="14" cy="17" r="3" />
                </svg>
                计时设置
              </button>
            </>
          )}
        </div>

        <div className="controls" aria-label="计时控制">
          <button
            className={`button ${session ? "button-secondary" : "button-primary"}`}
            type="button"
            onClick={startSession}
            disabled={Boolean(session) || isMutating}
          >
            <span className="button-icon" aria-hidden="true">▶</span>
            启动
          </button>
          <button
            className={`button ${session ? "button-primary" : "button-secondary"}`}
            type="button"
            onClick={togglePause}
            disabled={!session || isMutating}
          >
            {isPaused ? (
              <span className="button-icon" aria-hidden="true">▶</span>
            ) : (
              <span className="button-icon pause-icon" aria-hidden="true" />
            )}
            {isPaused ? "继续" : "暂停"}
          </button>
          <button
            className="button button-secondary"
            type="button"
            onClick={openEndDialog}
            disabled={!session || isMutating}
          >
            <span className="button-icon stop-icon" aria-hidden="true" />
            结束
          </button>
        </div>
      </section>

      <footer className="footer-line">
        <span>时间会过去，记录会留下。</span>
        <span>timeFri · focus quietly</span>
      </footer>

      {phase === "settings" && (
        <div className="dialog-backdrop" role="presentation">
          <section
            className="dialog-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="settings-dialog-title"
          >
            <button
              className="dialog-close"
              type="button"
              aria-label="关闭"
              onClick={() => setPhase("idle")}
            >
              ×
            </button>
            <p className="dialog-kicker">下次计时</p>
            <h2 id="settings-dialog-title">计时设置</h2>
            <p className="dialog-copy">名称仅用于下一次计时，提醒间隔会自动保存。</p>

            <form onSubmit={saveSettings} noValidate>
              <label htmlFor="event-name">任务名称（选填）</label>
              <input
                id="event-name"
                name="eventName"
                defaultValue={eventName}
                placeholder="专注计时"
                maxLength={100}
                autoFocus
              />
              <div className="reminder-field">
                <label htmlFor="reminder-minutes">提醒时间</label>
                <div className="reminder-input-row">
                  <input
                    id="reminder-minutes"
                    type="number"
                    inputMode="numeric"
                    min={MIN_REMINDER_MINUTES}
                    max={MAX_REMINDER_MINUTES}
                    step={1}
                    name="reminderMinutes"
                    defaultValue={reminderMinutes}
                    onChange={() => setReminderError("")}
                    aria-invalid={Boolean(reminderError)}
                    aria-describedby={
                      reminderError ? "reminder-error" : "reminder-hint"
                    }
                  />
                  <span className="reminder-unit">分钟后</span>
                </div>
                <p className="reminder-hint" id="reminder-hint">
                  启动后按此间隔持续弹窗提醒，计时会继续
                </p>
                {reminderError && (
                  <p className="field-error" id="reminder-error" role="alert">
                    {reminderError}
                  </p>
                )}
              </div>
              <section className="notification-setting" aria-label="浏览器提醒">
                <div className="notification-setting-copy">
                  <p className="notification-setting-title">浏览器提醒</p>
                  <p>保持页面打开，切换标签页后也能收到提醒。</p>
                </div>
                {browserReminderControl}
              </section>
              <section
                className="notification-setting"
                aria-labelledby="notification-setting-title"
              >
                <div className="notification-setting-copy">
                  <p
                    className="notification-setting-title"
                    id="notification-setting-title"
                  >
                    微信提醒
                  </p>
                  <p>
                    {weChatNotificationConfigured === true &&
                      "已配置虾推啥，每个间隔会发送微信通知。"}
                    {weChatNotificationConfigured === null &&
                      "正在检查虾推啥配置。"}
                    {weChatNotificationConfigured === false &&
                      "微信未配置，不影响页面和浏览器提醒。"}
                  </p>
                </div>
                <span
                  className={`notification-permission-status ${
                    weChatNotificationConfigured ? "is-granted" : ""
                  }`}
                >
                  {weChatNotificationConfigured === true && "已开启"}
                  {weChatNotificationConfigured === null && "检查中"}
                  {weChatNotificationConfigured === false && "未配置"}
                </span>
              </section>
              <div className="dialog-actions">
                <button
                  className="button button-ghost"
                  type="button"
                  onClick={() => setPhase("idle")}
                >
                  取消
                </button>
                <button
                  className="button button-primary"
                  type="submit"
                  disabled={isMutating}
                >
                  保存设置
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {(phase === "end" || phase === "ending" || phase === "saving") &&
        session && (
        <div className="dialog-backdrop" role="presentation">
          <section
            className="dialog-card dialog-card-wide"
            role="dialog"
            aria-modal="true"
            aria-labelledby="end-dialog-title"
          >
            {phase === "end" && (
              <button
                className="dialog-close"
                type="button"
                aria-label="关闭"
                onClick={() => setPhase("running")}
              >
                ×
              </button>
            )}
            <p className="dialog-kicker">记录当前进展</p>
            <h2 id="end-dialog-title">留下这段时间的内容</h2>

            <div className="session-summary">
              <span>{session.eventName}</span>
              <strong>{elapsed}</strong>
            </div>

            {session.entries.length > 0 && (
              <section
                className="entry-history"
                aria-labelledby="entry-history-title"
              >
                <p className="entry-history-title" id="entry-history-title">
                  已保存记录 · {session.entries.length} 条
                </p>
                <div className="entry-history-list">
                  {session.entries.map((entry, index) => (
                    <p
                      className="entry-history-item"
                      key={`${index}-${entry}`}
                    >
                      {entry}
                    </p>
                  ))}
                </div>
              </section>
            )}

            <form onSubmit={finishWithFlomo} noValidate>
              <label htmlFor="summary">记录内容</label>
              <textarea
                id="summary"
                value={summary}
                onChange={(event) => {
                  setSummary(event.target.value);
                  setSummaryError("");
                }}
                onKeyDown={handleSummaryShortcut}
                placeholder="记录完成情况、结果或下一步……"
                maxLength={2000}
                rows={5}
                autoFocus
                disabled={phase !== "end"}
                aria-invalid={Boolean(summaryError)}
                aria-describedby={summaryError ? "summary-error" : "summary-hint"}
              />
              <div className="field-meta">
                <span id="summary-hint">⌘ / Ctrl + Enter 保存记录</span>
                <span>{summary.length}/2000</span>
              </div>
              {summaryError && (
                <p className="field-error" id="summary-error" role="alert">
                  {summaryError}
                </p>
              )}
              <div className="dialog-actions dialog-actions-three">
                <button
                  className="button button-ghost"
                  type="button"
                  onClick={saveProgressEntry}
                  disabled={phase !== "end" || isMutating}
                >
                  保存记录
                </button>
                <button
                  className="button button-secondary"
                  type="button"
                  onClick={endWithoutFlomo}
                  disabled={phase !== "end" || isMutating}
                >
                  {phase === "ending" ? "正在结束" : "结束"}
                </button>
                <button
                  className="button button-primary"
                  type="submit"
                  disabled={phase !== "end" || isMutating}
                >
                  {phase === "saving" ? (
                    <>
                      <span className="spinner" aria-hidden="true" />
                      正在写入
                    </>
                  ) : (
                    "Flomo并结束"
                  )}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {visibleReminderNotice && (
        <div className="dialog-backdrop reminder-backdrop" role="presentation">
          <section
            className="dialog-card reminder-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="reminder-dialog-title"
            aria-describedby="reminder-dialog-copy"
          >
            <button
              className="dialog-close"
              type="button"
              aria-label="关闭提醒"
              onClick={() => setReminderNotice(null)}
            >
              ×
            </button>
            <div className="reminder-icon" aria-hidden="true">◷</div>
            <p className="dialog-kicker">
              第 {visibleReminderNotice.interval} 次专注提醒
            </p>
            <h2 id="reminder-dialog-title">该远眺啦~</h2>
            <p className="dialog-copy" id="reminder-dialog-copy">
              “{visibleReminderNotice.eventName}”仍在计时中。看看远处，放松一下眼睛。
            </p>
            <button
              className="button button-primary reminder-confirm"
              type="button"
              autoFocus
              onClick={() => setReminderNotice(null)}
            >
              知道了，继续计时
            </button>
          </section>
        </div>
      )}

      <div className={`toast ${showToast ? "is-visible" : ""}`} role="status">
        <span aria-hidden="true">✓</span>
        {toastMessage}
      </div>
    </main>
  );
}
