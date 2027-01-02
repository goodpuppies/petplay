/**
 * Chooses between SteamVR and an OpenXR runtime (WiVRn, Monado) when PetPlay starts on Linux.
 *
 * On a machine without SteamVR the OpenVR library is usually xrizer or OpenComposite: games run on
 * those, but they have no overlays, so PetPlay has to talk to the OpenXR runtime itself.
 */
import { join } from "@std/path";
import { activeOpenXrRuntime, isSteamVrOpenXr } from "./openXrRuntimeManifest.ts";
import {
  DEFAULT_STEAMVR_PROCESS_NAMES,
  OPENVR_ATTACH_ONLY_ARG,
  steamVrRunning,
} from "./steamVrProcess.ts";

export type XrRuntimeFacts = {
  args: readonly string[];
  os: string;
  /** The folder OpenVR programs load their runtime from, null when none is registered. */
  openVrRuntime: string | null;
  /** Whether that folder is SteamVR itself, not a stand-in for it. */
  openVrIsSteamVr: boolean;
  steamVrRunning: boolean;
  openXrServerRunning: boolean;
  /** Name of the active OpenXR runtime, when it is not SteamVR's own. */
  openXrRuntime: string | null;
};

export type XrRuntimeChoice = { runtime: "steamvr" | "openxr"; reason: string };

function flag(args: readonly string[], name: string): boolean | null {
  const raw = args.find((arg) => arg === name || arg.startsWith(`${name}=`));
  if (raw == null) return null;
  return !["0", "false", "off", "no"].includes(raw.split("=", 2)[1]?.trim().toLowerCase() ?? "");
}

export function chooseXrRuntime(facts: XrRuntimeFacts): XrRuntimeChoice {
  const { args } = facts;
  if (flag(args, "--openxr") === true) return { runtime: "openxr", reason: "--openxr" };
  if (flag(args, "--openxr") === false) return { runtime: "steamvr", reason: "--openxr is off" };
  if (flag(args, "--steamvr") === true) return { runtime: "steamvr", reason: "--steamvr" };
  if (args.includes(OPENVR_ATTACH_ONLY_ARG)) {
    return { runtime: "steamvr", reason: OPENVR_ATTACH_ONLY_ARG };
  }
  if (facts.os !== "linux") return { runtime: "steamvr", reason: "the default" };
  // Before the running check: whatever runs, the OpenVR library would load this stand-in.
  if (facts.openVrRuntime != null && !facts.openVrIsSteamVr) {
    return {
      runtime: "openxr",
      reason: `OpenVR is ${facts.openVrRuntime}, which has no SteamVR overlays`,
    };
  }
  if (facts.steamVrRunning) return { runtime: "steamvr", reason: "SteamVR is running" };
  // Both: WiVRn's server may idle in the background, but it is the active runtime only while a
  // headset is connected.
  if (facts.openXrServerRunning && facts.openXrRuntime != null) {
    return { runtime: "openxr", reason: `${facts.openXrRuntime} is running` };
  }
  if (facts.openVrRuntime == null && facts.openXrRuntime != null) {
    return {
      runtime: "openxr",
      reason: `SteamVR is not installed and ${facts.openXrRuntime} is the OpenXR runtime`,
    };
  }
  return { runtime: "steamvr", reason: "the default" };
}

/** NixOS runs programs through `.name-wrapped`, which is then the process name. */
const OPENXR_SERVERS = ["wivrn-server", "monado-service"].flatMap((name) => [
  name,
  `.${name}-wrapped`,
]);

function isFile(path: string): boolean {
  try {
    return Deno.statSync(path).isFile;
  } catch {
    return false;
  }
}

/** SteamVR's folder for programs of `arch`, which is where OpenVR looks for the client library. */
const steamVrBin = (arch: string) => arch === "aarch64" ? "linuxarm64" : "linux64";

/** The runtime folder OpenVR would load: `VR_OVERRIDE`, or the first usable registered one. */
export function openVrRuntimeDir(
  arch: string = Deno.build.arch,
  env: (name: string) => string | undefined = Deno.env.get,
): string | null {
  const hasClient = (dir: string) => isFile(join(dir, "bin", steamVrBin(arch), "vrclient.so"));
  const override = env("VR_OVERRIDE");
  if (override && hasClient(override)) return override;
  const home = env("HOME") ?? "";
  const config = env("XDG_CONFIG_HOME") || join(home, ".config");
  try {
    const { runtime } = JSON.parse(
      Deno.readTextFileSync(join(config, "openvr", "openvrpaths.vrpath")),
    ) as { runtime?: unknown };
    if (!Array.isArray(runtime)) return null;
    return runtime.find((dir): dir is string => typeof dir === "string" && hasClient(dir)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether a runtime folder is SteamVR: xrizer and OpenComposite have a client but no server. The
 * server's architecture may differ from the client's: Steam Frame has an ARM64 server and also
 * an x86-64 client, for games it emulates.
 */
export function isSteamVrDir(dir: string): boolean {
  return ["linux64", "linuxarm64"].some((bin) => isFile(join(dir, "bin", bin, "vrserver")));
}

export function detectXrRuntime(args: readonly string[] = Deno.args): XrRuntimeChoice {
  const linux = Deno.build.os === "linux";
  const openVrRuntime = linux ? openVrRuntimeDir() : null;
  const openXr = linux ? activeOpenXrRuntime() : null;
  return chooseXrRuntime({
    args,
    os: Deno.build.os,
    openVrRuntime,
    openVrIsSteamVr: openVrRuntime != null && isSteamVrDir(openVrRuntime),
    steamVrRunning: linux && steamVrRunning(DEFAULT_STEAMVR_PROCESS_NAMES),
    openXrServerRunning: linux && steamVrRunning(OPENXR_SERVERS),
    openXrRuntime: openXr && !isSteamVrOpenXr(openXr) ? openXr.name ?? openXr.library : null,
  });
}
