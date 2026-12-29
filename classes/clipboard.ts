/**
 * Minimal cross-platform clipboard writer (no native FFI required).
 * - Windows: `clip.exe` for text, PowerShell for images
 * - Linux: `wl-copy` (when on Wayland), then `xclip -selection clipboard`, then `xsel --clipboard --input`.
 */
async function tryWriteViaCommand(cmd: string, args: string[], data: string | Uint8Array<ArrayBuffer>): Promise<boolean> {
  try {
    const child = new Deno.Command(cmd, {
      args,
      stdin: "piped",
      stdout: "null",
      stderr: "null",
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(typeof data === "string" ? new TextEncoder().encode(data) : data);
    await writer.close();
    const status = await child.status;
    return status.success;
  } catch {
    return false;
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (Deno.build.os === "windows") {
    return await tryWriteViaCommand("clip.exe", [], text);
  }
  const candidates: Array<[string, string[]]> = [];
  if (Deno.env.get("WAYLAND_DISPLAY")) {
    candidates.push(["wl-copy", []]);
  }
  candidates.push(
    ["xclip", ["-selection", "clipboard"]],
    ["xsel", ["--clipboard", "--input"]],
    ["wl-copy", []],
  );
  for (const [cmd, args] of candidates) {
    if (await tryWriteViaCommand(cmd, args, text)) return true;
  }
  return false;
}

/** Puts the PNG file at `path` on the clipboard as an image. */
export async function copyImageToClipboard(path: string): Promise<boolean> {
  if (Deno.build.os === "windows") {
    // Read from stdin, so that no path has to be quoted.
    const script = "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;" +
      "$p=[Console]::In.ReadToEnd();$i=[System.Drawing.Image]::FromFile($p);" +
      "[System.Windows.Forms.Clipboard]::SetImage($i);$i.Dispose()";
    const args = ["-NoProfile", "-NonInteractive", "-STA", "-Command", script];
    return await tryWriteViaCommand("powershell.exe", args, path);
  }
  const png = await Deno.readFile(path);
  const wayland: [string, string[]] = ["wl-copy", ["--type", "image/png"]];
  const x11: [string, string[]] = ["xclip", ["-selection", "clipboard", "-t", "image/png"]];
  for (const [cmd, args] of Deno.env.get("WAYLAND_DISPLAY") ? [wayland, x11] : [x11, wayland]) {
    if (await tryWriteViaCommand(cmd, args, png)) return true;
  }
  return false;
}
