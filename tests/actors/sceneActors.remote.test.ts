/**
 * An actor's source going from one PetPlay to another over a real iroh link (two processes on this
 * machine, loopback), under PetPlay's remote message policy: permission, copy, moves both ways, a
 * hot reload, and leaving.
 */
import { assert, assertEquals } from "@std/assert";
import { hasPetplayMediaBinary } from "../../classes/petplayMediaPath.ts";
import { petplayRemotePolicy } from "../../classes/remotePolicy.ts";

type Hub = {
  manager: string;
  client: string;
  endpoint: { id: string };
  call: <T>(target: string, type: string, payload?: unknown) => Promise<T>;
  stop: () => Promise<void>;
};
type Status = {
  local: { actor: string; hash: string }[];
  remote: {
    actor: string | null;
    hash: string | null;
    dismissed: boolean;
    error: string | null;
  }[];
};
type Fixture = { version: string; pose: { position: number[] } | null };

async function spawnHub(settings: string): Promise<Hub> {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      "--no-check",
      new URL("../display-delegate/remoteHub.ts", import.meta.url).href,
      new URL("../../petplay/sceneActors.ts", import.meta.url).href,
    ],
    env: { PETPLAY_SETTINGS_PATH: settings },
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  let line: string | undefined;
  while (!line) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`hub exited while starting: ${text}`);
    text += value;
    line = text.split("\n").slice(0, -1).find((line) => line.startsWith('{"manager":'));
  }
  const drained = (async () => {
    while (!(await reader.read()).done) { /* native link logs */ }
  })();
  const info = JSON.parse(line) as Omit<Hub, "call" | "stop"> & { url: string };
  const call = async <T>(target: string, type: string, payload: unknown = null) => {
    const response = await fetch(info.url, {
      method: "POST",
      body: JSON.stringify({ target, type, payload }),
      signal: AbortSignal.timeout(20000),
    });
    const reply = await response.json();
    if (!reply.ok) throw new Error(reply.error);
    return reply.value as T;
  };
  return {
    ...info,
    call,
    stop: async () => {
      await call("SYSTEM", "STOP").catch(() => {
        try {
          child.kill();
        } catch { /* Already gone. */ }
      });
      await child.status;
      await drained;
    },
  };
}

async function until<T>(what: string, read: () => Promise<T>, accept: (value: T) => boolean) {
  const deadline = Date.now() + 20000;
  for (;;) {
    const value = await read().catch(() => null);
    if (value !== null && accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

Deno.test({
  name: "a shared actor runs at a peer over iroh, follows its owner and its versions",
  // Needs the native link binary (deno task build:native); CI's check job has none.
  ignore: !hasPetplayMediaBinary({ forLink: true }),
}, async () => {
  const dir = await Deno.makeTempDir({ prefix: "petplay-actor-link-" });
  await Deno.mkdir(`${dir}/fixture`);
  for (const file of ["actor.tsx", "version.ts"]) {
    await Deno.copyFile(new URL(`./fixture/${file}`, import.meta.url), `${dir}/fixture/${file}`);
  }
  // Larger than one piece, so the transfer is split.
  const model = new Uint8Array(2_500_000);
  for (let at = 0; at < model.length; at += 65536) {
    crypto.getRandomValues(model.subarray(at, Math.min(model.length, at + 65536)));
  }
  await Deno.writeFile(`${dir}/fixture/model.bin`, model);
  await Deno.writeTextFile(`${dir}/a.json`, "{}");
  await Deno.writeTextFile(`${dir}/b.json`, "{}");
  const hubs: Hub[] = [];
  try {
    const a = await spawnHub(`${dir}/a.json`);
    hubs.push(a);
    const b = await spawnHub(`${dir}/b.json`);
    hubs.push(b);
    await a.call("SYSTEM", "ALLOW_DIRECT", { peerId: b.endpoint.id });
    await b.call("SYSTEM", "ALLOW_DIRECT", { peerId: a.endpoint.id });
    await a.call("SYSTEM", "CONNECT_DIRECT", { endpoint: b.endpoint, actors: [b.manager] });
    await b.call("SYSTEM", "CONNECT_DIRECT", { endpoint: a.endpoint, actors: [a.manager] });
    // `webxr` only has to be a name here: the fixture draws nothing.
    for (const hub of [a, b]) {
      await hub.call(hub.client, "SETUP", { webxr: "webxr@none", manager: hub.manager });
    }
    await a.call(a.manager, "SET_CONTEXT", { instanceId: "actors", peers: [b.manager] });
    await b.call(b.manager, "SET_CONTEXT", { instanceId: "actors", peers: [a.manager] });
    const { actor } = await a.call<{ actor: string }>(a.client, "RUN", {
      dir: `${dir}/fixture`,
      share: true,
    });
    const theirs = () => b.call<Status>(b.client, "STATUS");
    const refused = await until("the offer arrives", theirs, (s) => !!s.remote[0]?.error);
    assert(/Peer Code Patches is off/.test(refused.remote[0]!.error!), refused.remote[0]!.error!);
    assertEquals(refused.remote[0]!.actor, null);

    await Deno.writeTextFile(`${dir}/b.json`, JSON.stringify({ acceptPeerPatches: true }));
    const running = await until("the copy starts", theirs, (s) => !!s.remote[0]?.actor);
    const copy = running.remote[0]!.actor!;
    const at = (hub: Hub, id: string) => () => hub.call<Fixture>(id, "STATUS");
    assertEquals((await at(b, copy)()).pose?.position, [0, 1, 0]);

    assert(await b.call(copy, "MOVE", [1, 2, 3]), "a viewer may move it");
    await until("the owner sees it", at(a, actor), (s) => s.pose?.position[0] === 1);
    assert(await a.call(actor, "MOVE", [4, 5, 6]));
    await until("the viewer sees it", at(b, copy), (s) => s.pose?.position[0] === 4);

    await Deno.writeTextFile(`${dir}/fixture/version.ts`, `export const VERSION = "two";\n`);
    await until("a save reaches the copy", at(b, copy), (s) => s.version === "two");
    await until("in place", at(b, copy), (s) => s.pose?.position[2] === 6);
    await until("settled", theirs, (s) => s.remote[0]?.hash !== running.remote[0]!.hash);
    assert(await b.call(copy, "MOVE", [7, 8, 9]), "it is connected to the new version's owner");
    await until("the owner sees it", at(a, actor), (s) => s.pose?.position[0] === 7);

    assert(await b.call(copy, "DISMISS_ME"));
    await until("a viewer hides it", theirs, (s) => s.remote[0]?.actor === null);
    assert((await theirs()).remote[0]!.dismissed);
    const ours = () => a.call<Status>(a.client, "STATUS");
    assertEquals((await ours()).local.length, 1, "it is still there for its owner");
    await a.call(a.client, "SHARE", { id: "fixture", share: false });
    await until("it is not shared", theirs, (s) => s.remote.length === 0);
    await a.call(a.client, "SHARE", { id: "fixture", share: true });
    const again = await until("sharing it brings it back", theirs, (s) => !!s.remote[0]?.actor);
    assert(await a.call(actor, "DISMISS_ME"));
    await until("its owner takes it away for everyone", theirs, (s) => s.remote.length === 0);
    assertEquals((await ours()).local.length, 0);
    await until(
      "the copy stops",
      () => b.call<{ actorId: string }[]>("SYSTEM", "INSPECT"),
      (list) => !list.some((entry) => entry.actorId === again.remote[0]!.actor),
    );

    await a.call(a.client, "RUN", { dir: `${dir}/fixture`, share: true });
    const last = await until("a new one", theirs, (s) => !!s.remote[0]?.actor);
    await a.call(a.manager, "SET_CONTEXT", { instanceId: "actors", peers: [] });
    await b.call(b.manager, "SET_CONTEXT", { instanceId: "actors", peers: [] });
    await until("it goes away", theirs, (s) => s.remote.length === 0);
    await until(
      "its actor stops",
      () => b.call<{ actorId: string }[]>("SYSTEM", "INSPECT"),
      (list) => !list.some((entry) => entry.actorId === last.remote[0]!.actor),
    );
  } finally {
    for (const hub of hubs) await hub.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a trusted peer can ask for what is shared, but not run or stop anything here", () => {
  const policy = petplayRemotePolicy();
  const allowed = (type: string, tier: string) =>
    policy(
      { address: { fm: "sceneActors@2", to: "sceneActors@1" }, type, payload: null } as never,
      { tier, verified: true } as never,
    );
  for (const type of ["DESCRIBEACTOR", "FETCHACTOR"]) {
    assert(allowed(type, "direct"), type);
    assert(!allowed(type, "discovery"), `${type} before trust`);
  }
  for (
    const type of [
      "SETUP",
      "RUN",
      "RUN:1",
      "STOP",
      "TOGGLE",
      "SHARE",
      "BRING",
      "DISMISS",
      "STATUS",
      "OFFERAPP",
    ]
  ) {
    assert(!allowed(type, "direct"), type);
  }
});
