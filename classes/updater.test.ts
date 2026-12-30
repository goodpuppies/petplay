import { assertEquals } from "@std/assert";
import { BASE_TESTS_VERSION, type BaseTestsMark, formatBuildMetadata } from "./branchBuild.ts";
import { GitHubClient } from "./githubApi.ts";
import {
  branchCandidates,
  buildChannel,
  checkForUpdate,
  type GitHubRelease,
  latestOnChannel,
  listChannels,
  releaseAssetName,
  releaseRepo,
} from "./updater.ts";

const repo = releaseRepo();
const asset = (name: string) => ({ name, browser_download_url: "u", size: 1 });
const target = Deno.build.target;
const passed: BaseTestsMark = { version: BASE_TESTS_VERSION, targets: [target] };
const release = (
  tag: string,
  branch?: string,
  base: BaseTestsMark | undefined = passed,
  published?: string,
): GitHubRelease => ({
  tag_name: tag,
  html_url: "",
  published_at: published,
  body: branch ? formatBuildMetadata({ branch, commit: "a".repeat(40), base }) : "",
  assets: [asset(releaseAssetName() ?? "petplay"), asset("SHA256SUMS")],
});

/** GitHub with `releases` in the main repo; `failing` answers 500. */
function github(releases: GitHubRelease[], failing?: string) {
  const asked: string[] = [];
  const fetchImpl = ((input: string) => {
    const url = new URL(input);
    asked.push(url.pathname.split("/").at(-1)! + url.search);
    if (failing && input.includes(failing)) {
      return Promise.resolve(new Response("", { status: 500 }));
    }
    if (url.pathname.endsWith("/latest")) return Promise.resolve(Response.json(release("v1.0.0")));
    if (url.pathname.endsWith("/forks")) return Promise.resolve(Response.json([]));
    const page = Number(url.searchParams.get("page") ?? 1);
    return Promise.resolve(Response.json(releases.slice((page - 1) * 100, page * 100)));
  }) as typeof fetch;
  return { asked, client: new GitHubClient({ fetchImpl, cachePath: null, token: null }) };
}

const filler = (count: number) => Array.from({ length: count }, (_, i) => release(`v0.0.${i}`));

Deno.test("a branch build past the first hundred releases is found", async () => {
  const { asked, client } = github([
    release("build-main-a", "main"),
    ...filler(150),
    release("build-voice-typing-a", "voice-typing"),
  ]);
  const { channels, warnings } = await listChannels({ client });
  assertEquals(channels.map((c) => c.channel), ["stable", `${repo}#main`, `${repo}#voice-typing`]);
  assertEquals(warnings, []);
  assertEquals(asked.filter((path) => path.startsWith("releases")), [
    "releases?per_page=100",
    "releases?per_page=100&page=2",
  ]);
  assertEquals((await latestOnChannel(`${repo}#voice-typing`, client))?.branch, "voice-typing");
});

Deno.test("no more pages are asked for than needed", async () => {
  const few = github([release("build-main-a", "main"), ...filler(98)]);
  assertEquals(await latestOnChannel(`${repo}#gone`, few.client), null);
  assertEquals(few.asked.length, 1);
  const many = github([release("build-main-a", "main"), ...filler(300)]);
  assertEquals((await latestOnChannel(`${repo}#main`, many.client))?.branch, "main");
  assertEquals(many.asked.length, 1);
});

Deno.test("a page that fails leaves the builds of the pages before it", async () => {
  const { client } = github([release("build-main-a", "main"), ...filler(150)], "&page=2");
  const { channels, warnings } = await listChannels({ client });
  assertEquals(channels.map((c) => c.channel), ["stable", `${repo}#main`]);
  assertEquals(warnings.length, 1);
});

const old: BaseTestsMark = { version: BASE_TESTS_VERSION - 1, targets: [target] };
const newer: BaseTestsMark = { version: BASE_TESTS_VERSION + 1, targets: [target] };
const elsewhere: BaseTestsMark = { version: BASE_TESTS_VERSION, targets: ["other-target"] };
/** Without a mark; `undefined` would be the default. */
const unmarked = { version: 0, targets: [] };

Deno.test("only builds that passed these base tests on this platform count as tested", () => {
  const marks = { unmarked, old, elsewhere, passed, newer };
  const builds = branchCandidates(
    repo,
    Object.entries(marks).map(([name, mark]) => release(`build-${name}`, name, mark)),
    releaseAssetName()!,
  );
  assertEquals(Object.fromEntries(builds.map((b) => [b.branch, b.tested])), {
    unmarked: false,
    old: false,
    elsewhere: false,
    passed: true,
    newer: true,
  });
  // As builds from before the mark have it: not at all, or something else there.
  for (const base of ["", ',"base":true', ',"base":{"version":"9"}']) {
    const body = `<!-- petplay-build {"branch":"b","commit":"c"${base}} -->`;
    const [build] = branchCandidates(repo, [{ ...release("build-b"), body }], releaseAssetName()!);
    assertEquals(build?.tested, false);
  }
});

const mixed = [
  release("build-b-3", "b", unmarked, "2026-12-03T00:00:00Z"),
  release("build-b-2", "b", passed, "2026-12-02T00:00:00Z"),
  release("build-b-1", "b", passed, "2026-12-01T00:00:00Z"),
  release("build-c-1", "c", old, "2026-12-01T00:00:00Z"),
];

Deno.test("a branch offers its newest tested build, and untested ones only when asked", async () => {
  const { client } = github(mixed);
  const tag = async (branch: string, allowUntested = false) =>
    (await latestOnChannel(`${repo}#${branch}`, client, { allowUntested }))?.tag;
  assertEquals(await tag("b"), "build-b-2");
  assertEquals(await tag("b", true), "build-b-3");
  const { channels } = await listChannels({ client });
  assertEquals(channels.map((c) => [c.tag, c.tested]), [
    ["v1.0.0", true],
    ["build-b-2", true],
    ["build-c-1", false],
  ]);
});

Deno.test("a tested build is found behind a hundred newer untested ones", async () => {
  const { client } = github([
    release("build-b-2", "b", unmarked, "2026-12-02T00:00:00Z"),
    ...filler(120),
    release("build-b-1", "b", passed, "2026-12-01T00:00:00Z"),
  ]);
  assertEquals((await latestOnChannel(`${repo}#b`, client))?.tag, "build-b-1");
});

const running = (branch: string | null, built: string) => ({
  version: branch ? "v0.9.0-1-gbbbbbbb" : "v0.9.0",
  commit: "b".repeat(40),
  built,
  mode: "production",
  channel: branch ? `${repo}#${branch}` : "stable",
});

Deno.test("no update to an untested build, and it says why", async () => {
  const { client } = github(mixed);
  const check = (channel: string, allowUntested = false) =>
    checkForUpdate({ channel, client, allowUntested, build: running("c", "2026-11-01T00:00:00Z") });
  const { candidate, status, canApply, reason } = await check(`${repo}#c`);
  assertEquals([candidate, status, canApply], [null, "unavailable", false]);
  assertEquals(reason, "no build of c has passed the basic tests");
  assertEquals((await check(`${repo}#c`, true)).candidate?.tag, "build-c-1");
  assertEquals((await check(`${repo}#b`)).status, "switch");
});

Deno.test("an older tested build is offered, not installed by itself", async () => {
  const { client } = github(mixed);
  const status = async (built: string) =>
    (await checkForUpdate({ channel: `${repo}#b`, client, build: running("b", built) })).status;
  assertEquals(await status("2026-12-01T12:00:00Z"), "update");
  assertEquals(await status("2026-12-03T00:00:00Z"), "switch");
});

Deno.test("stable needs no mark", async () => {
  const { client } = github([]);
  const { channels } = await listChannels({ client });
  assertEquals(channels.map((c) => [c.channel, c.tested]), [["stable", true]]);
  const build = running(null, "2026-12-01T00:00:00Z");
  assertEquals(buildChannel(build), "stable");
  assertEquals((await checkForUpdate({ client, build })).status, "update");
});
