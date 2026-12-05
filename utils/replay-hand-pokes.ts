#!/usr/bin/env -S deno run --allow-read
/** Replay recorded contact opportunities through production poke scoring (no future frames).
 * deno run --allow-read utils/replay-hand-pokes.ts --grab=FILE.jsonl --poke=FILE.jsonl
 * Keeps recorded grab recognition and intersections fixed; this is an open-loop proxy, not a
 * re-simulation of UI clicks, target movement, pointer arbitration, or user intent per movement.
 */
import { computePokeConfidence, type HandFrameFeatures, PokeApproachTracker } from "../classes/xrHandGestures.ts";

type Counts = { contacts: number; blocked: number; cancelled: number; completed: number };
const empty = (): Counts => ({ contacts: 0, blocked: 0, cancelled: 0, completed: 0 });
type ReplayState = {
  history: HandFrameFeatures[]; approach: PokeApproachTracker; down: boolean;
  allowed: boolean[]; counts: Counts[];
};

async function* lines(path: string): AsyncGenerator<string> {
  const file = await Deno.open(path);
  let pending = "";
  for await (const chunk of file.readable.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    let end: number;
    while ((end = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (line.trim()) yield line;
    }
  }
  if (pending.trim()) yield pending;
}

async function replay(path: string) {
  const states: Record<string, ReplayState> = {};
  let frames = 0;
  for await (const line of lines(path)) {
    const row = JSON.parse(line);
    if (row.type !== "frame") continue;
    frames++;
    for (const [side, value] of Object.entries(row.hands ?? {})) {
      const hand = value as {
        joints: number[] | null;
        snapshot: { valid: boolean; features: HandFrameFeatures; snapGrab: { active: boolean } } | null;
        pointers: { id: number; type: string; enabled: boolean; buttons: number[] }[];
      };
      if (!hand.snapshot?.valid || !hand.joints) continue;
      const s = states[side] ??= {
        history: [], approach: new PokeApproachTracker(), down: false,
        allowed: [false, false, false], counts: [empty(), empty(), empty()],
      };
      const f = hand.snapshot.features;
      const previous = s.history.reduce<HandFrameFeatures | null>((best, sample) =>
        best == null || Math.abs(sample.timestampMs - (f.timestampMs - 50)) <
            Math.abs(best.timestampMs - (f.timestampMs - 50)) ? sample : best, null);
      const orientation = s.approach.update(new Float32Array(hand.joints), f);
      const scores = [0, orientation, orientation].map((evidence) =>
        computePokeConfidence(f, previous, hand.snapshot!.snapGrab.active, evidence)
      );
      s.history.push(f);
      if (s.history.length > 32) s.history.shift();
      // Old hot-reloaded pointer instances can remain in the diagnostic global map.
      const poker = hand.pointers.filter((p) => p.type === "poker")
        .reduce<typeof hand.pointers[number] | null>((best, p) => !best || p.id > best.id ? p : best, null);
      const down = Boolean(poker?.enabled && poker.buttons.length);
      for (let variant = 0; variant < 3; variant++) {
        const counts = s.counts[variant]!;
        const score = scores[variant]!;
        if (down && !s.down) {
          counts.contacts++;
          s.allowed[variant] = score >= 0.5;
          if (!s.allowed[variant]) counts.blocked++;
        } else if (s.allowed[variant] &&
          ((down && score < 0.35) || (variant === 2 && score < 0.35))) {
          counts.cancelled++;
          s.allowed[variant] = false;
        } else if (!down && s.down && s.allowed[variant]) {
          counts.completed++;
          s.allowed[variant] = false;
        }
      }
      s.down = down;
    }
  }
  const variants = ["withoutOrientation", "withOrientation", "withdrawalTimingProxy"] as const;
  return {
    path, frames,
    withdrawalCaveat: "Timing proxy uses recorded release edges; target transforms needed to replay the production outward-plane check were not recorded. No press is emitted before completion in this variant.",
    variants: Object.fromEntries(variants.map((name, i) => {
      const byHand = Object.fromEntries(Object.entries(states).map(([side, s]) => [side, s.counts[i]]));
      const total = empty();
      for (const s of Object.values(states)) {
        for (const key of Object.keys(total) as (keyof Counts)[]) total[key] += s.counts[i]![key];
      }
      return [name, { total, byHand }];
    })),
  };
}

if (import.meta.main) {
  const results: Record<string, unknown> = {};
  for (const arg of Deno.args) {
    const match = /^--(grab|poke)=(.+)$/.exec(arg);
    if (!match) throw new Error("Usage: --grab=FILE.jsonl --poke=FILE.jsonl");
    results[match[1]!] = await replay(match[2]!);
  }
  if (!Object.keys(results).length) throw new Error("Supply --grab and/or --poke recordings");
  console.log(JSON.stringify({ kind: "causal-open-loop-contact-replay", results }, null, 2));
}
