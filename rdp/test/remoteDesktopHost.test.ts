import { assertEquals } from "@std/assert";
import { REMOTE_DESKTOP_PATH, RemoteDesktopHost } from "../classes/remoteDesktopHost.ts";
import { isTrusted, localNetworks } from "../classes/trustedNetwork.ts";
import { parseRemoteDesktopArgs } from "../../classes/remoteDesktop.ts";

const lan = [
  { name: "docker0", family: "IPv4" as const, address: "172.17.0.1", netmask: "255.255.0.0" },
  { name: "enp5s0", family: "IPv4" as const, address: "192.168.1.10", netmask: "255.255.255.0" },
];

Deno.test("the network decides who is trusted", async () => {
  const users: Record<string, number> = { "100.64.0.1": 7, "100.64.0.2": 7, "100.64.0.3": 8 };
  const user = (address: string) => Promise.resolve(users[address] ?? null);
  const trusted = (remote: string, local: string) => isTrusted(remote, local, lan, user);
  assertEquals(await trusted("127.0.0.1", "127.0.0.1"), true);
  assertEquals(await trusted("100.64.0.2", "100.64.0.1"), true);
  assertEquals(await trusted("100.64.0.3", "100.64.0.1"), false, "another Tailscale user");
  assertEquals(await trusted("192.168.1.20", "100.64.0.1"), false, "not over Tailscale");
  assertEquals(await trusted("192.168.1.20", "192.168.1.10"), true);
  assertEquals(await trusted("192.168.2.20", "192.168.1.10"), false, "another network");
  assertEquals(await trusted("172.17.0.5", "172.17.0.1"), false, "a container");
  assertEquals(await trusted("8.8.8.8", "192.168.1.10"), false);
  assertEquals(await trusted("", "192.168.1.10"), false);
  assertEquals(localNetworks(lan).map((i) => i.name), ["enp5s0"]);
});

Deno.test("--remote-desktop arguments", () => {
  assertEquals(parseRemoteDesktopArgs(["--novr"]), null);
  assertEquals(
    parseRemoteDesktopArgs(["--remote-desktop", "--address=127.0.0.1", "--port=5000"]),
    { address: "127.0.0.1", port: 5000, mediaPort: 4570, announceTo: null },
  );
});

Deno.test("a viewer gets what it asks for, and what it started ends with it", async () => {
  const calls: string[] = [];
  let trusted = true;
  let left = Promise.withResolvers<void>();
  const host = new RemoteDesktopHost({
    hello: { machine: "pc", version: "1" },
    trusted: () => Promise.resolve(trusted),
    call: (target, type, payload) => {
      const { lease, request } = (payload ?? {}) as { lease?: string; request?: unknown };
      calls.push(`${target} ${type}${request ? ` ${JSON.stringify(request)}` : ""}`);
      if (type === "STOPAUDIO") left.resolve();
      return Promise.resolve(lease && request ? { port: 1 } : type);
    },
  });
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, host.handle);
  const url = `127.0.0.1:${server.addr.port}${REMOTE_DESKTOP_PATH}`;
  const status = async (init?: RequestInit) => {
    const response = await fetch(`http://${url}`, init);
    await response.body?.cancel();
    return response.status;
  };
  assertEquals(await status(), 200);
  assertEquals(await status({ headers: { origin: "https://example.com" } }), 403);
  trusted = false;
  assertEquals(await status(), 403);
  trusted = true;

  const socket = new WebSocket(`ws://${url}`);
  const inbox: Array<(value: unknown) => void> = [];
  const next = () => new Promise<unknown>((resolve) => inbox.push(resolve));
  socket.onmessage = (event) => inbox.shift()?.(JSON.parse(event.data));
  assertEquals(await next(), { hello: { machine: "pc", version: "1" } });
  const ask = (type: string, payload?: unknown) => {
    socket.send(JSON.stringify({ id: 1, type, payload }));
    return next();
  };
  assertEquals(await ask("DESCRIBE"), { id: 1, result: "DESCRIBE" });
  assertEquals(await ask("START", { monitor: 1, host: "0.0.0.0", port: 1 }), {
    id: 1,
    result: { port: 1 },
  });
  assertEquals(await ask("AUDIO"), { id: 1, result: "AUDIO" });
  assertEquals(await ask("INPUT", { t: "key" }), { id: 1, result: "INPUT" });
  for (const type of ["CONFIGURE", "SETHOUSEHOLD", "EVALJS", "constructor", "toString"]) {
    assertEquals(await ask(type), { id: 1, error: `Unknown request: ${type}` });
  }
  calls.length = 0;
  left = Promise.withResolvers<void>();
  const closed = new Promise((resolve) => socket.onclose = resolve);
  socket.close();
  await Promise.all([left.promise, closed]);
  assertEquals(calls, ["input RELEASEALL", "source RELEASE_INSTANCE_FEED", "source STOPAUDIO"]);
  assertEquals(host.viewers, 0);
  await server.shutdown();
});
