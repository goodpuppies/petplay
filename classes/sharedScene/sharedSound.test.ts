/** Sound from sharer to viewer, in its own process: `--parallel` test files share one environment. */
import { assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";

Deno.test({
  name: "shared sound is opt-in, follows the volume, and stops on both sides once nobody listens",
  ignore: Deno.build.os === "windows",
  async fn() {
    const tmp = Deno.makeTempDirSync({ prefix: "petplay-shared-sound-" });
    try {
      const log = join(tmp, "player.log");
      const player = join(tmp, "player.sh");
      const settings = join(tmp, "settings.json");
      Deno.writeTextFileSync(log, "");
      Deno.writeTextFileSync(
        player,
        `#!/bin/sh\necho "run $*" >> "${log}"\ntrap 'echo stopped >> "${log}"; exit 0' TERM\n` +
          `while read -r line; do echo "$line" >> "${log}"; done\n`,
      );
      Deno.chmodSync(player, 0o755);
      Deno.writeTextFileSync(settings, JSON.stringify({ sharedSoundVolumes: { Alice: 0.4 } }));
      const child = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "-A",
          "--no-check",
          fromFileUrl(new URL("./sharedSound.testChild.ts", import.meta.url)),
          log,
        ],
        env: {
          PETPLAY_MEDIA_BINARY: player,
          PETPLAY_SETTINGS_PATH: settings,
          PETPLAY_HOUSEHOLD_SECRET: "",
          PETPLAY_HOUSEHOLD_SECRET_FILE: join(tmp, "none.secret"),
          PETPLAY_STAGEFORGE_NETWORKING: "0",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(child.code, 0, new TextDecoder().decode(child.stderr));
    } finally {
      Deno.removeSync(tmp, { recursive: true });
    }
  },
});
