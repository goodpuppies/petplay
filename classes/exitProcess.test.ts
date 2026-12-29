import { assertEquals } from "@std/assert";

/** Exits with `exit`, having registered a native exit handler that would change the code to 99. */
async function exitCode(exit: string): Promise<number> {
  const script = `
    import { exitProcess } from ${JSON.stringify(import.meta.resolve("./exitProcess.ts"))};
    const libc = Deno.dlopen("libc.so.6", {
      __cxa_atexit: { parameters: ["pointer", "pointer", "pointer"], result: "i32" },
      _exit: { type: "pointer" },
    });
    libc.symbols.__cxa_atexit(libc.symbols._exit, Deno.UnsafePointer.create(99n), null);
    ${exit};
  `;
  const { code } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--no-check", `data:application/typescript,${encodeURIComponent(script)}`],
    stdout: "null",
    stderr: "inherit",
  }).output();
  return code;
}

Deno.test({
  name: "exitProcess leaves without running native exit handlers",
  ignore: Deno.build.os !== "linux",
  fn: async () => {
    const [ordinary, ours] = await Promise.all([exitCode("Deno.exit(75)"), exitCode("exitProcess(75)")]);
    assertEquals(ordinary, 99, "the handler runs on an ordinary exit");
    assertEquals(ours, 75);
  },
});
