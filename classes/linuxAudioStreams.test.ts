import { assertEquals } from "@std/assert";
import { isShareableStream, planLinks, type PwObject } from "./linuxAudioStreams.ts";

const stream = (name: string, more: Record<string, unknown> = {}) => ({
  "media.class": "Stream/Output/Audio",
  "application.name": name,
  "node.name": name,
  ...more,
});

Deno.test("shares apps, never VRChat, PetPlay or a call", () => {
  assertEquals(isShareableStream(stream("Zen", { "application.process.binary": "zen" })), true);
  const wine = { "application.process.binary": "wine64-preloader" };
  assertEquals(isShareableStream(stream("VRChat.exe", wine)), false);
  assertEquals(isShareableStream(stream("deno")), false);
  const electron = { "application.process.binary": "electron" };
  assertEquals(isShareableStream(stream("vesktop", electron)), false);
  assertEquals(isShareableStream(stream("x", { "application.process.binary": "petplay-media" })), false);
});

Deno.test("never shares what replays other apps: VRChat would come through under another name", () => {
  // Vesktop's screen share, as seen with VRChat (node 115) running.
  const venmic = {
    "media.class": "Stream/Output/Audio",
    "node.name": "venmic-loopback-playback-115-251",
    "node.link-group": "loopback-28248-25",
  };
  assertEquals(isShareableStream(venmic), false);
  assertEquals(isShareableStream(stream("ee_soe_output_level")), false);
});

const node = (id: number, props: Record<string, unknown>): PwObject => ({
  id,
  type: "PipeWire:Interface:Node",
  info: { props },
});
const port = (id: number, of: number, direction: string, channel: string): PwObject => ({
  id,
  type: "PipeWire:Interface:Port",
  info: { direction, props: { "node.id": of, "audio.channel": channel } },
});
const link = (output: PwObject, input: PwObject): PwObject => ({
  id: 900 + output.id,
  type: "PipeWire:Interface:Link",
  info: {
    "output-port-id": output.id,
    "input-port-id": input.id,
    "output-node-id": Number(output.info?.props?.["node.id"]),
    "input-node-id": Number(input.info?.props?.["node.id"]),
  },
});

Deno.test("links apps once, and takes out a link that must not be there", () => {
  const left = port(11, 1, "input", "FL"), right = port(12, 1, "input", "FR");
  const zenLeft = port(21, 2, "output", "FL"), vrchat = port(31, 3, "output", "FL");
  const objects = [
    node(1, { "node.name": "share", "media.class": "Audio/Sink" }),
    node(2, stream("Zen")),
    node(3, stream("VRChat.exe")),
    node(4, stream("Beeper")),
    left,
    right,
    zenLeft,
    port(22, 2, "output", "FR"),
    vrchat,
    port(41, 4, "output", "MONO"),
    link(zenLeft, left),
    link(vrchat, left),
  ];
  assertEquals(planLinks(objects, "share"), {
    add: [
      { output: 22, input: 12, name: "Zen FR" },
      { output: 41, input: 11, name: "Beeper MONO" },
      { output: 41, input: 12, name: "Beeper MONO" },
    ],
    remove: [{ output: 31, input: 11 }],
  });
  assertEquals(planLinks(objects, "gone"), { add: [], remove: [] });
});
