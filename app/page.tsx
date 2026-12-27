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
  interval: number;
};

const themeOptions: Array<{
  value: ThemePreference;
  label: string;
  icon: string;
}> = [
  { value: "light", label: "浅色主题", icon: "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0" },
  { value: "dark", label: "深色主题", icon: "M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z" },
  { value: "system", label: "跟随系统主题", icon: "M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM12 17v3m-4 0h8" },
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

function ReminderSwitch({
  label, checked, disabled, detail, onToggle,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  detail: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      className="reminder-switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={onToggle}
      title={detail}
    >
      <span className="switch-copy">
        <span>{label}</span>
        <small>{detail}</small>
      </span>
      <span className="switch-track" aria-hidden="true" />
    </button>
  );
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
  // undefined = initial sync, null = server has no WeChat configuration.
  const [weChatEnabled, setWeChatEnabled] = useState<boolean | null>();
  const [savingWeChat, setSavingWeChat] = useState(false);
  const weChatRevision = useRef(0);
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

    async function synchronizeSession() {
      if (mutationInFlightRef.current) return;

      const revision = weChatRevision.current;
      try {
        const response = await fetch("/api/session", { cache: "no-store" });
        if (!response.ok) return;

        const body = (await response.json()) as {
          session?: unknown;
          wechatReminderEnabled?: unknown;
        };
        const incoming =
          body.session === null ? null : parseStoredSession(body.session);
        if (body.session !== null && !incoming) return;
        if (!isActive || mutationInFlightRef.current) return;

        // The shared switch can change without a session version change.
        const enabled = body.wechatReminderEnabled;
        if (revision === weChatRevision.current &&
            (typeof enabled === "boolean" || enabled === null)) {
          setWeChatEnabled(enabled);
        }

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
          interval: firedInterval,
        });
        void showBrowserReminder(nextMarker, stillCurrent).catch(() => {
          setBrowserReminder(browserReminderState());
          displayToast("浏览器通知发送失败，已显示页面提醒");
        });
        if (weChatEnabled) {
          void sendWeChatReminder(activeSessionId, firedInterval).then(
            (delivered) => {
              if (!delivered) displayToast("微信提醒发送失败，已显示页面提醒");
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
    activeSessionReminderMinutes,
    activeSessionStartAt,
    reminderRevision,
    weChatEnabled,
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
    setShowToast(false);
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

  async function toggleWeChatReminder() {
    if (typeof weChatEnabled !== "boolean" || savingWeChat) return;
    weChatRevision.current += 1;
    setSavingWeChat(true);
    try {
      const response = await fetch("/api/reminder", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !weChatEnabled }),
      });
      const body = (await response.json()) as { wechatReminderEnabled?: unknown };
      if (!response.ok || typeof body.wechatReminderEnabled !== "boolean") {
        throw new Error("Could not update WeChat reminders");
      }
      setWeChatEnabled(body.wechatReminderEnabled);
    } catch {
      displayToast("微信提醒设置未能保存，请稍后重试");
    } finally {
      weChatRevision.current += 1;
      setSavingWeChat(false);
    }
  }

  const isRunning = Boolean(session) && !isPaused;
  const showEndDialog = Boolean(session) &&
    (phase === "end" || phase === "ending" || phase === "saving");
  const dialogOpen = phase === "settings" || showEndDialog || Boolean(visibleReminderNotice);
  const browserBlocked = browserReminder === "denied" || browserReminder === "unsupported";
  const browserDetail = browserReminder === "denied"
    ? "已被阻止，请在浏览器的网站设置中允许通知"
    : browserReminder === "unsupported"
      ? "当前环境不支持通知，请使用支持通知的浏览器并通过 HTTPS 访问"
      : requestingPermission ? "等待浏览器授权…" : "仅此浏览器，需保持页面打开";
  const weChatDetail = weChatEnabled === null
    ? "服务器未配置微信提醒"
    : weChatEnabled === undefined ? "正在同步…" : "所有设备同步";
  const reminderSwitches = (
    <>
      <ReminderSwitch
        label="浏览器提醒"
        checked={browserReminder === "enabled"}
        disabled={!browserReminder || browserBlocked || requestingPermission}
        detail={browserDetail}
        onToggle={toggleBrowserReminder}
      />
      <ReminderSwitch
        label="微信提醒"
        checked={weChatEnabled === true}
        disabled={typeof weChatEnabled !== "boolean" || savingWeChat}
        detail={savingWeChat ? "正在保存…" : weChatDetail}
        onToggle={toggleWeChatReminder}
      />
    </>
  );

  return (
    <main className="app-shell">
      <div className="ambient ambient-one" aria-hidden="true" />
      <div className="ambient ambient-two" aria-hidden="true" />

      <header className="topbar" inert={dialogOpen}>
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
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
                  strokeLinejoin="round" aria-hidden="true">
                  <path d={option.icon} />
                </svg>
              </button>
            ))}
          </div>
          <div className={`status-dot ${isRunning ? "is-running" : ""}`} role="status">
            <span aria-hidden="true" />
            {isPaused ? "已暂停" : isRunning ? "记录中" : "空闲"}
          </div>
        </div>
      </header>

      <section className="clock-stage" aria-label="时间记录器" inert={dialogOpen}>
        {session ? (
          <div className="running-session-hero">
            <h1 className="running-session-name" title={session.eventName}>
              {session.eventName}
            </h1>
            <p className="running-elapsed" aria-label={`已经持续 ${elapsed}`}>
              {elapsed}
            </p>
            <p className="reminder-status">
              {isPaused ? "提醒已暂停" : `每 ${session.reminderMinutes} 分钟提醒`}
            </p>
            <div className="reminder-channels" role="group" aria-label="提醒方式">
              {reminderSwitches}
            </div>
            {browserBlocked && <p className="reminder-hint">{browserDetail}</p>}
            {weChatEnabled === null && <p className="reminder-hint">{weChatDetail}</p>}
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
              <p className="clock session-clock" aria-label={`当前时间 ${clockText}`}>
                {clockText}
              </p>
              {session.entries.length > 0 && (
                <p className="entry-count">已记录 {session.entries.length} 条</p>
              )}
            </>
          ) : (
            <>
              {eventName && <p className="idle-copy">{eventName}</p>}
              <button
                type="button"
                aria-label="计时设置"
                className="timer-settings"
                disabled={isMutating}
                onClick={() => {
                  setShowToast(false);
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
                {now && <span className="idle-interval">每 {reminderMinutes} 分钟提醒</span>}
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
            <span className="button-icon play-icon" aria-hidden="true" />
            启动
          </button>
          <button
            className={`button ${session ? "button-primary" : "button-secondary"}`}
            type="button"
            onClick={togglePause}
            disabled={!session || isMutating}
          >
            {isPaused ? (
              <span className="button-icon play-icon" aria-hidden="true" />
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
            <h2 id="settings-dialog-title">计时设置</h2>

            <form onSubmit={saveSettings} noValidate>
              <label htmlFor="event-name">下次任务（选填）</label>
              <input
                id="event-name"
                name="eventName"
                defaultValue={eventName}
                placeholder="专注计时"
                maxLength={100}
                autoFocus
              />
              <div className="reminder-field">
                <label htmlFor="reminder-minutes">提醒间隔</label>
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
                    aria-describedby={reminderError ? "reminder-error" : undefined}
                  />
                  <span className="reminder-unit">分钟</span>
                </div>
                {reminderError && (
                  <p className="field-error" id="reminder-error" role="alert">
                    {reminderError}
                  </p>
                )}
              </div>
              <fieldset className="notification-settings">
                <legend>提醒方式</legend>
                {reminderSwitches}
                <p className="reminder-hint">开关即时生效。页面弹窗始终保留。</p>
              </fieldset>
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

      {showEndDialog && session && (
        <div className="dialog-backdrop" role="presentation" inert={Boolean(visibleReminderNotice)}>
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
            <h2 id="end-dialog-title">计时记录</h2>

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
              <label htmlFor="summary">本次进展</label>
              <textarea
                id="summary"
                value={summary}
                onChange={(event) => {
                  setSummary(event.target.value);
                  setSummaryError("");
                }}
                onKeyDown={handleSummaryShortcut}
                placeholder="写下进展或下一步…"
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
              {(summary.trim() || session.entries.length > 0) && (
                <p className="reminder-hint">直接点“结束”会清除本次记录，不写入 Flomo。</p>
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
                    "写入 Flomo 并结束"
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
            <h2 id="reminder-dialog-title">休息一下眼睛</h2>
            <p className="dialog-copy" id="reminder-dialog-copy">
              看看远处，计时会继续。
            </p>
            <button
              className="button button-primary reminder-confirm"
              type="button"
              autoFocus
              onClick={() => setReminderNotice(null)}
            >
              知道了
            </button>
          </section>
        </div>
      )}

      <div className={`toast ${showToast ? "is-visible" : ""}`} role="status">
        {toastMessage}
      </div>
    </main>
  );
}
