import { assertEquals } from "@std/assert";
import type { BuildCandidate } from "../../updater.ts";
import { buildDetails, channelEntries, mergeListing, searchChannels } from "./updateChannels.ts";

const MAIN = "goodpuppies/petplay";
const build = (channel: string, more: Partial<BuildCandidate> = {}): BuildCandidate => ({
  channel,
  repo: channel.split("#")[0]!,
  branch: channel.split("#")[1] ?? null,
  tag: "t",
  version: "v0.0.89-5-gabc1234",
  commit: "abc1234def",
  publishedAt: null,
  releaseUrl: "",
  runUrl: null,
  binary: { name: "petplay", browser_download_url: "", size: 1 },
  chunks: null,
  sums: { name: "SHA256SUMS", browser_download_url: "", size: 1 },
  ...more,
});
const listed = [
  build(`${MAIN}#domain-names`),
  build(`${MAIN}#maintenance`),
  build(`${MAIN}#main`),
  build("stable"),
  build("Friend/petplay#Voice-Typing"),
];
const entries = channelEntries(listed, `${MAIN}#main`, MAIN);
const found = (query: string) => searchChannels(entries, query, MAIN).map((e) => e.name);

Deno.test("channels: stable, the current one, then the rest as listed", () => {
  assertEquals(entries.map((e) => [e.name, e.repo, e.current]), [
    ["stable", null, false],
    ["main", null, true],
    ["domain-names", null, false],
    ["maintenance", null, false],
    ["Voice-Typing", "Friend/petplay", false],
  ]);
});

Deno.test("channels: stable and the current one are there without a build", () => {
  const names = (current: string) => channelEntries([], current, MAIN).map((e) => [e.id, e.build]);
  assertEquals(names("stable"), [["stable", null]]);
  assertEquals(names(`${MAIN}#gone`), [["stable", null], [`${MAIN}#gone`, null]]);
});

Deno.test("channel search: branch and repo in any case, those named like it first", () => {
  assertEquals(found(" "), entries.map((e) => e.name));
  assertEquals(found("MAIN"), ["main", "maintenance", "domain-names"]);
  assertEquals(found("friend"), ["Voice-Typing"]);
  assertEquals(found("typing petplay"), ["Voice-Typing"]);
  assertEquals(found("friend/petplay#voice"), ["Voice-Typing"]);
  assertEquals(found("goodpuppies").length, 4);
  assertEquals(found("zzz"), []);
});

Deno.test("build details name the commit once", () => {
  assertEquals(buildDetails(build("stable")), "v0.0.89-5-gabc1234");
  assertEquals(buildDetails(build("stable", { version: "dev" })), "dev · abc1234");
});

Deno.test("an incomplete listing keeps the builds it could not read", () => {
  const before = [build("a/b#one", { tag: "old" }), build("a/b#two")];
  const channels = [build("a/b#one", { tag: "new" })];
  const tags = (warnings: string[]) =>
    mergeListing(before, { channels, warnings }).map((b) => [b.channel, b.tag]);
  assertEquals(tags([]), [["a/b#one", "new"]]);
  assertEquals(tags(["a/b: down"]), [["a/b#one", "new"], ["a/b#two", "t"]]);
});
