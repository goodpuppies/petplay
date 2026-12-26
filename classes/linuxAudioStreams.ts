/**
 * Which PipeWire streams `rdp/classes/linuxAudioShare.ts` shares: every app's own sound, but never
 * VRChat's, PetPlay's or a voice app's (`voiceApps.ts`), under any name.
 *
 * Names alone don't settle that. Loopbacks and effect chains play other apps' sound again under
 * names of their own (Vesktop's screen share makes one `venmic-loopback-playback-…` per app,
 * VRChat included), so nothing that replays is shared; the apps behind it are taken directly.
 */
import { isVoiceApp } from "./voiceApps.ts";

/** VRChat (under Proton, `VRChat.exe` run by `wine64-preloader`), PetPlay and its players. */
const EXCLUDED = /vrchat|petplay|^deno$/i;
/** Replays every app, without PipeWire's `node.link-group`. */
const EFFECTS = /easyeffects|^ee_/i;

export type PwObject = {
  id: number;
  type: string;
  info?: {
    props?: Record<string, unknown>;
    direction?: string;
    "output-port-id"?: number;
    "input-port-id"?: number;
    "output-node-id"?: number;
    "input-node-id"?: number;
  } | null;
};

export function isShareableStream(node: Record<string, unknown>): boolean {
  if (node["media.class"] !== "Stream/Output/Audio") return false;
  // Set on both ends of a loopback or filter chain, never on an app's own stream.
  if (node["node.link-group"] != null) return false;
  const names = [
    node["application.name"],
    node["application.id"],
    node["node.name"],
    node["application.process.binary"],
  ].filter((name): name is string => typeof name === "string");
  return !names.some((name) => EXCLUDED.test(name) || EFFECTS.test(name) || isVoiceApp(name));
}

export type PortLink = { output: number; input: number; name: string };

/** The links to make into the sink named `sink`, and the ones that must not be there. */
export function planLinks(
  objects: PwObject[],
  sink: string,
): { add: PortLink[]; remove: { output: number; input: number }[] } {
  const nodes = new Map<number, Record<string, unknown>>();
  for (const o of objects) {
    if (o.type === "PipeWire:Interface:Node") nodes.set(o.id, o.info?.props ?? {});
  }
  const sinkNode = [...nodes].find(([, p]) => p["node.name"] === sink)?.[0];
  if (sinkNode === undefined) return { add: [], remove: [] };

  const ports = objects.filter((o) => o.type === "PipeWire:Interface:Port");
  const inputs = new Map<string, number>();
  for (const port of ports) {
    const p = port.info?.props ?? {};
    if (p["node.id"] === sinkNode && port.info?.direction === "input") {
      inputs.set(String(p["audio.channel"]), port.id);
    }
  }

  const existing = new Set<string>();
  const remove: { output: number; input: number }[] = [];
  for (const o of objects) {
    if (o.type !== "PipeWire:Interface:Link" || !o.info) continue;
    const output = o.info["output-port-id"], input = o.info["input-port-id"];
    if (output === undefined || input === undefined) continue;
    existing.add(`${output}>${input}`);
    if (o.info["input-node-id"] !== sinkNode) continue;
    const from = nodes.get(o.info["output-node-id"] ?? -1);
    if (from && !isShareableStream(from)) remove.push({ output, input });
  }

  const add: PortLink[] = [];
  for (const port of ports) {
    if (port.info?.direction !== "output") continue;
    const p = port.info.props ?? {};
    const node = nodes.get(Number(p["node.id"]));
    if (!node || !isShareableStream(node)) continue;
    const channel = String(p["audio.channel"]);
    // A mono stream goes to both sides.
    const targets = channel === "FL" || channel === "FR"
      ? [inputs.get(channel)]
      : [inputs.get("FL"), inputs.get("FR")];
    for (const input of targets) {
      if (input === undefined || existing.has(`${port.id}>${input}`)) continue;
      const app = node["application.name"] ?? node["node.name"];
      add.push({ output: port.id, input, name: `${app} ${channel}` });
    }
  }
  return { add, remove };
}
