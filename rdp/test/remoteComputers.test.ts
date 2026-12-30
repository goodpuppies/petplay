/** A stand-in computer announces itself; its screens become display feeds, and input reaches it. */
import { assert, assertEquals } from "@std/assert";
import { PostalService, resolveActorId } from "../../submodules/stageforge/mod.ts";
import type { WorkspaceOutput } from "../../classes/environment/workspaceDisplays.ts";
import { ANNOUNCE_PATH, RemoteDesktopHost } from "../classes/remoteDesktopHost.ts";
import { isOwnNetwork, onlineDevices } from "../classes/trustedNetwork.ts";

async function eventually<T>(read: () => Promise<T> | T, until: (value: T) => boolean): Promise<T> {
  const end = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (until(value)) return value;
    if (Date.now() > end) throw new Error(`still ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

Deno.test("only the user's own online devices are told", () => {
  const device = (UserID: number, Online: boolean, ip: string) => ({
    UserID,
    Online,
    TailscaleIPs: ["fd7a::1", ip],
  });
  assertEquals(
    onlineDevices({
      Self: { UserID: 1 },
      Peer: {
        a: device(1, true, "100.64.0.2"),
        b: device(1, false, "100.64.0.3"),
        c: device(2, true, "100.64.0.4"),
      },
    }),
    ["100.64.0.2"],
  );
  assertEquals(onlineDevices({}), []);
  assert(isOwnNetwork("192.168.1.2") && isOwnNetwork("100.64.0.2") && !isOwnNetwork("8.8.8.8"));
});

Deno.test({
  name: "a computer's screens are feeds while it is connected",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const calls: Array<{ type: string; payload: unknown }> = [];
    const host = new RemoteDesktopHost({
      hello: { machine: "test-pc", version: "1" },
      trusted: () => Promise.resolve(true),
      call: (_target, type, payload) => {
        calls.push({ type, payload });
        const region = { x: 0.5, y: 0, width: 0.5, height: 1 };
        if (type === "DESCRIBE") {
          return Promise.resolve({
            input: "desktopInput",
            screens: [{ index: 1, name: "DP-1", width: 800, height: 600, region }],
          });
        }
        if (type === "ACQUIRE_INSTANCE_FEED") {
          return Promise.resolve({ host: "127.0.0.1", port: 1, fingerprint: "aa" });
        }
        return Promise.resolve(true);
      },
    });
    const computer = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, host.handle);
    PostalService.actors.clear();
    const postal = new PostalService();
    const target = resolveActorId(
      await postal.add("../../petplay/remoteComputers.ts", import.meta.url),
    );
    const call = <T>(type: string, payload: unknown = null) =>
      postal.PostMessage({ target, type, payload }, true) as Promise<T>;
    const port = 47000 + Math.floor(Math.random() * 500);
    try {
      assertEquals(await call("SETUP", { webxr: null, port }), true);
      const announce = async (body: string, headers: HeadersInit = {}) => {
        const url = `http://127.0.0.1:${port}${ANNOUNCE_PATH}`;
        const response = await fetch(url, { method: "POST", body, headers });
        await response.body?.cancel();
        return response.status;
      };
      assertEquals(await announce("80@evil"), 400);
      assertEquals(await announce("1", { origin: "https://example.com" }), 403);
      assertEquals(await announce(String(computer.addr.port)), 204);
      const list = () => call<WorkspaceOutput[]>("LIST");
      const [output] = await eventually(list, (l) => l.length > 0);
      assertEquals(output.title, "Screen 2");
      assertEquals(output.household?.machine, "test-pc");
      assertEquals(output.overlayHostActor, undefined, "nothing runs before a display shows it");
      assertEquals(calls.map((c) => c.type), ["DESCRIBE"]);

      const shown = { desktop: output.id, display: "display-1" };
      await call("SHOW", shown);
      const [running] = await eventually(list, (l) => l[0]?.overlayHostActor != null);
      assertEquals(running.inputActor, target);
      const aim = await call<{ proof: string; region: unknown }>("INPUTTARGET", shown);
      assertEquals(aim.region, { x: 0.5, y: 0, width: 0.5, height: 1 });
      const event = { t: "pointer", x: 0.75, y: 0.5 };
      await call("GUARDED", { proof: aim.proof, type: "INPUT", payload: event });
      assertEquals(
        (await eventually(() => calls.find((c) => c.type === "INPUT"), (c) => c != null))!.payload,
        event,
      );
      await computer.shutdown();
      await eventually(list, (l) => l.length === 0);
    } finally {
      await postal.shutdownAll({ timeoutMs: 2000, bestEffort: true });
      await computer.shutdown().catch(() => {});
      PostalService.actors.clear();
    }
  },
});
