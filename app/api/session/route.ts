import {
  getSessionStore,
  SessionChangedError,
  SessionExistsError,
  type SessionStore,
} from "../../../lib/session-store.ts";
import {
  DEFAULT_REMINDER_MINUTES,
  parseReminderMinutes,
} from "../../../lib/reminder.ts";

type CreateSessionBody = {
  id?: unknown;
  eventName?: unknown;
  startAt?: unknown;
  reminderMinutes?: unknown;
};

type UpdateSessionBody = {
  sessionId?: unknown;
  content?: unknown;
  action?: unknown;
  version?: unknown;
};

type EndSessionBody = {
  sessionId?: unknown;
};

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

export function createSessionHandlers(
  store: SessionStore,
  now: () => number = Date.now,
  wechatConfigured = Boolean(process.env.XTUIS_TOKEN?.trim()),
) {
  return {
    async GET(): Promise<Response> {
      return jsonResponse({
        ok: true,
        session: store.get(),
        wechatReminderEnabled: wechatConfigured ? store.isWeChatReminderEnabled() : null,
      }, 200);
    },

    async POST(request: Request): Promise<Response> {
      const body = await readJson<CreateSessionBody>(request);
      if (!body) {
        return jsonResponse({ ok: false, code: "INVALID_JSON" }, 400);
      }

      const id = typeof body.id === "string" ? body.id.trim() : "";
      const eventName =
        typeof body.eventName === "string" ? body.eventName.trim() : "";
      const startAt = body.startAt;
      const reminderMinutes = parseReminderMinutes(
        body.reminderMinutes ?? DEFAULT_REMINDER_MINUTES,
      );

      if (
        !id ||
        id.length > 100 ||
        !eventName ||
        eventName.length > 100 ||
        typeof startAt !== "number" ||
        !Number.isFinite(startAt) ||
        startAt < 0 ||
        !reminderMinutes
      ) {
        return jsonResponse({ ok: false, code: "INVALID_INPUT" }, 400);
      }

      try {
        const session = store.create({
          id,
          eventName,
          startAt,
          reminderMinutes,
        });
        return jsonResponse({ ok: true, session }, 201);
      } catch (error) {
        if (error instanceof SessionExistsError) {
          return jsonResponse(
            { ok: false, code: "SESSION_EXISTS", session: store.get() },
            409,
          );
        }
        throw error;
      }
    },

    async PATCH(request: Request): Promise<Response> {
      const body = await readJson<UpdateSessionBody>(request);
      if (!body) {
        return jsonResponse({ ok: false, code: "INVALID_JSON" }, 400);
      }

      const sessionId =
        typeof body.sessionId === "string" ? body.sessionId.trim() : "";
      const content =
        typeof body.content === "string" ? body.content.trim() : "";

      const { action, version } = body;
      if (!sessionId) {
        return jsonResponse({ ok: false, code: "INVALID_INPUT" }, 400);
      }

      try {
        if (action !== undefined) {
          if (
            (action !== "pause" && action !== "resume") ||
            body.content !== undefined ||
            typeof version !== "number" ||
            !Number.isInteger(version) ||
            version < 1
          ) {
            return jsonResponse({ ok: false, code: "INVALID_INPUT" }, 400);
          }

          const session = store.setPaused(sessionId, action === "pause", version, now());
          return jsonResponse({ ok: true, session }, 200);
        }

        if (!content || content.length > 2000) {
          return jsonResponse({ ok: false, code: "INVALID_INPUT" }, 400);
        }
        const session = store.append(sessionId, content, now());
        return jsonResponse({ ok: true, session }, 200);
      } catch (error) {
        if (error instanceof SessionChangedError) {
          return jsonResponse(
            { ok: false, code: "SESSION_CHANGED", session: store.get() },
            409,
          );
        }
        throw error;
      }
    },

    async DELETE(request: Request): Promise<Response> {
      const body = await readJson<EndSessionBody>(request);
      if (!body) {
        return jsonResponse({ ok: false, code: "INVALID_JSON" }, 400);
      }

      const sessionId =
        typeof body.sessionId === "string" ? body.sessionId.trim() : "";
      if (!sessionId) {
        return jsonResponse({ ok: false, code: "INVALID_INPUT" }, 400);
      }

      try {
        store.delete(sessionId);
        return jsonResponse({ ok: true }, 200);
      } catch (error) {
        if (error instanceof SessionChangedError) {
          return jsonResponse(
            { ok: false, code: "SESSION_CHANGED", session: store.get() },
            409,
          );
        }
        throw error;
      }
    },
  };
}

const handlers = createSessionHandlers(getSessionStore());

export const GET = handlers.GET;
export const POST = handlers.POST;
export const PATCH = handlers.PATCH;
export const DELETE = handlers.DELETE;
