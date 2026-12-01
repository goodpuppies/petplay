import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  absoluteReleaseArguments,
  createReleaseWorkingDirectory,
  shouldOpenLinuxTerminal,
} from "./releaseLaunch.ts";

Deno.test("desktop launches get a console, existing terminals and managed/headless launches do not", () => {
  const launch = {
    os: "linux",
    standalone: true,
    terminal: false,
    args: [],
    env: { DISPLAY: ":0" },
  };
  assertEquals(shouldOpenLinuxTerminal(launch), true);
  assertEquals(shouldOpenLinuxTerminal({ ...launch, terminal: true }), false);
  assertEquals(shouldOpenLinuxTerminal({ ...launch, standalone: false }), false);
  assertEquals(shouldOpenLinuxTerminal({ ...launch, args: ["--no-terminal"] }), false);
  assertEquals(shouldOpenLinuxTerminal({ ...launch, args: ["--openvr-attach-only"] }), false);
  for (
    const key of [
      "PETPLAY_UPDATE_TERMINAL",
      "PETPLAY_LOG_PARENT_PID",
      "STEAMVR_APPKEY",
      "SSH_CONNECTION",
    ]
  ) {
    assertEquals(
      shouldOpenLinuxTerminal({ ...launch, env: { ...launch.env, [key]: "1" } }),
      false,
      key,
    );
  }
  assertEquals(shouldOpenLinuxTerminal({ ...launch, env: {} }), false);
});

Deno.test("release files stay in a sibling folder even when petplay is the executable's filename", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const fallback = join(dir, "cache", "work");
    const executable = join(dir, "petplay-aarch64");
    Deno.writeTextFileSync(executable, "binary");
    assertEquals(createReleaseWorkingDirectory(executable, fallback), join(dir, "petplay"));
    Deno.removeSync(join(dir, "petplay"));
    Deno.writeTextFileSync(join(dir, "petplay"), "another binary");
    assertEquals(createReleaseWorkingDirectory(executable, fallback), join(dir, "petplay-data"));
    assertEquals(
      createReleaseWorkingDirectory(join(dir, "petplay"), fallback),
      join(dir, "petplay-data"),
    );
    Deno.removeSync(join(dir, "petplay-data"));
    Deno.writeTextFileSync(join(dir, "petplay-data"), "occupied");
    assertEquals(createReleaseWorkingDirectory(executable, fallback), fallback);
    assertEquals(Deno.readTextFileSync(join(dir, "petplay")), "another binary");
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("explicit capture/profile destinations retain their launch-directory meaning", () => {
  const args = absoluteReleaseArguments(["--webxr-cpu-profile=profile.json", "--novr"]);
  assertEquals(args, [`--webxr-cpu-profile=${join(Deno.cwd(), "profile.json")}`, "--novr"]);
});
