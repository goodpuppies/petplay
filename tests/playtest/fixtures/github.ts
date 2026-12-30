/** Stands in for GitHub's releases in the worker it is installed in: two repos with branch builds. */
import { BASE_TESTS_VERSION, formatBuildMetadata } from "../../../classes/branchBuild.ts";
import { releaseAssetName, releaseRepo } from "../../../classes/updater.ts";

const LONG_BRANCH =
  "contributor/rewrite-the-overlay-renderer-so-that-every-window-has-its-own-compositor-layer-part-2";

export function fakeGitHub() {
  const real = globalThis.fetch;
  const asset = (name: string) => ({ name, browser_download_url: "https://invalid/", size: 1 });
  /** Branches whose builds did not pass the base tests. */
  const untested = ["android", "old-idea"];
  const release = (index: number, version: string, branch?: string) => {
    const commit = (0xabc1230 + index).toString(16).padEnd(40, "0");
    return {
      tag_name: branch ? `build-${index}` : version,
      html_url: "",
      published_at: new Date(Date.UTC(2026, 11, 30, 12) - index * 7.3e6).toISOString(),
      prerelease: branch != null,
      body: branch
        ? formatBuildMetadata({
          branch,
          commit,
          ...(untested.includes(branch)
            ? {}
            : { base: { version: BASE_TESTS_VERSION, targets: [Deno.build.target] } }),
          version: `${version}-g${commit.slice(0, 7)}`,
        })
        : "",
      assets: [asset(releaseAssetName() ?? "petplay"), asset("SHA256SUMS")],
    };
  };
  const main = ["android", "voice-typing", LONG_BRANCH, "main", "old-idea"];
  for (let i = 1; i <= 30; i++) main.push(`topic-${i}`);
  const answer = (url: URL): unknown => {
    if (url.pathname.endsWith("/releases/latest")) return release(1, "v0.0.90");
    if (url.pathname.endsWith("/forks")) {
      return [{ full_name: "Friend/petplay", pushed_at: new Date().toISOString() }];
    }
    const branches = url.pathname.startsWith(`/repos/${releaseRepo()}/`)
      ? main
      : ["hand-menu", "main"];
    return branches.map((branch, i) => release(i, `v0.0.89-${90 - i}`, branch));
  };
  const github = {
    failing: false,
    /** How long an answer takes. */
    delayMs: 0,
    install() {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname !== "api.github.com") return await real(input, init);
        await new Promise((resolve) => setTimeout(resolve, github.delayMs));
        return github.failing
          ? new Response("", {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": `${Math.floor(Date.now() / 1000) + 1800}`,
            },
          })
          : Response.json(answer(url));
      }) as typeof fetch;
    },
    restore() {
      globalThis.fetch = real;
    },
  };
  return github;
}
