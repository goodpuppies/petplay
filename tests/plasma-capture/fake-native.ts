// Native actor fixture: records capture requests and can simulate KDE picker cancellation.
async function* lines() {
  let rest = "";
  for await (const chunk of Deno.stdin.readable.pipeThrough(new TextDecoderStream())) {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop()!;
    yield* parts.filter(Boolean);
  }
}
const actorId = `screenStreamer@${crypto.randomUUID()}`;
const send = (to: string, type: string, payload: unknown) =>
  console.log(
    JSON.stringify({ kind: "message", data: { address: { fm: actorId, to }, type, payload } }),
  );
console.log(JSON.stringify({ kind: "ready", protocol: 1, actorId }));
for await (const line of lines()) {
  const { data: m } = JSON.parse(line);
  const type = m.type.split(":")[0];
  const env = Object.fromEntries(
    ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "WAYLAND_DISPLAY"].map(
      (k) => [k, Deno.env.get(k)],
    ),
  );
  if (type === "START_CAPTURE" || type === "STOP_CAPTURE") {
    Deno.writeTextFileSync(
      Deno.env.get("PETPLAY_TEST_NATIVE_LOG")!,
      JSON.stringify({ type, payload: m.payload, env, actorId }) + "\n",
      { append: true },
    );
  }

  if (type === "START_CAPTURE") {
    const control = Deno.env.get("PETPLAY_TEST_NATIVE_FAILURE_FILE");
    const mode = control ? Deno.readTextFileSync(control).trim() : "cancel";
    if (mode === "ready") send(m.payload.subscriber, "CAPTURE_STARTED", { id: m.payload.id });
    else {send(m.payload.subscriber, "CAPTURE_ENDED", {
        id: m.payload.id,
        error: mode === "service"
          ? "CreateSession: org.freedesktop.DBus.Error.ServiceUnknown"
          : "picker cancelled by test",
      });}
  }
  if (type === "TEST_LATE") send(m.payload.target, "CAPTURE_STARTED", { id: "workspace" });
  if (m.type.includes(":")) send(m.address.fm, m.type, true);
  if (type === "SHUTDOWN") break;
}
