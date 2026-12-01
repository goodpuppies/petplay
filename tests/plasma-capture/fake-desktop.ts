// A real /proc entry with the private desktop environment, plus a Wayland socket fixture.
const libc = Deno.dlopen("libc.so.6", {
  prctl: { parameters: ["i32", "buffer", "usize", "usize", "usize"], result: "i32" },
});
libc.symbols.prctl(15, new TextEncoder().encode("xdg-desktop-por\0"), 0n, 0n, 0n);
libc.close();
const socket = Deno.listen({
  transport: "unix",
  path: `${Deno.env.get("XDG_RUNTIME_DIR")}/wayland-0`,
});
console.log("ready");
await socket.accept();
socket.close();
