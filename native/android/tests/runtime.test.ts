/**
 * What PetPlay needs from Deno on Android: FFI with structs and callbacks, module workers with
 * shared memory, child processes of its own binary, and local HTTP/WebSocket.
 * Run through `utils/android-deno.ts test`.
 */
const equal = (actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};

if (Deno.args.includes("--child")) Deno.exit(0);

const vec4 = { struct: ["f32", "f32", "f32", "f32"] } as const;
const lib = Deno.dlopen(Deno.env.get("PETPLAY_TEST_FFI")!, {
  add: { parameters: ["i32", "i32"], result: "i32" },
  sum_struct: { parameters: [vec4], result: "f64" },
  scale_struct: { parameters: [vec4, "f32"], result: vec4 },
  call_back: { parameters: ["function", "i32"], result: "i32" },
});

const checks: Record<string, () => void | Promise<void>> = {
  "is Android arm64": () => equal([Deno.build.os, Deno.build.arch], ["android", "aarch64"]),
  "FFI: many calls (JIT fast path)": () => {
    let total = 0;
    for (let i = 0; i < 200_000; i++) total = lib.symbols.add(total, 1);
    equal(total, 200_000);
  },
  "FFI: structs by value": () => {
    const v = new Float32Array([1, 2, 3, 4]);
    equal(lib.symbols.sum_struct(new Uint8Array(v.buffer)), 10);
    const scaled = lib.symbols.scale_struct(new Uint8Array(v.buffer), 2);
    equal([...new Float32Array(scaled.slice().buffer)], [2, 4, 6, 8]);
  },
  "FFI: callback into JS": () => {
    const cb = new Deno.UnsafeCallback(
      { parameters: ["i32"], result: "i32" },
      (v: number) => v * 2,
    );
    equal(lib.symbols.call_back(cb.pointer, 21), 43);
    cb.close();
  },
  "worker: module, SharedArrayBuffer, Atomics": async () => {
    const shared = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const reply = new Promise((done, fail) => {
      worker.onmessage = (event) => done(event.data);
      worker.onerror = (event) => fail(new Error(event.message));
    });
    worker.postMessage(shared);
    equal(await reply, "added");
    equal(Atomics.load(shared, 0), 7);
    worker.terminate();
  },
  "HTTP and WebSocket on loopback": async () => {
    const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, (request) => {
      if (request.headers.get("upgrade") !== "websocket") return new Response("ok");
      const { socket, response } = Deno.upgradeWebSocket(request);
      socket.onmessage = (event) => socket.send(event.data);
      return response;
    });
    const at = `127.0.0.1:${server.addr.port}`;
    equal(await (await fetch(`http://${at}/`)).text(), "ok");
    const socket = new WebSocket(`ws://${at}/`);
    equal(
      await new Promise((done, fail) => {
        socket.onopen = () => socket.send("echo");
        socket.onmessage = (event) => done(event.data);
        socket.onerror = () => fail(new Error("socket failed"));
      }),
      "echo",
    );
    socket.close();
    await server.shutdown();
  },
  "child process of its own binary": async () => {
    const child = await new Deno.Command(Deno.execPath(), {
      // Compiled, the binary is this program itself; the argument makes it stop at once (below).
      args: Deno.build.standalone ? ["--child"] : ["--version"],
    }).output();
    equal(child.success, true);
  },
  "files in HOME": () => {
    const file = `${Deno.env.get("HOME")}/petplay-android-test.txt`;
    Deno.writeTextFileSync(file, "x");
    Deno.renameSync(file, `${file}.moved`);
    equal(Deno.readTextFileSync(`${file}.moved`), "x");
    Deno.removeSync(`${file}.moved`);
  },
};

let failed = 0;
for (const [name, check] of Object.entries(checks)) {
  try {
    await check();
    console.log(`ok      ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAILED  ${name}: ${error}`);
  }
}
Deno.exit(failed ? 1 : 0);
