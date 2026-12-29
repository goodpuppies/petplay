import { actorState, PostMan, System } from "../submodules/stageforge/mod.ts";
import type { ActorId } from "../submodules/stageforge/src/lib/types.ts";
import {
  formatJsonlEntryText,
  getLogConfig,
  getPetplayLogger,
  initLogging,
  queryJsonlLogs,
  resetLogLevels,
  setLogLevel,
} from "../classes/logging.ts";
import { agentReplPath, getAgentReplPort } from "../classes/utils.ts";

initLogging({ actor: "agentRepl" });
const log = getPetplayLogger("agentRepl");

type ActorRegistry = Record<string, ActorId>;

type MessageRequest = {
  target: string;
  type: string;
  payload?: unknown;
  reply?: boolean;
  timeoutMs?: number;
};

type ReloadRequest = {
  actor?: string;
  target?: string;
};

type RebootRequest = {
  actor?: string;
  startType?: string;
  startPayload?: unknown;
};

type CreateRequest = {
  actorname: string;
  base?: string | URL;
};

type EvalRequest = {
  target: string;
  code: string;
  timeoutMs?: number;
};

type ActorHealth = {
  ok?: boolean;
  actorId?: string;
  name?: string;
  details?: unknown;
  error?: unknown;
};

const state = actorState({
  name: "agentRepl",
  registry: {} as ActorRegistry,
  serverStarted: false,
  port: getAgentReplPort(),
});

let server: Deno.HttpServer<Deno.NetAddr> | null = null;

new PostMan(
  state,
  {
    __INIT__: (_payload: void) => {
      startServer();
    },
    __SHUTDOWN__: (_payload: unknown) => {
      requestStopServer();
    },
    __HEALTH__: (_payload: unknown) => {
      return getAgentReplHealth();
    },
    __SNAPSHOT__: (_payload: unknown) => ({ registry: state.registry }),
    __RESTORE__: (payload: { registry?: ActorRegistry } | null) => {
      state.registry = { ...(payload?.registry ?? {}) };
      return getRegistrySnapshot();
    },
    // Main sends its whole registry each time: replace, so stopped actors (a closed view) drop out
    // instead of lingering as names that resolve to dead actors and time out callers.
    REGISTER_ACTORS: (payload: ActorRegistry) => {
      state.registry = { ...payload };
      return getRegistrySnapshot();
    },
    GETREGISTRY: (_payload: null) => {
      return getRegistrySnapshot();
    },
  } as const,
);

function getRegistrySnapshot() {
  return {
    port: state.port,
    actors: { ...state.registry },
  };
}

/** A name in main's registry, else a local actor by name (a mod's, such as `vrchatLink`). */
async function resolveActor(value: string): Promise<ActorId> {
  const known = state.registry[value];
  if (known) return known as ActorId;
  if (value.includes("@")) return value as ActorId;
  return await PostMan.find(value).catch(() => null) ?? value as ActorId;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Response(
      JSON.stringify({ ok: false, error: `Missing ${name}` }),
      {
        status: 400,
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
      },
    );
  }
  return value;
}

function json(data: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(data, jsonReplacer, 2), {
    status: init?.status ?? 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...init?.headers,
    },
  });
}

/** Dispatch failures come back as `{ __actorError }` rather than a rejection. */
function actorErrorOf(result: unknown): { message: string; stack?: string } | null {
  if (result == null || typeof result !== "object") return null;
  const error = (result as { __actorError?: { message?: string; stack?: string } })
    .__actorError;
  if (error == null) return null;
  return { message: error.message ?? "Actor dispatch failed", stack: error.stack };
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  return value;
}

async function readJson<T>(request: Request): Promise<T> {
  const text = await request.text();
  return (text.length > 0 ? JSON.parse(text) : {}) as T;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error(`Timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timeoutId != null) {
      clearTimeout(timeoutId);
    }
  }
}

function startServer() {
  if (state.serverStarted) {
    return;
  }
  state.serverStarted = true;

  server = Deno.serve(
    { hostname: "127.0.0.1", port: state.port },
    handleRequest,
  );
  log.info("agent REPL listening on http://127.0.0.1:{port}", { port: state.port });
}

globalThis.addEventListener("unload", () => {
  requestStopServer();
});

function requestStopServer(): void {
  const activeServer = server;
  server = null;
  state.serverStarted = false;
  // Do not await this promise. `/reload` is itself served by this server, so
  // awaiting shutdown from the actor hook deadlocks on the active request.
  void activeServer?.shutdown().catch(() => {
    // Worker teardown can close the listener first.
  });
}

async function postReboot(body: RebootRequest): Promise<void> {
  const payload = {
    actorId: body.actor ? await resolveActor(body.actor) : undefined,
    startType: body.startType,
    startPayload: body.startPayload,
  };
  setTimeout(() => {
    PostMan.PostMessage({
      target: System,
      type: "REBOOT",
      payload,
    });
  }, 0);
}

async function queryActorHealth(actorName: string, payload: unknown = null) {
  const target = await resolveActor(actorName);
  if (target === state.id) {
    return {
      target,
      health: {
        ok: true,
        actorId: state.id,
        name: state.name,
        addressBookSize: state.addressBook.size,
        details: getAgentReplHealth(),
      },
    };
  }
  const result = await withTimeout(
    PostMan.PostMessage({ target, type: "HEALTH", payload }, true),
    3000,
  ) as ActorHealth;
  const health = result && typeof result === "object"
    ? result
    : { ok: false, error: "Actor returned empty health response" };
  return { target, health };
}

function getAgentReplHealth() {
  return {
    listening: state.serverStarted,
    port: state.port,
    registeredActors: Object.keys(state.registry).length,
  };
}

async function handleRequest(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") {
    return json(null);
  }

  const url = new URL(request.url);
  const path = agentReplPath(url.pathname);
  if (path == null) return json({ ok: false, error: "Not found" }, { status: 404 });
  url.pathname = path;
  try {
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, pid: Deno.pid, ...getRegistrySnapshot() });
    }

    if (request.method === "GET" && url.pathname === "/registry") {
      return json(getRegistrySnapshot());
    }

    if (request.method === "GET" && url.pathname === "/actors") {
      const actors = await PostMan.PostMessage({
        target: System,
        type: "INSPECT",
        payload: null,
      }, true);
      return json({ registry: getRegistrySnapshot().actors, actors });
    }

    if (request.method === "GET" && url.pathname === "/health/actor") {
      const actor = url.searchParams.get("actor");
      if (!actor) {
        return json({ ok: false, error: "Missing actor query parameter" }, {
          status: 400,
        });
      }
      const result = await queryActorHealth(actor);
      return json({ ok: result.health.ok !== false, ...result });
    }

    if (request.method === "GET" && url.pathname === "/health/actors") {
      const entries = Object.entries(getRegistrySnapshot().actors);
      const results = await Promise.all(entries.map(async ([name]) => {
        try {
          const result = await queryActorHealth(name);
          return { name, target: result.target, health: result.health };
        } catch (error) {
          return {
            name,
            target: await resolveActor(name),
            health: {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            },
          };
        }
      }));
      return json({
        ok: results.every((entry) => entry.health.ok !== false),
        actors: results,
      });
    }

    if (request.method === "POST" && url.pathname === "/message") {
      const body = await readJson<MessageRequest>(request);
      const target = await resolveActor(requiredString(body.target, "target"));
      const type = requiredString(body.type, "type");
      const payload = body.payload ?? null;
      if (body.reply) {
        const result = await withTimeout(
          PostMan.PostMessage({ target, type, payload }, true),
          body.timeoutMs ?? 3000,
        );
        const dispatchError = actorErrorOf(result);
        if (dispatchError) {
          return json({ ok: false, target, type, error: dispatchError }, {
            status: 500,
          });
        }
        return json({ ok: true, target, type, result });
      }
      PostMan.PostMessage({ target, type, payload });
      return json({ ok: true, target, type, sent: true });
    }

    if (request.method === "POST" && url.pathname === "/eval") {
      const body = await readJson<EvalRequest>(request);
      const target = await resolveActor(requiredString(body.target, "target"));
      const code = requiredString(body.code, "code");
      const result = await withTimeout(
        PostMan.PostMessage({ target, type: "EVALJS", payload: { code } }, true),
        body.timeoutMs ?? 5000,
      );
      const dispatchError = actorErrorOf(result);
      if (dispatchError) {
        return json({ ok: false, target, error: dispatchError }, { status: 500 });
      }
      return json({ ok: true, target, result });
    }

    if (request.method === "POST" && url.pathname === "/reload") {
      const body = await readJson<ReloadRequest>(request);
      const actor = requiredString(body.actor ?? body.target, "actor");
      const actorId = await resolveActor(actor);
      if (actorId === state.id) {
        setTimeout(() => {
          PostMan.PostMessage({
            target: System,
            type: "RELOAD",
            payload: { actorId },
          });
        }, 100);
        return json({ ok: true, actorId, scheduled: true });
      }
      const result = await PostMan.PostMessage({
        target: System,
        type: "RELOAD",
        payload: { actorId },
      }, true);
      return json({ ok: true, result });
    }

    if (request.method === "POST" && url.pathname === "/reboot") {
      const body = await readJson<RebootRequest>(request);
      await postReboot(body);
      return json({ ok: true, scheduled: true });
    }

    if (request.method === "GET" && url.pathname === "/logs") {
      const limitParam = url.searchParams.get("limit");
      const limit = limitParam ? Number(limitParam) : undefined;
      const result = queryJsonlLogs({
        category: url.searchParams.get("category") ?? url.searchParams.get("cat") ?? undefined,
        actor: url.searchParams.get("actor") ?? undefined,
        minLevel: url.searchParams.get("level") ?? url.searchParams.get("minLevel") ?? undefined,
        search: url.searchParams.get("search") ?? url.searchParams.get("q") ?? undefined,
        since: url.searchParams.get("since") ?? undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
      });
      const format = (url.searchParams.get("format") ?? "json").toLowerCase();
      if (format === "text") {
        const body = result.entries.map(formatJsonlEntryText).join("\n") +
          (result.entries.length > 0 ? "\n" : "");
        return new Response(body, {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (format === "jsonl") {
        const body = result.entries.map((entry) => JSON.stringify(entry)).join("\n") +
          (result.entries.length > 0 ? "\n" : "");
        return new Response(body, {
          headers: { "content-type": "application/x-ndjson; charset=utf-8" },
        });
      }
      return json({ ok: true, ...result });
    }

    if (request.method === "GET" && url.pathname === "/logs/level") {
      return json({ ok: true, config: getLogConfig() });
    }

    if (request.method === "POST" && url.pathname === "/logs/level") {
      const body = await readJson<{
        category?: string | string[];
        level?: string;
        reset?: boolean;
        actor?: string;
      }>(request);
      if (!body.reset && (!body.level || typeof body.level !== "string")) {
        return json({ ok: false, error: "Missing `level` (or pass `reset: true`)" }, {
          status: 400,
        });
      }
      const payload = body.reset
        ? { reset: true }
        : { category: body.category ?? "", level: body.level };

      if (body.actor) {
        const target = body.actor === "host" ? System : await resolveActor(body.actor);
        if (target === state.id) {
          const config = body.reset
            ? resetLogLevels()
            : setLogLevel(body.category ?? "", body.level!);
          return json({ ok: true, results: [{ actor: "agentRepl", ok: true, config }] });
        }
        const res = await withTimeout(
          PostMan.PostMessage({ target, type: "SET_LOG_LEVEL", payload }, true),
          2000,
        );
        return json({ ok: true, results: [{ actor: body.actor, target, result: res }] });
      }

      // Apply to agentRepl itself first, then fan out to host (`System`) and all registered actors.
      const selfConfig = body.reset
        ? resetLogLevels()
        : setLogLevel(body.category ?? "", body.level!);

      const targets: Array<{ name: string; target: ActorId }> = [
        { name: "host", target: System },
        ...Object.entries(getRegistrySnapshot().actors)
          .filter(([, id]) => id !== state.id)
          .map(([name, target]) => ({ name, target })),
      ];

      const settled = await Promise.all(targets.map(async ({ name, target }) => {
        try {
          const result = await withTimeout(
            PostMan.PostMessage({ target, type: "SET_LOG_LEVEL", payload }, true),
            2000,
          );
          return { actor: name, target, ok: true, result };
        } catch (error) {
          return {
            actor: name,
            target,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }));

      return json({
        ok: true,
        config: selfConfig,
        results: [{ actor: "agentRepl", ok: true, config: selfConfig }, ...settled],
      });
    }

    if (request.method === "POST" && url.pathname === "/create") {
      const body = await readJson<CreateRequest>(request);
      const actorname = requiredString(body.actorname, "actorname");
      const actorId = await PostMan.PostMessage({
        target: System,
        type: "CREATE",
        payload: {
          actorname,
          base: body.base,
        },
      }, true) as ActorId;
      return json({ ok: true, actorId });
    }

    return json({ ok: false, error: "Not found" }, { status: 404 });
  } catch (error) {
    if (error instanceof Response) {
      return error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return json({ ok: false, error: message }, { status: 500 });
  }
}
