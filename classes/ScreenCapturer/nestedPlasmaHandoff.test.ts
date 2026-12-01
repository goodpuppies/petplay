import { assertEquals } from "@std/assert";

Deno.test({
  name: "workspace capture follows Plasma startup/shutdown without reopening cancelled pickers",
  ignore: Deno.build.os !== "linux",
  async fn() {
    // Deno's parallel test workers share OS environment mutations. The actor graph and fake
    // desktop need a private process so other capture tests cannot change their session env.
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "test",
        "-A",
        "--no-check",
        new URL("../../tests/plasma-capture/handoff-case.ts", import.meta.url).pathname,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    const decoder = new TextDecoder();
    assertEquals(
      result.success,
      true,
      decoder.decode(result.stdout) + decoder.decode(result.stderr),
    );
  },
});
