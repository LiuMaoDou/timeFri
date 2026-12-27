import { getReminderInterval } from "../../../lib/reminder.ts";
import { getTimerStartAt } from "../../../lib/session.ts";
import {
  getSessionStore,
  type SessionStore,
} from "../../../lib/session-store.ts";

type ReminderRequestBody = {
  sessionId?: unknown;
  interval?: unknown;
};

type WeChatMessage = {
  text: string;
  desp: string;
};

type WeChatSender = (message: WeChatMessage) => Promise<void>;

function createXtuisSender(tokenValue: string | undefined): WeChatSender | null {
  const token = tokenValue?.trim();
  if (!token) return null;

  return async (message) => {
    const form = new URLSearchParams(message);
    const endpoint = `https://wx.xtuis.cn/${encodeURIComponent(token)}.send`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      },
      body: form,
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      throw new Error(`Xtuis returned HTTP ${response.status}`);
    }
  };
}

function jsonResponse(body: unknown, status: number): Response {
  return Response.json(body, { status });
}

async function readJson<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

export function createReminderHandlers(
  store: SessionStore,
  sendWeChat: WeChatSender | null,
  now: () => number = Date.now,
) {
  const lastDeliveredInterval = new Map<string, number>();
  const deliveriesInFlight = new Set<string>();

  return {
    async GET(): Promise<Response> {
      return jsonResponse(
        {
          ok: true,
          wechatNotificationConfigured: Boolean(sendWeChat),
          wechatReminderEnabled: sendWeChat ? store.isWeChatReminderEnabled() : null,
        },
        200,
      );
    },

    async PATCH(request: Request): Promise<Response> {
      if (!sendWeChat) {
        return jsonResponse({ ok: false, code: "NOT_CONFIGURED" }, 503);
      }
      const body = await readJson<{ enabled?: unknown }>(request);
      if (typeof body?.enabled !== "boolean") {
        return jsonResponse({ ok: false, code: "INVALID_INPUT" }, 400);
      }

      store.setWeChatReminderEnabled(body.enabled);
      return jsonResponse({ ok: true, wechatReminderEnabled: body.enabled }, 200);
    },

    async POST(request: Request): Promise<Response> {
      if (!sendWeChat) {
        return jsonResponse({ ok: false, code: "NOT_CONFIGURED" }, 503);
      }

      const body = await readJson<ReminderRequestBody>(request);
      const sessionId =
        typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
      const interval = body?.interval;
      const session = store.get();

      if (
        !sessionId ||
        !Number.isInteger(interval) ||
        (interval as number) < 1 ||
        !session ||
        session.id !== sessionId
      ) {
        return jsonResponse({ ok: false, code: "INVALID_REMINDER" }, 400);
      }

      const currentInterval = getReminderInterval(
        getTimerStartAt(session),
        session.reminderMinutes,
        now(),
      );
      if (session.pausedAt !== null || currentInterval !== interval) {
        return jsonResponse({ ok: false, code: "STALE_REMINDER" }, 409);
      }

      // A tab can still have the previous setting until its next session poll.
      if (!store.isWeChatReminderEnabled()) {
        return jsonResponse({ ok: true, delivered: false, disabled: true }, 200);
      }

      const deliveryKey = `${sessionId}:${interval}`;
      if (
        (lastDeliveredInterval.get(sessionId) ?? 0) >= (interval as number) ||
        deliveriesInFlight.has(deliveryKey)
      ) {
        return jsonResponse({ ok: true, delivered: false, deduplicated: true }, 200);
      }

      deliveriesInFlight.add(deliveryKey);
      try {
        await sendWeChat({
          text: `远眺提醒 ${interval}`,
          desp: `该远眺啦~\n\n当前任务：${session.eventName}\n已持续：${
            interval as number
          } × ${session.reminderMinutes} 分钟`,
        });
        lastDeliveredInterval.set(sessionId, interval as number);
        return jsonResponse({ ok: true, delivered: true }, 200);
      } catch {
        return jsonResponse({ ok: false, code: "DELIVERY_FAILED" }, 502);
      } finally {
        deliveriesInFlight.delete(deliveryKey);
      }
    },
  };
}

const handlers = createReminderHandlers(
  getSessionStore(),
  createXtuisSender(process.env.XTUIS_TOKEN),
);

export const GET = handlers.GET;
export const PATCH = handlers.PATCH;
export const POST = handlers.POST;
