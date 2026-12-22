/**
 * OpenGL for avatar drawing beyond what `glFunctions.ts` takes from raylib: more shader stages, float and 3D
 * textures, sampler objects, clip control, multisampled targets. Linux only, like the avatar programs themselves.
 */
import { cString, type GlFunctions } from "./glFunctions.ts";

function open() {
  const u = "u32", i = "i32", f = "f32", v = "void", b = "buffer", p = "pointer";
  const fn = <const P extends readonly Deno.NativeType[], R extends Deno.NativeResultType>(parameters: P, result: R) => ({ parameters, result });
  return Deno.dlopen("libGL.so.1", {
    glGetActiveUniform: fn([u, u, i, b, b, b, b], v),
    glBindTextures: fn([u, i, b], v),
    glBindSamplers: fn([u, i, b], v),
    glUniformMatrix4fv: fn([i, i, "u8", b], v),
    glUniform1fv: fn([i, i, b], v),
    glUniform2fv: fn([i, i, b], v),
    glUniform3fv: fn([i, i, b], v),
    glUniform4fv: fn([i, i, b], v),
    glUniform1ui: fn([i, u], v),
    glCullFace: fn([u], v),
    glFrontFace: fn([u], v),
    glDepthFunc: fn([u], v),
    glColorMask: fn(["u8", "u8", "u8", "u8"], v),
    glPolygonOffset: fn([f, f], v),
    glStencilFunc: fn([u, i, u], v),
    glStencilOp: fn([u, u, u], v),
    glStencilMask: fn([u], v),
    glGenerateMipmap: fn([u], v),
    glDrawElements: fn([u, i, u, p], v),
    glDrawArrays: fn([u, i, i], v),
    glPatchParameteri: fn([u, i], v),
    glClipControl: fn([u, u], v),
    glProvokingVertex: fn([u], v),
    glGetError: fn([], u),
    glFinish: fn([], v),
    glViewport: fn([i, i, i, i], v),
    glGetFloatv: fn([u, b], v),
    // buffers, vertex arrays
    glCreateBuffers: fn([i, b], v),
    glNamedBufferStorage: fn([u, "isize", b, u], v),
    glNamedBufferSubData: fn([u, "isize", "isize", b], v),
    glBindBufferBase: fn([u, u, u], v),
    glCreateVertexArrays: fn([i, b], v),
    glVertexArrayElementBuffer: fn([u, u], v),
    glVertexArrayVertexBuffer: fn([u, u, u, "isize", i], v),
    glEnableVertexArrayAttrib: fn([u, u], v),
    glVertexArrayAttribFormat: fn([u, u, i, u, "u8", u], v),
    glVertexArrayAttribBinding: fn([u, u, u], v),
    glUniformBlockBinding: fn([u, u, u], v),
    glGetActiveUniformBlockName: fn([u, u, i, b, b], v),
    // textures
    glCreateTextures: fn([u, i, b], v),
    glTextureStorage2D: fn([u, i, u, i, i], v),
    glTextureStorage3D: fn([u, i, u, i, i, i], v),
    glTextureSubImage2D: fn([u, i, i, i, i, i, u, u, b], v),
    glTextureSubImage3D: fn([u, i, i, i, i, i, i, i, u, u, b], v),
    glTextureParameteri: fn([u, u, i], v),
    glTextureParameterf: fn([u, u, f], v),
    glGenerateTextureMipmap: fn([u], v),
    glTextureView: fn([u, u, u, u, u, u, u, u], v),
    glGetTextureImage: fn([u, i, u, u, i, b], v),
    glGetTextureSubImage: fn([u, i, i, i, i, i, i, i, u, u, i, b], v),
    glCreateSamplers: fn([i, b], v),
    glSamplerParameteri: fn([u, u, i], v),
    glBindSampler: fn([u, u], v),
    glDeleteSamplers: fn([i, b], v),
    // framebuffers
    glCreateFramebuffers: fn([i, b], v),
    glDeleteFramebuffers: fn([i, b], v),
    glBindFramebuffer: fn([u, u], v),
    glNamedFramebufferTexture: fn([u, u, u, i], v),
    glCreateRenderbuffers: fn([i, b], v),
    glDeleteRenderbuffers: fn([i, b], v),
    glNamedRenderbufferStorageMultisample: fn([u, i, u, i, i], v),
    glNamedFramebufferRenderbuffer: fn([u, u, u, u], v),
    glCheckNamedFramebufferStatus: fn([u, u], u),
    glClearNamedFramebufferfv: fn([u, u, i, b], v),
    glClearNamedFramebufferfi: fn([u, u, i, f, i], v),
    glBlitNamedFramebuffer: fn([u, u, i, i, i, i, i, i, i, i, u, u], v),
    // timing
    glGenQueries: fn([i, b], v),
    glDeleteQueries: fn([i, b], v),
    glBeginQuery: fn([u, u], v),
    glEndQuery: fn([u], v),
    glGetQueryObjectui64v: fn([u, u, b], v),
  }).symbols;
}

export type AvatarGlFunctions = ReturnType<typeof open>;
let functions: AvatarGlFunctions | undefined;
export const avatarGl = (): AvatarGlFunctions => functions ??= open();

/** A new object name from a `glCreate*`/`glGen*` function. */
export function create(make: (n: number, out: Uint32Array<ArrayBuffer>) => void): number {
  const name = new Uint32Array(1);
  make(1, name);
  return name[0];
}

export type Stages = { vertex: string; fragment: string; hull?: string; domain?: string; geometry?: string };
const STAGE_TYPES = { vertex: 0x8b31, hull: 0x8e88, domain: 0x8e87, geometry: 0x8dd9, fragment: 0x8b30 } as const;

/** Compiles and links any set of stages. Throws with the driver's log. */
export function linkStages(gl: GlFunctions, stages: Stages): number {
  const log = (read: (size: number, length: Int32Array<ArrayBuffer>, out: Uint8Array<ArrayBuffer>) => void) => {
    const out = new Uint8Array(4096), length = new Int32Array(1);
    read(4096, length, out);
    return new TextDecoder().decode(out.subarray(0, length[0]));
  };
  const status = new Int32Array(1), shaders: number[] = [], program = gl.glCreateProgram();
  try {
    for (const [name, type] of Object.entries(STAGE_TYPES)) {
      const source = stages[name as keyof Stages];
      if (!source) continue;
      const shader = gl.glCreateShader(type), text = cString(source);
      shaders.push(shader);
      const pointer = new BigUint64Array([BigInt(Deno.UnsafePointer.value(Deno.UnsafePointer.of(text as Uint8Array<ArrayBuffer>)))]);
      gl.glShaderSource(shader, 1, pointer, new Int32Array([text.length - 1]));
      gl.glCompileShader(shader);
      gl.glGetShaderiv(shader, 0x8b81, status);
      if (!status[0]) throw Error(`${name} stage: ${log((s, l, o) => gl.glGetShaderInfoLog(shader, s, l, o))}`);
      gl.glAttachShader(program, shader);
    }
    gl.glLinkProgram(program);
    gl.glGetProgramiv(program, 0x8b82, status);
    if (!status[0]) throw Error(`link: ${log((s, l, o) => gl.glGetProgramInfoLog(program, s, l, o))}`);
    return program;
  } catch (e) {
    gl.glDeleteProgram(program);
    throw e;
  } finally {
    for (const s of shaders) gl.glDeleteShader(s);
  }
}

/** Unity's GraphicsFormat names as [internal format, format, type, bytes per pixel]. */
export const FORMATS: Record<string, readonly [number, number, number, number]> = {
  R8_UNorm: [0x8229, 0x1903, 0x1401, 1],
  R8G8_UNorm: [0x822b, 0x8227, 0x1401, 2],
  R8G8B8A8_UNorm: [0x8058, 0x1908, 0x1401, 4],
  R8G8B8A8_SRGB: [0x8c43, 0x1908, 0x1401, 4],
  B8G8R8A8_UNorm: [0x8058, 0x80e1, 0x1401, 4],
  B8G8R8A8_SRGB: [0x8c43, 0x80e1, 0x1401, 4],
  R16_UNorm: [0x822a, 0x1903, 0x1403, 2],
  R16G16_UNorm: [0x822c, 0x8227, 0x1403, 4],
  R16G16B16A16_UNorm: [0x805b, 0x1908, 0x1403, 8],
  R16_SFloat: [0x822d, 0x1903, 0x140b, 2],
  R16G16_SFloat: [0x822f, 0x8227, 0x140b, 4],
  R16G16B16A16_SFloat: [0x881a, 0x1908, 0x140b, 8],
  R32_SFloat: [0x822e, 0x1903, 0x1406, 4],
  R32G32_SFloat: [0x8230, 0x8227, 0x1406, 8],
  R32G32B32A32_SFloat: [0x8814, 0x1908, 0x1406, 16],
  B10G11R11_UFloatPack32: [0x8c3a, 0x1907, 0x8c3b, 4],
};
