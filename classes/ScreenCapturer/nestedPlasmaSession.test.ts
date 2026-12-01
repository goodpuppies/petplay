import { assertEquals, assertNotEquals } from "@std/assert";
import { findNestedPlasmaSession } from "./nestedPlasmaSession.ts";

Deno.test({
  name: "discover a ready same-user Plasma portal after startup, follow its new bus, then removal",
  ignore: Deno.build.os !== "linux",
  fn() {
    const dir = Deno.makeTempDirSync();
    const runtime = `${dir}/runtime`;
    const proc = `${dir}/proc`;
    Deno.mkdirSync(proc);
    let socket: Deno.UnixListener | null = null;
    try {
      assertEquals(findNestedPlasmaSession(runtime, proc), null);
      Deno.mkdirSync(`${runtime}/nested_plasma`, { recursive: true });
      const process = `${proc}/123`;
      Deno.mkdirSync(process);
      Deno.writeTextFileSync(`${process}/comm`, "xdg-desktop-por\n");
      const environment = (bus: string, root = `${runtime}/nested_plasma`) =>
        `XDG_RUNTIME_DIR=${root}\0DBUS_SESSION_BUS_ADDRESS=${bus}\0WAYLAND_DISPLAY=wayland-0\0`;
      Deno.writeTextFileSync(`${process}/environ`, environment("unix:path=/tmp/session-one"));
      // A session environment without its compositor socket isn't ready yet.
      assertEquals(findNestedPlasmaSession(runtime, proc), null);
      socket = Deno.listen({ transport: "unix", path: `${runtime}/nested_plasma/wayland-0` });
      const session = findNestedPlasmaSession(runtime, proc)!;
      assertEquals(session.env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/tmp/session-one");
      assertEquals(session.env.XDG_CURRENT_DESKTOP, "KDE");
      assertEquals(session.env.XDG_DESKTOP_PORTAL_DIR, "/usr/share/xdg-desktop-portal/portals");
      assertEquals(findNestedPlasmaSession(`${runtime}/nested_plasma`, proc), session);
      assertEquals(findNestedPlasmaSession(runtime, proc, Deno.uid()! + 1), null);
      Deno.writeTextFileSync(`${process}/environ`, environment("unix:path=/tmp/session-two"));
      assertNotEquals(findNestedPlasmaSession(runtime, proc)?.key, session.key);
      Deno.writeTextFileSync(`${process}/environ`, environment("outer", runtime));
      assertEquals(findNestedPlasmaSession(runtime, proc), null);
      Deno.removeSync(`${process}/environ`);
      assertEquals(findNestedPlasmaSession(runtime, proc), null);
    } finally {
      socket?.close();
      Deno.removeSync(dir, { recursive: true });
    }
  },
});
