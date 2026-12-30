import { assertEquals } from "@std/assert";
import type { BuildCandidate } from "../../updater.ts";
import {
  buildDetails,
  channelEntries,
  hiddenChannels,
  mergeListing,
  searchChannels,
} from "./updateChannels.ts";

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
  tested: true,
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

Deno.test("channels: a branch without a tested build is hidden, unless it is the current one", () => {
  const untested = { tested: false };
  const some = [
    build("stable"),
    build(`${MAIN}#android`, untested),
    build(`${MAIN}#main`),
    build("Friend/petplay#main", untested),
  ];
  const ids = (current: string) => channelEntries(some, current, MAIN).map((e) => e.id);
  const hidden = (current: string, query = "") => hiddenChannels(some, current, query, MAIN);
  assertEquals(ids("stable"), ["stable", `${MAIN}#main`]);
  assertEquals(hidden("stable"), ["android", "Friend/petplay#main"]);
  assertEquals(hidden("stable", "andr"), ["android"]);
  assertEquals(ids(`${MAIN}#android`), ["stable", `${MAIN}#android`, `${MAIN}#main`]);
  assertEquals(hidden(`${MAIN}#android`), ["Friend/petplay#main"]);
  const current = channelEntries(some, `${MAIN}#android`, MAIN)[1]!;
  assertEquals([current.untested, current.build, current.current], [true, null, true]);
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
