/**
 * Makes time pass slower in a whole PetPlay, so that a film of it has every frame however busy the
 * machine is: the video keeps the scene's time, and there is more real time to draw each frame in.
 *
 * `deno task look film` runs its instance with `--preload` of this. It passes itself on to the
 * workers and processes that PetPlay starts, which all share one clock (`recordingNow` compares
 * times between them). Timeouts that Deno keeps itself, like `AbortSignal.timeout`, stay real.
 */
const ENV = "PETPLAY_LOOK_CLOCK";

/** The environment for an instance where a second takes `slowness` seconds. */
export const slowClockEnv = (slowness: number): Record<string, string> => ({
  [ENV]: `${Date.now()},${slowness}`,
});

function install(since: number, slowness: number): void {
  const slowed = (epoch: number) => since + (epoch - since) / slowness;

  const { timeOrigin } = performance;
  const now = performance.now.bind(performance);
  Object.defineProperty(performance, "timeOrigin", { value: slowed(timeOrigin) });
  Object.defineProperty(performance, "now", { value: () => now() / slowness });

  const RealDate = Date;
  const dateNow = Date.now.bind(Date);
  RealDate.now = () => Math.floor(slowed(dateNow()));
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length > 0 ? args : [RealDate.now()], newTarget),
    apply: () => new RealDate(RealDate.now()).toString(),
  });

  for (const name of ["setTimeout", "setInterval"] as const) {
    const real = globalThis[name] as (run: unknown, ms?: number, ...args: unknown[]) => number;
    Object.assign(globalThis, {
      [name]: (run: unknown, ms = 0, ...args: unknown[]) => real(run, ms * slowness, ...args),
    });
  }

  const RealWorker = Worker;
  globalThis.Worker = new Proxy(RealWorker, {
    construct: (target, [script, options], newTarget) => {
      const code = [import.meta.url, String(script)]
        .map((url) => `import ${JSON.stringify(url)};`).join("\n");
      const url = `data:application/javascript,${encodeURIComponent(code)}`;
      return Reflect.construct(target, [url, options], newTarget);
    },
  });

  const RealCommand = Deno.Command;
  Deno.Command = new Proxy(RealCommand, {
    construct: (target, [command, options], newTarget) => {
      const args: string[] = options?.args ?? [];
      const passOn = String(command) === Deno.execPath() && args[0] === "run";
      return Reflect.construct(target, [
        command,
        passOn
          ? { ...options, args: ["run", `--preload=${import.meta.url}`, ...args.slice(1)] }
          : options,
      ], newTarget);
    },
  });
}

const [since, slowness] = (Deno.env.get(ENV) ?? "").split(",").map(Number);
if (since && slowness && slowness !== 1) install(since, slowness);
