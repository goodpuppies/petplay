import { assertEquals } from "@std/assert";

Deno.test("OpenVR startup remains responsive when its runtime is unavailable", async () => {
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "test",
      "-A",
      "--no-check",
      new URL("../tests/startup/openvr-unavailable-case.ts", import.meta.url).pathname,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const decoder = new TextDecoder();
  assertEquals(result.success, true, decoder.decode(result.stdout) + decoder.decode(result.stderr));
});
