import { getRaylibLibraryPath } from "./nativeLibraryPaths.ts";

const RL_OPENGL_ES_30 = 6;

let gles: boolean | null = null;

/**
 * Whether raylib was built for OpenGL ES 3 (`build:raylib --gles`), as on Android. That build has no
 * windows, and turns `#version 330` shaders into ES ones as it compiles them.
 */
export function raylibUsesGles(): boolean {
  if (gles != null) return gles;
  // The build decides this, so it can be read before there is a context.
  const library = Deno.dlopen(getRaylibLibraryPath(), {
    rlGetVersion: { parameters: [], result: "i32" },
  });
  gles = library.symbols.rlGetVersion() === RL_OPENGL_ES_30;
  library.close();
  return gles;
}

/** The system's OpenGL ES 3 library. */
export const GLES_LIBRARY = Deno.build.os === "android" ? "libGLESv3.so" : "libGLESv2.so.2";
