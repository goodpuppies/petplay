/** Explicit local fake-participant controls. The participant persists until `stop`; no SteamVR settings change. */
import type { ActorInspectInfo } from "../submodules/stageforge/src/lib/ActorLifecycle.ts";
const port = Deno.args.find((arg) => arg.startsWith("--port="))?.slice(7) ?? "3987";
const args = Deno.args.filter((arg) => !arg.startsWith("--"));
const action = args[0] ?? "status";
const base = `http://127.0.0.1:${port}`;
async function request(path: string, body?: unknown) {
  const response = await fetch(
    base + path,
    body === undefined ? undefined : { method: "POST", body: JSON.stringify(body) },
  );
  const result = await response.json();
  if (!response.ok || result.ok === false) {
    throw new Error(result.error ?? `HTTP ${response.status}`);
  }
  return result;
}
async function call(target: string, type: string, payload: unknown = null) {
  return (await request("/message", { target, type, payload, reply: true, timeoutMs: 15000 }))
    .result;
}
const inventory = await request("/actors") as {
  registry: Record<string, string>;
  actors: ActorInspectInfo[];
};
let fake = inventory.actors.find((actor) =>
  actor.ownership !== "external" && actor.actorId.startsWith("sharedSceneFakePeer@")
)?.actorId as string | undefined;
if (action === "start") {
  const webxr = inventory.registry.webxr ??
    inventory.actors.find((actor) =>
      actor.ownership !== "external" && actor.actorId.startsWith("webxr@")
    )?.actorId;
  if (!webxr) throw new Error("No local webxr actor; start PetPlay with --agent-repl first");
  if (!fake) {
    fake = (await request("/create", {
      actorname: new URL("../petplay/sharedSceneFakePeer.ts", import.meta.url).href,
    })).actorId;
  }
  let instanceId = Deno.args.find((arg) => arg.startsWith("--instance="))?.slice(11);
  if (!instanceId && inventory.registry.vrcPeers) {
    try {
      instanceId = (await call("vrcPeers", "STATUS")).instanceId ?? undefined;
    } catch { /* A synthetic context is sufficient without VRChat. */ }
  }
  let pose;
  if (inventory.registry.origin) {
    const origin = await call(inventory.registry.origin, "__HEALTH__").catch(() => null);
    if (origin?.hasOrigin && origin.worldPose) {
      const { position: [x, y, z], yawRad: yaw } = origin.worldPose;
      pose = {
        position: [x + Math.sin(yaw) * 1.5, y + 1.5, -z - Math.cos(yaw) * 1.5],
        orientation: [0, Math.sin(-yaw / 2), 0, Math.cos(-yaw / 2)],
        scale: [1, 1, 1],
      };
    }
  }
  console.log(JSON.stringify(await call(fake!, "START", { webxr, instanceId, pose }), null, 2));
} else if (!fake) {
  if (action === "status" || action === "stop") console.log("No fake participant is running");
  else throw new Error("Start the fake participant first: deno task shared-scene:fake start");
} else {
  const types: Record<string, string> = {
    status: "STATUS",
    hold: "HOLD",
    release: "RELEASE",
    replace: "REPLACE",
    leave: "LEAVE",
    rejoin: "REJOIN",
    stop: "STOP",
    move: "MOVE",
    wander: "WANDER",
  };
  const type = types[action];
  if (!type) {
    throw new Error(
      "Use start, status, move X Y Z, hold, wander [RADIUS PERIOD], release, replace, leave, rejoin, or stop",
    );
  }
  let payload: unknown = null;
  if (action === "move") {
    const position = args.slice(1).map(Number);
    if (position.length !== 3 || !position.every(Number.isFinite)) {
      throw new Error("move requires X Y Z in metres");
    }
    payload = { position, orientation: [0, 0, 0, 1], scale: [1, 1, 1] };
  } else if (action === "wander") {
    const [radius, period] = args.slice(1).map(Number);
    payload = { radius: Number.isFinite(radius) ? radius : undefined, period: Number.isFinite(period) ? period : undefined };
  }
  console.log(JSON.stringify(await call(fake, type, payload), null, 2));
  if (action === "stop") await call("SYSTEM", "SHUTDOWN_ACTOR", { actorId: fake });
}
