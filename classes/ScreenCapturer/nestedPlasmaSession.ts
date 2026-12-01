/** Frame's desktop has a private bus. Read only same-user desktop processes; never move OpenVR. */
export type CaptureSession = { key: string; env: Record<string, string> };

export function nestedPlasmaDiscoveryEnabled(): boolean {
  if (Deno.build.os !== "linux") return false;
  if (Deno.env.get("PETPLAY_CAPTURE_NESTED_PLASMA") === "0") return false;
  // Explicit session selection always wins over discovery.
  if (
    ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "WAYLAND_DISPLAY"].some(
      (name) => Deno.env.get(`PETPLAY_CAPTURE_${name}`),
    )
  ) return false;
  if (Deno.env.get("PETPLAY_CAPTURE_NESTED_PLASMA") === "1") return true;
  if (Deno.build.arch !== "aarch64") return false;
  try {
    return /\b(steamos|holo)\b/i.test(Deno.readTextFileSync("/etc/os-release"));
  } catch {
    return false;
  }
}

/** Exported for fixture tests and on-device diagnostics. An absent/not-ready desktop returns null. */
export function findNestedPlasmaSession(
  runtime = Deno.env.get("XDG_RUNTIME_DIR") ?? `/run/user/${Deno.uid()}`,
  proc = "/proc",
  uid = Deno.uid(),
): CaptureSession | null {
  const nested = runtime.endsWith("/nested_plasma") ? runtime : `${runtime}/nested_plasma`;
  try {
    if (!Deno.statSync(nested).isDirectory) return null;
    for (const entry of Deno.readDirSync(proc)) {
      if (!/^\d+$/.test(entry.name)) continue;
      try {
        const path = `${proc}/${entry.name}`;
        if (Deno.statSync(path).uid !== uid) continue;
        const comm = Deno.readTextFileSync(`${path}/comm`).trim();
        // KWin may make its environ unreadable; the portal and Plasma session retain it.
        if (!/^(xdg-desktop-por|startplasma-way|plasmashell|kwin_wayland)$/.test(comm)) continue;
        const values = Object.fromEntries(
          Deno.readTextFileSync(`${path}/environ`).split("\0")
            .filter((v) => v.includes("=")).map((v) => {
              const i = v.indexOf("=");
              return [v.slice(0, i), v.slice(i + 1)];
            }),
        );
        if (values.XDG_RUNTIME_DIR !== nested || !values.DBUS_SESSION_BUS_ADDRESS) continue;
        const display = values.WAYLAND_DISPLAY;
        if (!display || display.includes("/")) continue;
        if (!Deno.statSync(`${nested}/${display}`).isSocket) continue;
        const env = {
          DBUS_SESSION_BUS_ADDRESS: values.DBUS_SESSION_BUS_ADDRESS,
          XDG_RUNTIME_DIR: nested,
          WAYLAND_DISPLAY: display,
          XDG_CURRENT_DESKTOP: "KDE",
          XDG_SESSION_TYPE: "wayland",
          // Override the inherited Gamescope backend directory for this helper only.
          XDG_DESKTOP_PORTAL_DIR: "/usr/share/xdg-desktop-portal/portals",
        };
        return { key: JSON.stringify(env), env };
      } catch {
        // Process exited or made its environment private. Try another desktop process.
      }
    }
  } catch {
    // Desktop has not been opened yet.
  }
  return null;
}
