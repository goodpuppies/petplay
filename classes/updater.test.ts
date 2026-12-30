import { assertEquals } from "@std/assert";
import { formatBuildMetadata } from "./branchBuild.ts";
import { GitHubClient } from "./githubApi.ts";
import {
  type GitHubRelease,
  latestOnChannel,
  listChannels,
  releaseAssetName,
  releaseRepo,
} from "./updater.ts";

const repo = releaseRepo();
const asset = (name: string) => ({ name, browser_download_url: "u", size: 1 });
const release = (tag: string, branch?: string): GitHubRelease => ({
  tag_name: tag,
  html_url: "",
  body: branch ? formatBuildMetadata({ branch, commit: "a".repeat(40) }) : "",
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
