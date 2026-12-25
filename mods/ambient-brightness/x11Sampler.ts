/**
 * A game's desktop window shrunk to a few hundred pixels by the X server (XRender), for measuring
 * its brightness. VRChat and other Proton games are Xwayland clients, and their window shows the
 * game without SteamVR's overlays, so PetPlay never measures itself.
 *
 * No GL context of ours is involved and nothing touches the render loop. `next` reads the picture
 * the previous call asked for: by then the X server's GPU work is long done, so the read never
 * makes the server wait (it also serves the game's own window).
 */

const WIDTH = 48, HEIGHT = 27;
const PICT_STANDARD_ARGB32 = 0, PICT_OP_SRC = 1, CP_SUBWINDOW_MODE = 1n << 8n;
const INCLUDE_INFERIORS = 1, Z_PIXMAP = 2, ALL_PLANES = 0xffffffffn, IS_VIEWABLE = 2;
const XA_CARDINAL = 6n;

const cstr = (s: string) => new TextEncoder().encode(s + "\0");

function openLibs() {
  const x11 = Deno.dlopen("libX11.so.6", {
    XOpenDisplay: { parameters: ["pointer"], result: "pointer" },
    XCloseDisplay: { parameters: ["pointer"], result: "i32" },
    XDefaultRootWindow: { parameters: ["pointer"], result: "u64" },
    XInternAtom: { parameters: ["pointer", "buffer", "i32"], result: "u64" },
    XGetWindowProperty: {
      parameters: [
        "pointer", "u64", "u64", "i64", "i64", "i32", "u64",
        "buffer", "buffer", "buffer", "buffer", "buffer",
      ],
      result: "i32",
    },
    XQueryTree: {
      parameters: ["pointer", "u64", "buffer", "buffer", "buffer", "buffer"],
      result: "i32",
    },
    XGetWindowAttributes: { parameters: ["pointer", "u64", "buffer"], result: "i32" },
    XCreatePixmap: { parameters: ["pointer", "u64", "u32", "u32", "u32"], result: "u64" },
    XFreePixmap: { parameters: ["pointer", "u64"], result: "i32" },
    XGetImage: {
      parameters: ["pointer", "u64", "i32", "i32", "u32", "u32", "u64", "i32"],
      result: "pointer",
    },
    XFree: { parameters: ["pointer"], result: "i32" },
    XFlush: { parameters: ["pointer"], result: "i32" },
    XSetErrorHandler: { parameters: ["pointer"], result: "pointer" },
  });
  const render = Deno.dlopen("libXrender.so.1", {
    XRenderFindVisualFormat: { parameters: ["pointer", "pointer"], result: "pointer" },
    XRenderFindStandardFormat: { parameters: ["pointer", "i32"], result: "pointer" },
    XRenderCreatePicture: {
      parameters: ["pointer", "u64", "pointer", "u64", "buffer"],
      result: "u64",
    },
    XRenderFreePicture: { parameters: ["pointer", "u64"], result: "void" },
    XRenderSetPictureTransform: { parameters: ["pointer", "u64", "buffer"], result: "void" },
    XRenderSetPictureFilter: {
      parameters: ["pointer", "u64", "buffer", "pointer", "i32"],
      result: "void",
    },
    XRenderComposite: {
      parameters: [
        "pointer", "i32", "u64", "u64", "u64",
        "i32", "i32", "i32", "i32", "i32", "i32", "u32", "u32",
      ],
      result: "void",
    },
  });
  surviveXErrors(x11.symbols.XSetErrorHandler);
  return { x11, render };
}

/**
 * Xlib's default error handler exits PetPlay, and a window can close between any two requests.
 * Where the default is still installed, a libX11 function that ignores its arguments takes its
 * place: unlike a callback of ours it outlives this worker. A handler someone else installed
 * (`gpuWindowCapture.ts`) stays.
 */
function surviveXErrors(setHandler: (handler: Deno.PointerValue) => Deno.PointerValue): void {
  const libc = Deno.dlopen("libc.so.6", {
    dlopen: { parameters: ["buffer", "i32"], result: "pointer" },
    dlsym: { parameters: ["pointer", "buffer"], result: "pointer" },
  });
  const RTLD_LAZY = 1;
  const ignore = libc.symbols.dlsym(
    libc.symbols.dlopen(cstr("libX11.so.6"), RTLD_LAZY),
    cstr("XSupportsLocale"),
  );
  if (!ignore) throw new Error("libX11 has no XSupportsLocale");
  const previous = setHandler(null); // null installs the default
  const standard = setHandler(ignore);
  if (!Deno.UnsafePointer.equals(previous, standard)) setHandler(previous);
}

let libs: ReturnType<typeof openLibs> | null = null;

type GameWindow = { id: bigint; width: number; height: number; visual: Deno.PointerValue };

export class X11Sampler {
  private readonly display: Deno.PointerValue;
  private readonly pidAtom: bigint;
  private readonly small: bigint;
  private readonly smallPicture: bigint;
  private window: (GameWindow & { pid: number; picture: bigint }) | null = null;
  private pending = false;
  private readonly attributes = new Uint8Array(136);
  private readonly attributesView = new DataView(this.attributes.buffer);

  constructor() {
    libs ??= openLibs();
    const { x11, render } = libs;
    this.display = x11.symbols.XOpenDisplay(null);
    if (!this.display) throw new Error("cannot open the X display");
    this.pidAtom = x11.symbols.XInternAtom(this.display, cstr("_NET_WM_PID"), 0);
    const root = x11.symbols.XDefaultRootWindow(this.display);
    this.small = x11.symbols.XCreatePixmap(this.display, root, WIDTH, HEIGHT, 32);
    const argb = render.symbols.XRenderFindStandardFormat(this.display, PICT_STANDARD_ARGB32);
    if (!argb) throw new Error("the X server has no XRender");
    this.smallPicture = render.symbols.XRenderCreatePicture(
      this.display,
      this.small,
      argb,
      0n,
      null,
    );
  }

  /**
   * The picture asked for by the previous call (BGRA bytes, sRGB), or null while there is none;
   * asks for the next one. `pid` is the game's process: its largest window is measured.
   */
  next(pid: number): Uint8Array | null {
    if (this.window?.pid !== pid || !this.current()) this.open(pid);
    if (!this.window) return null;
    const pixels = this.pending ? this.read() : null;
    this.request();
    return pixels;
  }

  get target(): { width: number; height: number } | null {
    return this.window && { width: this.window.width, height: this.window.height };
  }

  close(): void {
    const { x11, render } = libs!;
    this.release();
    render.symbols.XRenderFreePicture(this.display, this.smallPicture);
    x11.symbols.XFreePixmap(this.display, this.small);
    x11.symbols.XCloseDisplay(this.display);
  }

  private request(): void {
    const { x11, render } = libs!;
    const { picture, width, height } = this.window!;
    // Destination pixel -> window pixel, 16.16 fixed point, row major.
    const transform = new Int32Array([
      Math.round(width / WIDTH * 65536), 0, 0,
      0, Math.round(height / HEIGHT * 65536), 0,
      0, 0, 65536,
    ]);
    render.symbols.XRenderSetPictureTransform(this.display, picture, transform);
    render.symbols.XRenderComposite(
      this.display, PICT_OP_SRC, picture, 0n, this.smallPicture,
      0, 0, 0, 0, 0, 0, WIDTH, HEIGHT,
    );
    x11.symbols.XFlush(this.display);
    this.pending = true;
  }

  private read(): Uint8Array | null {
    const { x11 } = libs!;
    this.pending = false;
    const image = x11.symbols.XGetImage(
      this.display, this.small, 0, 0, WIDTH, HEIGHT, ALL_PLANES, Z_PIXMAP,
    );
    if (!image) return null;
    const data = Deno.UnsafePointer.create(new Deno.UnsafePointerView(image).getBigUint64(16));
    const out = new Uint8Array(WIDTH * HEIGHT * 4);
    if (data) {
      new Deno.UnsafePointerView(data).copyInto(out);
      x11.symbols.XFree(data);
    }
    x11.symbols.XFree(image);
    return data ? out : null;
  }

  /** Whether the window is still there and shown; follows its size. */
  private current(): boolean {
    const found = this.describe(this.window!.id);
    if (!found) return false;
    this.window!.width = found.width;
    this.window!.height = found.height;
    return true;
  }

  private open(pid: number): void {
    this.release();
    const { x11, render } = libs!;
    let best: GameWindow | null = null;
    const walk = (parent: bigint) => {
      for (const child of this.children(parent)) {
        if (this.pidOf(child) === pid) {
          const found = this.describe(child);
          if (found && (!best || found.width * found.height > best.width * best.height)) {
            best = found;
          }
        } else walk(child);
      }
    };
    walk(x11.symbols.XDefaultRootWindow(this.display));
    const game = best as GameWindow | null;
    if (!game) return;
    const format = render.symbols.XRenderFindVisualFormat(this.display, game.visual);
    if (!format) return;
    // XRenderPictureAttributes, only `subwindow_mode` set: Proton may draw into a child window.
    const attributes = new Uint8Array(72);
    new DataView(attributes.buffer).setInt32(44, INCLUDE_INFERIORS, true);
    const picture = render.symbols.XRenderCreatePicture(
      this.display, game.id, format, CP_SUBWINDOW_MODE, attributes,
    );
    render.symbols.XRenderSetPictureFilter(this.display, picture, cstr("bilinear"), null, 0);
    this.window = { ...game, pid, picture };
  }

  private release(): void {
    if (this.window) libs!.render.symbols.XRenderFreePicture(this.display, this.window.picture);
    this.window = null;
    this.pending = false;
  }

  /** Size and visual of a window that is shown, or null. */
  private describe(id: bigint): GameWindow | null {
    const view = this.attributesView;
    if (!libs!.x11.symbols.XGetWindowAttributes(this.display, id, this.attributes)) return null;
    const width = view.getInt32(8, true), height = view.getInt32(12, true);
    if (view.getInt32(92, true) !== IS_VIEWABLE || width < 64 || height < 64) return null;
    return { id, width, height, visual: Deno.UnsafePointer.create(view.getBigUint64(24, true)) };
  }

  private children(parent: bigint): bigint[] {
    const { x11 } = libs!;
    const root = new BigUint64Array(1), up = new BigUint64Array(1), list = new BigUint64Array(1);
    const count = new Uint32Array(1);
    if (!x11.symbols.XQueryTree(this.display, parent, root, up, list, count) || !list[0]) return [];
    const pointer = Deno.UnsafePointer.create(list[0])!;
    const ids = [
      ...new BigUint64Array(Deno.UnsafePointerView.getArrayBuffer(pointer, count[0]! * 8)),
    ];
    x11.symbols.XFree(pointer);
    return ids;
  }

  private pidOf(id: bigint): number | null {
    const { x11 } = libs!;
    const type = new BigUint64Array(1), format = new BigUint64Array(1);
    const count = new BigUint64Array(1), rest = new BigUint64Array(1), data = new BigUint64Array(1);
    x11.symbols.XGetWindowProperty(
      this.display, id, this.pidAtom, 0n, 1n, 0, XA_CARDINAL, type, format, count, rest, data,
    );
    const pointer = Deno.UnsafePointer.create(data[0]!);
    if (!pointer) return null;
    const pid = count[0] ? new Deno.UnsafePointerView(pointer).getUint32() : null;
    x11.symbols.XFree(pointer);
    return pid;
  }
}
