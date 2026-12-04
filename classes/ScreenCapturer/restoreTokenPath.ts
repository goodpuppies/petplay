/**
 * Per-portal-app-id path for the Linux XDG ScreenCast `restore_token`.
 *
 * `xdg-desktop-portal` scopes every `restore_token` to the calling process's `app_id`, which for
 * unsandboxed apps it derives from the systemd user unit name in `/proc/self/cgroup` (e.g.
 * `app-steam@….service` -> `steam`, `app-org.kde.konsole-….scope` -> `org.kde.konsole`, while
 * `petplay-steamvr.service` from `deno task lab` has no `app-` prefix -> `""`).
 *
 * Sharing one token file across different scopes caused SteamVR (`steam`) and `deno task lab`
 * (`""`) to invalidate and overwrite each other's tokens on every switch.
 */
import { join } from "@std/path";
import { configDir } from "../appPaths.ts";

/**
 * Extracts the XDG `app_id` that `xdg-desktop-portal` derives from a `/proc/self/cgroup` string.
 * Returns `null` when the process is not in a systemd `app-*.{service,scope}` unit (host `""`).
 */
export function parsePortalAppIdFromCgroup(cgroupText: string): string | null {
  for (const rawLine of cgroupText.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const colon = line.lastIndexOf(":");
    const path = colon >= 0 ? line.slice(colon + 1) : line;
    const unit = path.split("/").filter(Boolean).at(-1);
    if (!unit) continue;
    if (!unit.startsWith("app-")) continue;

    // Strip `.service` or `.scope` suffix.
    let rest: string;
    let isScope = false;
    if (unit.endsWith(".service")) {
      rest = unit.slice("app-".length, -".service".length);
    } else if (unit.endsWith(".scope")) {
      rest = unit.slice("app-".length, -".scope".length);
      isScope = true;
    } else {
      continue;
    }

    // Strip `@instance` (service) or trailing `-<random>` (scope).
    const at = rest.indexOf("@");
    if (at >= 0) {
      rest = rest.slice(0, at);
    } else if (isScope) {
      const lastDash = rest.lastIndexOf("-");
      if (lastDash > 0) rest = rest.slice(0, lastDash);
    }

    // Optional launcher prefix: `app-<launcher>-<appId>` (e.g. `app-gnome-org.kde.konsole`,
    // `app-flatpak-...`). Only strip known launcher prefixes so hyphenated app IDs stay intact.
    const launcherMatch = rest.match(/^(?:gnome|KDE|kde|plasma|flatpak|snap)-(.+)$/);
    const appId = (launcherMatch ? launcherMatch[1]! : rest)
      .replace(/\\x2d/gi, "-")
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .trim();
    if (appId) return appId;
  }
  return null;
}

export function detectLinuxPortalAppId(): string | null {
  if (Deno.build.os !== "linux") return null;
  try {
    return parsePortalAppIdFromCgroup(Deno.readTextFileSync("/proc/self/cgroup"));
  } catch {
    return null;
  }
}

export function screencastRestoreTokenPath(options?: {
  nestedPlasma?: boolean;
  configDirectory?: string;
  portalAppId?: string | null;
}): string {
  const dir = options?.configDirectory ?? configDir();
  const base = options?.nestedPlasma
    ? "screencast-restore-token-plasma"
    : "screencast-restore-token";
  const appId = options && "portalAppId" in options
    ? options.portalAppId
    : detectLinuxPortalAppId();
  return join(dir, appId ? `${base}-${appId}` : base);
}
