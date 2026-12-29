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
      const kill = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch { /* Already gone. */ }
      }, 5000);
      await call("SYSTEM", "STOP").catch(() => {});
      await child.status;
      clearTimeout(kill);
      await drained;
    },
  };
}

/** Null when there is none within 2 s. */
async function answerOf<T>(read: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return await Promise.race([
    read().catch(() => null),
    new Promise<null>((resolve) => timer = setTimeout(() => resolve(null), 2000)),
  ]).finally(() => clearTimeout(timer));
}

async function until<T>(what: string, read: () => Promise<T>, accept: (value: T) => boolean) {
  const deadline = Date.now() + 20000;
  for (;;) {
    // An actor that is being replaced does not answer: ask again.
    const value = await answerOf(read);
    if (value !== null && accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Two PetPlays, as far as sharing apps goes, whose users trust each other and are in one instance. */
async function pair(dir: string, hubs: Hub[]): Promise<[Hub, Hub]> {
  await Deno.writeTextFile(`${dir}/a.json`, "{}");
  await Deno.writeTextFile(`${dir}/b.json`, "{}");
  const [a, b] = await Promise.all(["a", "b"].map((name) => spawnHub(`${dir}/${name}.json`)));
  hubs.push(a!, b!);
  await a.call("SYSTEM", "ALLOW_DIRECT", { peerId: b.endpoint.id });
  await b.call("SYSTEM", "ALLOW_DIRECT", { peerId: a.endpoint.id });
  await a.call("SYSTEM", "CONNECT_DIRECT", { endpoint: b.endpoint, actors: [b.manager] });
  await b.call("SYSTEM", "CONNECT_DIRECT", { endpoint: a.endpoint, actors: [a.manager] });
  // `peers` says this in PetPlay.
  await b.call("SYSTEM", "FRIENDSCODEINSTANCE", { instanceId: "actors" });
  // `webxr` only has to be a name here: the fixture draws nothing.
  for (const hub of [a, b]) {
    await hub.call(hub.client, "SETUP", { webxr: "webxr@none", manager: hub.manager });
  }
  await a.call(a.manager, "SET_CONTEXT", { instanceId: "actors", peers: [b.manager] });
  await b.call(b.manager, "SET_CONTEXT", { instanceId: "actors", peers: [a.manager] });
  return [a!, b!];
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
  const hubs: Hub[] = [];
  try {
    const [a, b] = await pair(dir, hubs);
    const { actor } = await a.call<{ actor: string }>(a.client, "RUN", {
      dir: `${dir}/fixture`,
      share: true,
    });
    const theirs = () => b.call<Status>(b.client, "STATUS");
    const refused = await until("the offer arrives", theirs, (s) => !!s.remote[0]?.error);
    assert(/Run Friends' Code is off/.test(refused.remote[0]!.error!), refused.remote[0]!.error!);
    assertEquals(refused.remote[0]!.actor, null);

    await b.call("SYSTEM", "SETFRIENDSCODE", { on: true });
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

Deno.test({
  name: "a shared app's state over iroh: for a latecomer, from both sides, and over a save",
  ignore: !hasPetplayMediaBinary({ forLink: true }),
}, async () => {
  type State = {
    version: string;
    color: string;
    points: number;
    x: number;
    people: string[];
    heard: string[];
  };
  const dir = await Deno.makeTempDir({ prefix: "petplay-state-link-" });
  await Deno.mkdir(`${dir}/fixture`);
  for (const file of ["actor.tsx", "version.ts"]) {
    await Deno.copyFile(
      new URL(`./stateFixture/${file}`, import.meta.url),
      `${dir}/fixture/${file}`,
    );
  }
  const hubs: Hub[] = [];
  try {
    const [a, b] = await pair(dir, hubs);
    const { actor } = await a.call<{ actor: string }>(a.client, "RUN", {
      dir: `${dir}/fixture`,
      share: true,
    });
    const ours = () => a.call<State>(actor, "STATUS");
    await a.call(actor, "SET", "gold");
    await a.call(actor, "ADD", 2);
    assert(await a.call(actor, "MOVE", [3, 0, 0]));

    await b.call("SYSTEM", "SETFRIENDSCODE", { on: true });
    const theirs = () => b.call<Status>(b.client, "STATUS");
    const copy = (await until("the copy starts", theirs, (s) => !!s.remote[0]?.actor))
      .remote[0]!.actor!;
    const copied = () => b.call<State>(copy, "STATUS");
    const late = await until("it has everything", copied, (s) => s.x === 3 && s.points === 2);
    assertEquals([late.color, late.people], ["gold", ["owner", "copy"]]);

    await b.call(copy, "ADD", 3);
    assertEquals((await copied()).points, 5, "at once for who asks");
    await b.call(copy, "SET", "blue");
    await b.call(copy, "PET", 1);
    assert(await b.call(copy, "MOVE", [4, 0, 0]), "a viewer may move it");
    const now = await until(
      "the owner has it",
      ours,
      (s) => s.x === 4 && s.color === "blue" && s.points === 5 && s.heard.length === 1,
    );
    assertEquals(now.heard, ["copy 1"]);

    for (const type of ["BRING", "SETOWNER"]) {
      const answer = await b.call<string>(copy, "ASK", { target: actor, type });
      assert(/rejected by policy/.test(answer), `${type} from a peer: ${answer}`);
    }

    // Asked all through the replacement, here and there: each counts once.
    await Deno.writeTextFile(`${dir}/fixture/version.ts`, `export const VERSION = "two";\n`);
    let asked = 0;
    const deadline = Date.now() + 30000;
    for (;;) {
      const now = await answerOf(copied);
      if (now?.version === "two") break;
      assert(Date.now() < deadline, "a save reaches the copy");
      if (now) await b.call(copy, "ADD", 1).then(() => asked++, () => {});
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    const after = await until("in the new version", ours, (s) => s.version === "two");
    assertEquals([after.color, after.x], ["blue", 4]);
    await until("nothing is lost or counted twice", ours, (s) => s.points === 5 + asked);
    await until("and the copy has the same", copied, (s) => s.points === 5 + asked);
    assert(asked > 0);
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
