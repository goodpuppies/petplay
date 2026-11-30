/**
 * Pair the local PetPlay with a synthetic participant on another machine over real Iroh
 * (`utils/shared-scene-remote-hub.ts` running there, reached over SSH). Trusted test pairing is
 * explicit: both endpoints are allowlisted and connected directly, and only the two instance
 * managers are introduced; display delegates and replicas route through them as in a session.
 *
 *   deno task shared-scene:remote start [--host=ellie@cachyos] [--port=3987]
 *
 * The other machine runs `utils/shared-scene-remote-hub.ts` (Linux: a systemd user unit; Windows:
 * started detached, since OpenSSH ends a session's processes). Its loopback control port is
 * reached with `ssh <host> curl`, so the host needs curl (Windows ships curl.exe).
 *   deno task shared-scene:remote place|wander|hold|release|status|stop
 *
 * `place` republishes the panel 1.5 m in front of your head (the panel is world-anchored, so it
 * stays where it was put while you move in VRChat).
 *
 * `start` temporarily gives the local renderer a private manager peered with the remote one;
 * `stop` restores its previous manager. The remote hub keeps running until you stop it there
 * (`systemctl --user stop petplay-remote-fake`) or pass `stop --hub`.
 */
const arg = (name: string) => Deno.args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const statePath = new URL("../_scratch/shared-scene-remote-fake.json", import.meta.url);
/** The paired host is remembered, so later commands need no --host. */
const host = arg("host") ?? load()?.host ?? "ellie@cachyos";
const replPort = arg("port") ?? "3987";
const hubPort = arg("hub-port") ?? "47811";
const words = Deno.args.filter((a) => !a.startsWith("--"));
const action = words[0] ?? "status";
const base = `http://127.0.0.1:${replPort}`;

type Endpoint = { id: string; relay?: string | null; addrs?: string[] };
type HubInfo = { manager: string; client: string; endpoint: Endpoint };
type Saved = {
  localManager: string;
  previousManager: string | null;
  webxr: string;
  remote: HubInfo;
  host: string;
};

async function local(path: string, body?: unknown) {
  const response = await fetch(
    base + path,
    body === undefined ? undefined : { method: "POST", body: JSON.stringify(body) },
  );
  const result = await response.json();
  if (!response.ok || result.ok === false) throw new Error(result.error ?? `HTTP ${response.status}`);
  return result;
}
const call = async (target: string, type: string, payload: unknown = null) =>
  (await local("/message", { target, type, payload, reply: true, timeoutMs: 20000 })).result;

/** POST to the remote hub's loopback control port through SSH. */
async function remote(target: string, type: string, payload: unknown = null) {
  const body = JSON.stringify({ target, type, payload });
  const output = await new Deno.Command("ssh", {
    args: [
      "-o",
      "BatchMode=yes",
      host,
      "curl",
      "-s",
      "-m",
      "20",
      "-X",
      "POST",
      "--data-binary",
      "@-",
      `http://127.0.0.1:${hubPort}/`,
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = output.stdin.getWriter();
  await writer.write(new TextEncoder().encode(body));
  await writer.close();
  const { stdout, stderr, success } = await output.output();
  const text = new TextDecoder().decode(stdout);
  if (!success || !text) {
    throw new Error(`remote hub on ${host} unreachable: ${new TextDecoder().decode(stderr)}`);
  }
  const reply = JSON.parse(text);
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}

function load(): Saved | null {
  // Declared below its first use (module top level): hoisted function, statePath set first.
  try {
    return JSON.parse(Deno.readTextFileSync(statePath));
  } catch {
    return null;
  }
}

/**
 * 1.5 m in front of the headset, level, facing it, as a worldRH pose through the renderer's live
 * VRC origin. Null while the origin is unknown.
 */
async function poseInFront() {
  const registry = (await local("/actors")).registry as Record<string, string>;
  if (!registry.hmd || !registry.webxr) return null;
  const hmd = await call(registry.hmd, "GETHMDPOSITION").catch(() => null);
  const m = hmd?.mDeviceToAbsoluteTracking?.m as number[][] | undefined;
  if (!hmd?.bPoseIsValid || !m) return null;
  const length = Math.hypot(m[0][2], m[2][2]) || 1;
  const [fx, fz] = [-m[0][2] / length, -m[2][2] / length];
  const code = `const o = await import(${JSON.stringify(new URL("../classes/environment/sharedSceneOrigin.ts", import.meta.url).href)});
const w = await import(${JSON.stringify(new URL("../classes/sharedScene/worldPose.ts", import.meta.url).href)});
const origin = o.sharedSceneOrigin(); if (!origin) return null;
const obj = new THREE.Object3D();
obj.position.set(${m[0][3] + fx * 1.5}, ${m[1][3]}, ${m[2][3] + fz * 1.5});
obj.rotation.set(0, ${Math.atan2(-fx, -fz)}, 0); obj.updateMatrixWorld(true);
const pose = w.readWorldPose(obj, origin); pose.scale = [1, 1, 1]; return JSON.stringify(pose);`;
  const result = (await local("/eval", { target: "webxr", code, timeoutMs: 5000 })).result;
  // /eval returns Deno.inspect output: a returned JSON string comes back quoted.
  if (result?.type !== "string") return null;
  return JSON.parse(String(result.inspected).slice(1, -1));
}

if (action === "start") {
  if (load()) throw new Error("Already paired; run stop first");
  const remoteInfo = await remote("SYSTEM", "INFO") as HubInfo;
  const registry = (await local("/actors")).registry as Record<string, string>;
  const webxr = registry.webxr;
  if (!webxr) throw new Error("No local webxr actor; start PetPlay with --agent-repl");
  const localEndpoint = await call("SYSTEM", "DIRECT_ENDPOINT") as Endpoint;
  const localManager = (await local("/create", {
    actorname: new URL("../petplay/instanceManager.ts", import.meta.url).href,
  })).actorId as string;
  const previousManager = await call(webxr, "INSTANCE_MANAGER") as string | null;
  Deno.writeTextFileSync(
    statePath,
    JSON.stringify({ localManager, previousManager, webxr, remote: remoteInfo, host } satisfies Saved),
  );
  const t0 = performance.now();
  await Promise.all([
    call("SYSTEM", "ALLOW_DIRECT", { peerId: remoteInfo.endpoint.id }),
    remote("SYSTEM", "ALLOW_DIRECT", { peerId: localEndpoint.id }),
  ]);
  await Promise.all([
    call("SYSTEM", "CONNECT_DIRECT", { endpoint: remoteInfo.endpoint, actors: [remoteInfo.manager] }),
    remote("SYSTEM", "CONNECT_DIRECT", { endpoint: localEndpoint, actors: [localManager] }),
  ]);
  const connected = performance.now() - t0;
  await call(webxr, "ASSIGN_INSTANCE_MANAGER", localManager);
  const instanceId = "shared-scene-remote-test";
  await Promise.all([
    call(localManager, "SET_CONTEXT", { instanceId, peers: [remoteInfo.manager] }),
    remote(remoteInfo.manager, "SET_CONTEXT", { instanceId, peers: [localManager] }),
  ]);
  await Promise.all([call(localManager, "REFRESH"), remote(remoteInfo.manager, "REFRESH")]);
  const pose = await poseInFront() ??
    { position: [0.8, 1.5, -1.7], orientation: [0, 0, 0, 1], scale: [1, 1, 1] };
  const published = await remote(remoteInfo.client, "START", { pose });
  console.log(JSON.stringify(
    {
      localManager,
      remote: remoteInfo,
      connectMs: Math.round(connected),
      published,
      connections: (await remote("SYSTEM", "INFO")).connections,
    },
    null,
    2,
  ));
} else {
  const saved = load();
  if (!saved) {
    if (action === "stop" && Deno.args.includes("--hub")) {
      await remote("SYSTEM", "STOP").catch(() => {});
    }
    console.log("Not paired (run start)");
    Deno.exit(action === "stop" ? 0 : 1);
  }
  const { remote: info } = saved!;
  if (action === "stop") {
    await remote(info.client, "UNPUBLISH").catch((e) => console.error(String(e)));
    await call(saved!.webxr, "ASSIGN_INSTANCE_MANAGER", saved!.previousManager).catch((e) =>
      console.error(String(e))
    );
    await call("SYSTEM", "SHUTDOWN_ACTOR", { actorId: saved!.localManager }).catch(() => {});
    if (Deno.args.includes("--hub")) await remote("SYSTEM", "STOP").catch(() => {});
    Deno.removeSync(statePath);
    console.log("Unpaired; the renderer has its previous manager again");
  } else if (action === "place") {
    const pose = await poseInFront();
    if (!pose) throw new Error("Headset pose or VRC origin unknown");
    await remote(info.client, "RELEASE");
    console.log(JSON.stringify(await remote(info.client, "START", { pose }), null, 2));
  } else if (action === "status") {
    console.log(JSON.stringify(
      {
        remote: await remote(info.client, "STATUS"),
        connections: (await remote("SYSTEM", "INFO")).connections,
        local: await call(saved!.localManager, "STATUS").catch((e) => String(e)),
      },
      null,
      2,
    ));
  } else {
    const types: Record<string, string> = { wander: "WANDER", hold: "HOLD", release: "RELEASE" };
    if (!types[action]) throw new Error("Use start, place, status, wander [RADIUS PERIOD], hold, release, stop [--hub]");
    const [radius, period] = words.slice(1).map(Number);
    const payload = action === "wander"
      ? {
        ...(Number.isFinite(radius) ? { radius } : {}),
        ...(Number.isFinite(period) ? { period } : {}),
      }
      : null;
    console.log(JSON.stringify(await remote(info.client, types[action], payload), null, 2));
  }
}
