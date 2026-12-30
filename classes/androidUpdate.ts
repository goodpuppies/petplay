/**
 * Updates of the Android app (native/android/README.md). PetPlay fetches them, as the installed APK
 * already has most of the next one: the APK keeps what did not change byte for byte
 * (utils/android-apk.ts), so the desktop updater's deltas work on it (classes/updateChunks.ts). The
 * app then offers to install the finished file; Android itself checks its signature.
 *
 * Releases are GitHub pre-releases tagged `android-v…`. An update that shares too little is left to
 * Obtainium or the browser, rather than taking 90 MB of someone's mobile data unasked.
 */
import { getBuildInfo } from "./buildInfo.ts";
import { GitHubClient } from "./githubApi.ts";
import { getSettingsPath, parseSettings } from "./settings.ts";
import {
  type BuildCandidate,
  candidateFrom,
  downloadVerified,
  type GitHubRelease,
  isNewerRelease,
  parseVersionTag,
  releaseRepo,
} from "./updater.ts";

const TAG_PREFIX = "android-";
export const ANDROID_ASSET = "petplay-android-arm64.apk";
const FIRST_CHECK_MS = 20_000;
const INTERVAL_MS = 60 * 60 * 1000;

/** The newest complete Android release newer than `current`. */
export function androidUpdate(
  current: string,
  releases: readonly GitHubRelease[],
  repo = releaseRepo(),
): BuildCandidate | null {
  let newest: { version: string; candidate: BuildCandidate } | null = null;
  for (const release of releases) {
    if (release.draft || !release.tag_name.startsWith(TAG_PREFIX)) continue;
    const version = release.tag_name.slice(TAG_PREFIX.length);
    if (!parseVersionTag(version) || !isNewerRelease(newest?.version ?? current, version)) continue;
    const candidate = candidateFrom("android", repo, release, ANDROID_ASSET, null);
    if (candidate) newest = { version, candidate };
  }
  return newest?.candidate ?? null;
}

/**
 * The app watches for the update in the file `PETPLAY_ANDROID_UPDATE` names, which appears complete
 * and checked. (Not in the working directory: a release picks its own at startup.)
 */
export function startAndroidUpdates(installedApk: string): void {
  const file = Deno.env.get("PETPLAY_ANDROID_UPDATE");
  if (!file) return;
  const part = `${file}.part`;
  const done = new Set<string>();
  const check = async () => {
    try {
      const { settings } = parseSettings(
        await Deno.readTextFile(getSettingsPath()).catch(() => "{}"),
      );
      if (!settings.updateAutoCheck) return;
      const releases = await new GitHubClient().get<GitHubRelease[]>(
        `/repos/${releaseRepo()}/releases?per_page=100`,
      );
      const update = androidUpdate(getBuildInfo().version, releases);
      if (!update || done.has(update.tag)) return;
      console.log(`[updater] ${update.tag} is available`);
      const { downloadedBytes } = await downloadVerified(update, part, {
        localSources: [installedApk],
        deltaOnly: true,
      });
      await Deno.rename(part, file);
      done.add(update.tag);
      console.log(`[updater] fetched ${update.tag}: ${(downloadedBytes / 1e6).toFixed(1)} MB`);
    } catch (error) {
      console.warn(`[updater] ${error instanceof Error ? error.message : error}`);
      await Deno.remove(part).catch(() => {});
    }
  };
  setTimeout(() => {
    void check();
    setInterval(() => void check(), INTERVAL_MS);
  }, FIRST_CHECK_MS);
}
