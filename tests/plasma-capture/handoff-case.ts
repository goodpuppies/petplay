import { assert, assertEquals } from "@std/assert";
import { type ActorId, PostalService } from "../../submodules/stageforge/mod.ts";

Deno.test({
  name:
    "workspace capture follows a late Plasma session and cancellation does not reopen its picker",
  ignore: Deno.build.os !== "linux",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = Deno.makeTempDirSync();
    const log = `${dir}/requests.jsonl`;
    const bin = `${dir}/screen-streamer`;
    const failureFile = `${dir}/failure-mode`;
    Deno.writeTextFileSync(failureFile, "cancel");
    const fixture = new URL("./fake-native.ts", import.meta.url).pathname;
    Deno.writeTextFileSync(
      bin,
      `#!/bin/sh\nexec '${Deno.execPath()}' run -A --config '${Deno.cwd()}/deno.json' '${fixture}'\n`,
    );
    Deno.chmodSync(bin, 0o755);
    const values: Record<string, string> = {
      PETPLAY_CAPTURE_NESTED_PLASMA: "1",
      PETPLAY_SCREEN_STREAMER: bin,
      PETPLAY_TEST_NATIVE_LOG: log,
      PETPLAY_TEST_NATIVE_FAILURE_FILE: failureFile,
      XDG_RUNTIME_DIR: dir,
      // RESETCAPTURE deletes the restore token: never the developer's own.
      XDG_CONFIG_HOME: `${dir}/config`,
      DBUS_SESSION_BUS_ADDRESS: "outer-session",
      WAYLAND_DISPLAY: "outer-wayland",
    };
    const keys = [
      ...Object.keys(values),
      ...["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "WAYLAND_DISPLAY"].map((k) =>
        `PETPLAY_CAPTURE_${k}`
      ),
    ];
    const saved = new Map(keys.map((k) => [k, Deno.env.get(k)]));
    for (const k of keys) Deno.env.delete(k);
    for (const [k, v] of Object.entries(values)) Deno.env.set(k, v);
    const postal = new PostalService();
    PostalService.performanceLoggingActive = false;
    let desktop: Deno.ChildProcess | null = null;
    const call = (target: ActorId, type: string, payload: unknown = null) =>
      postal.PostMessage({ target, type, payload }, true);
    const read = () => {
      try {
        return Deno.readTextFileSync(log).trim().split("\n").map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    };
    const until = async (check: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 150; i++) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("capture handoff did not complete");
    };
    try {
      const actor = await postal.add("../../rdp/desktopSource.ts", import.meta.url);
      await call(actor, "ADDFRAMESINK", { port: 12345 });
      await until(() => read().some((x) => x.type === "START_CAPTURE"));
      assertEquals(
        read().find((x) => x.type === "START_CAPTURE").env.DBUS_SESSION_BUS_ADDRESS,
        "outer-session",
      );
      Deno.mkdirSync(`${dir}/nested_plasma`);
      desktop = new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "-A",
          new URL("./fake-desktop.ts", import.meta.url).pathname,
        ],
        env: {
          XDG_RUNTIME_DIR: `${dir}/nested_plasma`,
          DBUS_SESSION_BUS_ADDRESS: "private-plasma-session",
          WAYLAND_DISPLAY: "wayland-0",
        },
        stdout: "null",
        stderr: "inherit",
      }).spawn();
      await until(() =>
        read().some((x) =>
          x.type === "START_CAPTURE" && x.env.DBUS_SESSION_BUS_ADDRESS === "private-plasma-session"
        )
      );
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      const requests = read().filter((x) => x.type === "START_CAPTURE");
      assertEquals(requests.length, 2, "cancelled pickers must stay closed across discovery polls");
      assert(requests[1].payload.tokenPath.endsWith("screencast-restore-token-plasma"));
      assertEquals(Deno.env.get("DBUS_SESSION_BUS_ADDRESS"), "outer-session");
      await call(requests[0].actorId as ActorId, "TEST_LATE", { target: actor });
      const health = await call(actor, "__HEALTH__") as {
        captureStarted: boolean;
        captureSession: string;
        refused: boolean;
      };
      assertEquals(health.captureSession, "nested-plasma");
      assertEquals(health.refused, true);
      assertEquals(
        health.captureStarted,
        false,
        "stale outer-session notifications must be ignored",
      );
      desktop.kill("SIGTERM");
      await desktop.status;
      desktop = null;
      Deno.removeSync(`${dir}/nested_plasma`, { recursive: true });
      await until(() => read().filter((x) => x.type === "START_CAPTURE").length === 3);
      assertEquals(
        read().filter((x) => x.type === "START_CAPTURE")[2].env.DBUS_SESSION_BUS_ADDRESS,
        "outer-session",
      );
      // Wait for the 3rd START_CAPTURE's "cancel" CAPTURE_ENDED to settle before switching
      // failureFile to "service" and re-subscribing, so the stale cancel cannot race ADDFRAMESINK.
      await until(async () => {
        const h = await call(actor, "__HEALTH__") as { refused: boolean; capturing: boolean };
        return h.refused && !h.capturing;
      });
      // A portal service that is still starting must recover without another viewer toggle.
      Deno.writeTextFileSync(failureFile, "service");
      await call(actor, "ADDFRAMESINK", { port: 12345 });
      const waiting = await call(actor, "__HEALTH__") as {
        captureRetryAt: number | null;
        refused: boolean;
      };
      assertEquals(waiting.refused, false);
      assert(waiting.captureRetryAt != null);
      Deno.writeTextFileSync(failureFile, "ready");
      await until(() => read().filter((x) => x.type === "START_CAPTURE").length >= 5);
      const recovered = await call(actor, "__HEALTH__") as { capturePhase: string };
      assertEquals(recovered.capturePhase, "streaming");

      // Settings -> Install -> Screen Capture: the token goes and capture asks again.
      const starts = () => read().filter((x) => x.type === "START_CAPTURE");
      const before = starts().length;
      const tokenPath: string = starts().at(-1).payload.tokenPath;
      assert(tokenPath.startsWith(`${dir}/config/`), tokenPath);
      const writeToken = () => {
        Deno.mkdirSync(`${dir}/config/petplay`, { recursive: true });
        Deno.writeTextFileSync(tokenPath, "old-choice");
      };
      const hasToken = () => {
        try {
          return Deno.statSync(tokenPath).isFile;
        } catch {
          return false;
        }
      };
      writeToken();
      assertEquals(await call(actor, "RESETCAPTURE"), "asking");
      assertEquals(hasToken(), false);
      await until(async () =>
        starts().length === before + 1 &&
        (await call(actor, "__HEALTH__") as { capturePhase: string }).capturePhase === "streaming"
      );
      assertEquals(read().at(-2).type, "STOP_CAPTURE", "the old capture stops before the new one");
      await call(actor, "REMOVEFRAMESINK", { port: 12345 });
      const stopped = await call(actor, "__HEALTH__") as {
        capturePhase: string;
        captureRetryAt: number | null;
      };
      assertEquals(stopped.capturePhase, "idle");
      assertEquals(stopped.captureRetryAt, null);
      writeToken();
      assertEquals(await call(actor, "RESETCAPTURE"), "next-time");
      assertEquals(hasToken(), false);
      assertEquals(starts().length, before + 1, "nothing to capture: no picker yet");
    } finally {
      if (desktop) {
        try {
          desktop.kill("SIGTERM");
        } catch { /* already exited */ }
        await desktop.status;
      }
      for (const id of [...PostalService.actors.keys()]) {
        await postal.shutdown(id, { bestEffort: true });
      }
      for (const [k, v] of saved) {
        if (v === undefined) Deno.env.delete(k);
        else Deno.env.set(k, v);
      }
      Deno.removeSync(dir, { recursive: true });
    }
  },
});
