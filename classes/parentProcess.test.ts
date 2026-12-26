import { assertEquals, assertThrows } from "@std/assert";
import { boundCommand } from "./parentProcess.ts";

const MODULE = new URL("./parentProcess.ts", import.meta.url).href;

function run(code: string): Deno.Command {
  return new Deno.Command(Deno.execPath(), {
    args: ["eval", "--no-check", code],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  });
}

Deno.test({
  name: "a child process ends when the one that started it is killed",
  ignore: Deno.build.os !== "linux",
  fn: async () => {
    const child = `import { exitWithParent } from ${JSON.stringify(MODULE)};
      exitWithParent(); setInterval(() => {}, 1000);`;
    const parent = run(`import { announceAsParent } from ${JSON.stringify(MODULE)};
      announceAsParent();
      const child = new Deno.Command(Deno.execPath(), {
        args: ["eval", "--no-check", ${JSON.stringify(child)}],
        stdin: "null", stdout: "null", stderr: "null" }).spawn();
      await new Promise((r) => setTimeout(r, 1500));
      console.log(child.pid);
      setInterval(() => {}, 1000);`).spawn();
    const reader = parent.stdout.getReader();
    const pid = Number(new TextDecoder().decode((await reader.read()).value));
    const runs = () => {
      try {
        return Deno.statSync(`/proc/${pid}`).isDirectory;
      } catch {
        return false;
      }
    };
    assertEquals(runs(), true);
    parent.kill("SIGKILL");
    await parent.status;
    await reader.cancel();
    for (let i = 0; i < 50 && runs(); i++) await new Promise((r) => setTimeout(r, 100));
    assertEquals(runs(), false);
  },
});

Deno.test({
  name: "a program of somebody else's ends with the PetPlay that started it",
  ignore: Deno.build.os !== "linux",
  fn: async () => {
    const parent = run(`import { boundCommand } from ${JSON.stringify(MODULE)};
      const child = boundCommand("sleep", { args: ["60"], stdin: "null", stdout: "null", stderr: "null" }).spawn();
      await new Promise((r) => setTimeout(r, 500));
      console.log(child.pid, Deno.readTextFileSync("/proc/" + child.pid + "/comm").trim());
      setInterval(() => {}, 1000);`).spawn();
    const reader = parent.stdout.getReader();
    const [pid, name] = new TextDecoder().decode((await reader.read()).value).trim().split(" ");
    assertEquals(name, "sleep");
    parent.kill("SIGKILL");
    await parent.status;
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 500));
    let left = true;
    try {
      left = Deno.statSync(`/proc/${pid}`).isDirectory;
    } catch {
      left = false;
    }
    assertEquals(left, false);
  },
});

Deno.test("a program that is not installed is still reported as such", () => {
  assertThrows(() => boundCommand("petplay-no-such-program", {}).spawn(), Deno.errors.NotFound);
});
