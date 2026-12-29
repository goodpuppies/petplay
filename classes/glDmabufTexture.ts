/**
 * Import a foreign linear DMA-BUF (the compositor's screen-capture buffer) into the current GL
 * context as a texture, through GL_EXT_memory_object_fd: the way the shared bank slots are
 * imported (`native/overlayPresenter/src/dmabuf_banks.zig`), but with no copy of our own.
 *
 * Only linear BGRA/BGRx single-plane buffers whose row pitch is the one GL gives a linear texture
 * of that width (`linearPitch`); the import has no pitch parameter. The texture swizzles BGRA
 * memory to RGBA with opaque alpha, so it samples like any RGBA texture. It is the compositor's
 * buffer: read it, never render into it.
 */
import * as gl from "../submodules/gluten/api/gl4.6.ts";

const GL_TEXTURE_TILING_EXT = 0x9580;
const GL_DEDICATED_MEMORY_OBJECT_EXT = 0x9581;
const GL_LINEAR_TILING_EXT = 0x9585;
const GL_HANDLE_TYPE_OPAQUE_FD_EXT = 0x9586;
const SEEK_END = 2;

const procDefinitions = {
  glCreateMemoryObjectsEXT: { parameters: ["i32", "buffer"], result: "void" },
  glDeleteMemoryObjectsEXT: { parameters: ["i32", "buffer"], result: "void" },
  glMemoryObjectParameterivEXT: { parameters: ["u32", "u32", "buffer"], result: "void" },
  glImportMemoryFdEXT: { parameters: ["u32", "u64", "u32", "i32"], result: "void" },
  glTexStorageMem2DEXT: {
    parameters: ["u32", "i32", "u32", "i32", "i32", "u32", "u64"],
    result: "void",
  },
} as const;

type Procs = {
  [K in keyof typeof procDefinitions]: Deno.UnsafeFnPointer<(typeof procDefinitions)[K]>;
};

let loaded: { procs: Procs; close: (fd: number) => number; lseek: (fd: number) => bigint } | null =
  null;
let loadError: string | null = null;

function load() {
  if (loaded || loadError) return loaded;
  try {
    const libGl = Deno.dlopen("libGL.so.1", {
      glXGetProcAddressARB: { parameters: ["buffer"], result: "pointer" },
    } as const);
    const procs = {} as Record<string, unknown>;
    for (const [name, definition] of Object.entries(procDefinitions)) {
      const pointer = libGl.symbols.glXGetProcAddressARB(new TextEncoder().encode(`${name}\0`));
      if (!pointer) throw new Error(`${name} unavailable`);
      procs[name] = new Deno.UnsafeFnPointer(
        pointer as Deno.PointerObject<typeof definition>,
        definition,
      );
    }
    const libc = Deno.dlopen("libc.so.6", {
      close: { parameters: ["i32"], result: "i32" },
      lseek: { parameters: ["i32", "i64", "i32"], result: "i64" },
    } as const);
    loaded = {
      procs: procs as Procs,
      close: (fd) => libc.symbols.close(fd),
      lseek: (fd) => BigInt(libc.symbols.lseek(fd, 0n, SEEK_END)),
    };
  } catch (error) {
    loadError = error instanceof Error ? error.message : String(error);
  }
  return loaded;
}

/** The row pitch GL (Mesa radeonsi) lays a linear RGBA8 texture of this width out with. */
export function linearPitch(width: number): number {
  return Math.ceil((width * 4) / 256) * 256;
}

export type DmabufTexture = { texture: number; memoryObject: number; width: number; height: number };

/**
 * Import `fd` (taken in every case: GL owns it on success, it is closed on failure) as a
 * `width`×`height` texture in the current context. Throws with the reason on failure.
 */
export function importDmabufTexture(fd: number, width: number, height: number): DmabufTexture {
  const lib = load();
  if (!lib) throw new Error(`GL_EXT_memory_object_fd: ${loadError}`);
  const size = lib.lseek(fd);
  if (size <= 0n) {
    lib.close(fd);
    throw new Error("cannot size the DMA-BUF");
  }
  while (gl.GetError() !== gl.NO_ERROR) { /* clear stale errors */ }
  const ids = new Uint32Array(1);
  lib.procs.glCreateMemoryObjectsEXT.call(1, ids);
  const memoryObject = ids[0];
  lib.procs.glMemoryObjectParameterivEXT.call(
    memoryObject,
    GL_DEDICATED_MEMORY_OBJECT_EXT,
    new Int32Array([gl.TRUE]),
  );
  lib.procs.glImportMemoryFdEXT.call(memoryObject, size, GL_HANDLE_TYPE_OPAQUE_FD_EXT, fd);
  let error = gl.GetError();
  if (error !== gl.NO_ERROR) {
    lib.procs.glDeleteMemoryObjectsEXT.call(1, ids);
    lib.close(fd);
    throw new Error(`glImportMemoryFdEXT: GL error ${error}`);
  }
  const previous = new Int32Array(1);
  gl.GetIntegerv(gl.TEXTURE_BINDING_2D, previous);
  gl.GenTextures(1, ids);
  const texture = ids[0];
  gl.BindTexture(gl.TEXTURE_2D, texture);
  gl.TexParameteri(gl.TEXTURE_2D, GL_TEXTURE_TILING_EXT, GL_LINEAR_TILING_EXT);
  gl.TexParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.TexParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.TexParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.TexParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  lib.procs.glTexStorageMem2DEXT.call(gl.TEXTURE_2D, 1, gl.RGBA8, width, height, memoryObject, 0n);
  // BGRA in memory read as RGBA8: swap red and blue; BGRx leaves alpha undefined, so ignore it.
  gl.TexParameteri(gl.TEXTURE_2D, gl.TEXTURE_SWIZZLE_R, gl.BLUE);
  gl.TexParameteri(gl.TEXTURE_2D, gl.TEXTURE_SWIZZLE_B, gl.RED);
  gl.TexParameteri(gl.TEXTURE_2D, gl.TEXTURE_SWIZZLE_A, gl.ONE);
  gl.BindTexture(gl.TEXTURE_2D, previous[0]);
  error = gl.GetError();
  if (error !== gl.NO_ERROR) {
    releaseDmabufTexture({ texture, memoryObject, width, height });
    throw new Error(`glTexStorageMem2DEXT: GL error ${error}`);
  }
  return { texture, memoryObject, width, height };
}

/** The buffer's bytes as they are in memory (BGRA), top row first. Waits for the GPU. */
export function readDmabufTexture(texture: number, out: Uint8Array<ArrayBuffer>): void {
  const previous = new Int32Array(1);
  gl.GetIntegerv(gl.TEXTURE_BINDING_2D, previous);
  gl.BindTexture(gl.TEXTURE_2D, texture);
  // The swizzle is only for sampling: RGBA here is the memory's own order.
  gl.GetTexImage(gl.TEXTURE_2D, 0, gl.RGBA, gl.UNSIGNED_BYTE, out);
  gl.BindTexture(gl.TEXTURE_2D, previous[0]);
}

/** Free an imported texture, in the context that imported it. */
export function releaseDmabufTexture(imported: DmabufTexture): void {
  const lib = load();
  if (!lib) return;
  gl.DeleteTextures(1, new Uint32Array([imported.texture]));
  lib.procs.glDeleteMemoryObjectsEXT.call(1, new Uint32Array([imported.memoryObject]));
}
