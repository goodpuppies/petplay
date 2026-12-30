/**
 * `petplay --remote-desktop`: offers this computer's screens, windows and sound to the user's other
 * devices, and takes their mouse and keyboard. No VR, no scene and no window; nothing is captured
 * until someone watches. The protocol is in `rdp/classes/remoteDesktopHost.ts`, who may connect in
 * `rdp/classes/trustedNetwork.ts`. No server on the internet is involved.
 */
import {
  ANNOUNCE_PATH,
  ANNOUNCE_PORT,
  REMOTE_DESKTOP_PORT,
  RemoteDesktopHost,
} from "../rdp/classes/remoteDesktopHost.ts";
import { hostAddress, isTrusted, tailscaleDevices } from "../rdp/classes/trustedNetwork.ts";

export const REMOTE_DESKTOP_FLAG = "--remote-desktop";
/** The encoders' ports start here: apart from a PetPlay in VR (4460) running at the same time. */
const MEDIA_PORT = 4570;
/** Tailscale may come up after this does, and addresses change. */
const ADDRESS_CHECK_MS = 10_000;
const ANNOUNCE_TIMEOUT_MS = 3000;

export type RemoteDesktopOptions = {
  address: string | null;
  port: number;
  mediaPort: number;
  /** Tell only this device, not every one on Tailscale. */
  announceTo: string | null;
};

/** `null` unless the arguments ask for it. */
export function parseRemoteDesktopArgs(args: readonly string[]): RemoteDesktopOptions | null {
  if (!args.includes(REMOTE_DESKTOP_FLAG)) return null;
  const value = (name: string) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
  const port = (name: string, otherwise: number) => {
    const given = value(name);
    const number = given == null ? otherwise : Number(given);
    if (!Number.isInteger(number) || number < 1 || number > 65535) {
      throw new Error(`${name} must be a port number: ${given}`);
    }
    return number;
  };
  return {
    address: value("--address") ?? null,
    port: port("--port", REMOTE_DESKTOP_PORT),
    mediaPort: port("--media-port", MEDIA_PORT),
    announceTo: value("--announce-to") ?? null,
  };
}

/** Runs until Ctrl-C or SIGTERM. */
export async function runRemoteDesktop(options: RemoteDesktopOptions): Promise<number> {
  const { PostalService, resolveActorId } = await import("../submodules/stageforge/mod.ts");
  const { getBuildInfo } = await import("./buildInfo.ts");
  const postal = new PostalService();
  PostalService.performanceLoggingActive = false;
  const actors = {
    input: resolveActorId(await postal.add("../rdp/desktopInput.ts", import.meta.url)),
    source: resolveActorId(await postal.add("../rdp/desktopSource.ts", import.meta.url)),
  };
  const call = (target: keyof typeof actors, type: string, payload: unknown = null) =>
    postal.PostMessage({ target: actors[target], type, payload }, true);
  await call("source", "SETINPUT", actors.input);

  let address = "";
  let server: Deno.HttpServer<Deno.NetAddr> | null = null;
  const host = new RemoteDesktopHost({
    hello: { machine: Deno.hostname(), version: getBuildInfo().version },
    call,
    trusted: (remote) => isTrusted(remote, address),
    log: (text) => console.log(`[remote desktop] ${text}`),
  });
  let waiting = "";
  /** Listens on this computer's address, and moves when it changes and nobody is connected. */
  const listen = async () => {
    try {
      const next = options.address ?? await hostAddress();
      if (server && (next === address || !next || host.viewers > 0)) return;
      if (!next) throw new Error("no Tailscale or local network address yet");
      await server?.shutdown();
      server = null;
      await call("source", "CONFIGURE", { host: next, port: options.mediaPort });
      address = next;
      server = Deno.serve({ hostname: next, port: options.port, onListen: () => {} }, host.handle);
      waiting = "";
      console.log(`[remote desktop] ${Deno.hostname()} can be reached at ${next}:${options.port}`);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (why !== waiting) console.log(`[remote desktop] waiting: ${why}`);
      waiting = why;
    }
  };
  /**
   * Tells the user's other devices that this computer is here. A phone's apps cannot list the
   * devices on Tailscale, so the computer looks for the phone.
   */
  const announce = async () => {
    if (!server) return;
    const devices = options.announceTo ? [options.announceTo] : await tailscaleDevices();
    await Promise.all(
      devices.filter((device) => !host.watchedFrom(device)).map(async (device) => {
        try {
          const response = await fetch(`http://${device}:${ANNOUNCE_PORT}${ANNOUNCE_PATH}`, {
            method: "POST",
            body: String(options.port),
            signal: AbortSignal.timeout(ANNOUNCE_TIMEOUT_MS),
          });
          await response.body?.cancel();
        } catch { /* no PetPlay there */ }
      }),
    );
  };
  const tick = async () => {
    await listen();
    await announce();
  };
  void tick();
  const timer = setInterval(() => void tick(), ADDRESS_CHECK_MS);

  return await new Promise<number>((resolve) => {
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      clearInterval(timer);
      await postal.shutdownAll({ reason: "process-exit", timeoutMs: 3000, bestEffort: true });
      resolve(0);
    };
    Deno.addSignalListener("SIGINT", () => void stop());
    Deno.addSignalListener(
      Deno.build.os === "windows" ? "SIGBREAK" : "SIGTERM",
      () => void stop(),
    );
  });
}
