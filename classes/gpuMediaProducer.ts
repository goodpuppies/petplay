/**
 * Sends a GL texture to a `petplay-media` worker (`petplay_mediatransport`, "Run") as video frames,
 * with no copy through the CPU: each frame is drawn into one of three linear GBM buffers, whose
 * DMA-BUF descriptor goes over the worker's seqpacket socket. The other direction, receiving frames,
 * is `gpuMediaSocket.ts`; both speak the 64-byte descriptor of `src/source.rs`.
 *
 * Use it in the thread and GL context that draw the picture:
 *
 *     const producer = new GpuMediaProducer(socketPath, width, height);
 *     producer.send(texture);   // each frame; false when the encoder still holds every slot
 *     producer.poll();          // often: sends frames whose drawing has finished, takes slots back
 *
 * Linux with Mesa only. The size is fixed: a new size needs a new producer (and a CLI worker
 * accepts only one size for its lifetime).
 */
import { importDmabufTexture, linearPitch, releaseDmabufTexture } from "./glDmabufTexture.ts";
import type { DmabufTexture } from "./glDmabufTexture.ts";
import { cString, GL, linkProgram, loadGlFunctions } from "./glFunctions.ts";

const MAGIC = 0x50504d31;
const SLOTS = 3;
const DRM_FORMAT_ARGB8888 = 0x34325241;
const GBM_BO_USE_RENDERING = 1 << 2, GBM_BO_USE_LINEAR = 1 << 4;
/** The descriptor's format code for BGRA in memory (`VK_FORMAT_B8G8R8A8_UNORM`). */
const FORMAT_BGRA = 44;
const GL_FRAMEBUFFER = 0x8d40, GL_DRAW_FRAMEBUFFER = 0x8ca9, GL_READ_FRAMEBUFFER = 0x8ca8;
const GL_DRAW_FRAMEBUFFER_BINDING = 0x8ca6, GL_READ_FRAMEBUFFER_BINDING = 0x8caa;
const GL_FRAMEBUFFER_SRGB = 0x8db9, GL_SCISSOR_TEST = 0x0c11, GL_DEPTH_TEST = 0x0b71;
const GL_ALREADY_SIGNALED = 0x911a, GL_CONDITION_SATISFIED = 0x911c, GL_WAIT_FAILED = 0x911d;
const EAGAIN = 11, EINTR = 4;

const VERTEX = `#version 330
out vec2 uv;
void main() {
  uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;
// Video rows run top to bottom and GL's bottom to top; the buffer holds BGRA.
const FRAGMENT = `#version 330
in vec2 uv;
uniform sampler2D picture;
out vec4 color;
void main() {
  color = vec4(texture(picture, vec2(uv.x, 1.0 - uv.y)).bgr, 1.0);
}`;

function openLibraries() {
  const gl = Deno.dlopen("libGL.so.1", {
    glGenFramebuffers: { parameters: ["i32", "buffer"], result: "void" },
    glDeleteFramebuffers: { parameters: ["i32", "buffer"], result: "void" },
    glBindFramebuffer: { parameters: ["u32", "u32"], result: "void" },
    glFramebufferTexture2D: { parameters: ["u32", "u32", "u32", "u32", "i32"], result: "void" },
    glCheckFramebufferStatus: { parameters: ["u32"], result: "u32" },
    glViewport: { parameters: ["i32", "i32", "i32", "i32"], result: "void" },
    glDrawArrays: { parameters: ["u32", "i32", "i32"], result: "void" },
    glFenceSync: { parameters: ["u32", "u32"], result: "pointer" },
    glClientWaitSync: { parameters: ["pointer", "u32", "u64"], result: "u32" },
    glDeleteSync: { parameters: ["pointer"], result: "void" },
    glFlush: { parameters: [], result: "void" },
  });
  const gbm = Deno.dlopen("libgbm.so.1", {
    gbm_create_device: { parameters: ["i32"], result: "pointer" },
    gbm_device_destroy: { parameters: ["pointer"], result: "void" },
    gbm_bo_create: { parameters: ["pointer", "u32", "u32", "u32", "u32"], result: "pointer" },
    gbm_bo_destroy: { parameters: ["pointer"], result: "void" },
    gbm_bo_get_fd: { parameters: ["pointer"], result: "i32" },
    gbm_bo_get_stride: { parameters: ["pointer"], result: "u32" },
  });
  const libc = Deno.dlopen("libc.so.6", {
    open: { parameters: ["buffer", "i32"], result: "i32" },
    close: { parameters: ["i32"], result: "i32" },
    socket: { parameters: ["i32", "i32", "i32"], result: "i32" },
    connect: { parameters: ["i32", "buffer", "u32"], result: "i32" },
    sendmsg: { parameters: ["i32", "buffer", "i32"], result: "isize" },
    recv: { parameters: ["i32", "buffer", "usize", "i32"], result: "isize" },
    clock_gettime: { parameters: ["i32", "buffer"], result: "i32" },
    __errno_location: { parameters: [], result: "pointer" },
  });
  return { gl, gbm, libc };
}

type Slot = {
  buffer: Deno.PointerObject;
  texture: DmabufTexture;
  framebuffer: number;
  pitch: number;
  state: "free" | "drawing" | "sent";
  fence: Deno.PointerValue;
  sequence: bigint;
  timestamp: bigint;
};

export class GpuMediaProducer {
  private readonly libs = openLibraries();
  private readonly gl = loadGlFunctions();
  private readonly slots: Slot[] = [];
  private device: Deno.PointerValue = null;
  private deviceFd = -1;
  private socket = -1;
  private program = 0;
  private vao = 0;
  private sequence = 0n;
  private disposed = false;

  constructor(socketPath: string, readonly width: number, readonly height: number) {
    if (Deno.build.os !== "linux") throw new Error("GPU frame handoff needs Linux");
    if (width % 2 || height % 2 || width < 16 || height < 16 || width > 8192 || height > 8192) {
      throw new Error(`unsupported video size ${width}×${height}`);
    }
    try {
      this.connect(socketPath);
      this.program = linkProgram(this.gl, VERTEX, FRAGMENT);
      const ids = new Uint32Array(1);
      this.gl.glGenVertexArrays(1, ids);
      this.vao = ids[0];
      const { libc, gbm } = this.libs;
      this.deviceFd = libc.symbols.open(cString("/dev/dri/renderD128"), 2 | 0x80000);
      if (this.deviceFd < 0) throw new Error(`open the render node: errno ${this.errno()}`);
      this.device = gbm.symbols.gbm_create_device(this.deviceFd);
      if (!this.device) throw new Error("gbm_create_device failed");
      for (let i = 0; i < SLOTS; i++) this.slots.push(this.createSlot());
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /** Draw `texture` into a free slot. False when there is none: the encoder is behind, skip. */
  send(texture: number): boolean {
    const slot = this.slots.find((s) => s.state === "free");
    if (!slot) return false;
    const gl = this.gl, x = this.libs.gl.symbols;
    const get = (name: number) => {
      const value = new Int32Array(4);
      gl.glGetIntegerv(name, value);
      return value;
    };
    const draw = get(GL_DRAW_FRAMEBUFFER_BINDING)[0], read = get(GL_READ_FRAMEBUFFER_BINDING)[0];
    const viewport = get(GL.VIEWPORT), program = get(GL.CURRENT_PROGRAM)[0];
    const vao = get(GL.VERTEX_ARRAY_BINDING)[0], unit = get(GL.ACTIVE_TEXTURE)[0];
    const states = [GL.BLEND, GL.CULL_FACE, GL_DEPTH_TEST, GL_SCISSOR_TEST, GL_FRAMEBUFFER_SRGB]
      .map((name) => [name, gl.glIsEnabled(name) !== 0] as const);
    for (const [name] of states) gl.glDisable(name);
    gl.glActiveTexture(GL.TEXTURE0);
    const bound = get(GL.TEXTURE_BINDING_2D)[0];
    x.glBindFramebuffer(GL_FRAMEBUFFER, slot.framebuffer);
    x.glViewport(0, 0, this.width, this.height);
    gl.glUseProgram(this.program);
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    gl.glBindVertexArray(this.vao);
    x.glDrawArrays(GL.TRIANGLES, 0, 3);
    slot.fence = x.glFenceSync(0x9117 /* GL_SYNC_GPU_COMMANDS_COMPLETE */, 0);
    x.glFlush();
    slot.timestamp = this.now();
    slot.state = "drawing";
    x.glBindFramebuffer(GL_DRAW_FRAMEBUFFER, draw);
    x.glBindFramebuffer(GL_READ_FRAMEBUFFER, read);
    x.glViewport(viewport[0], viewport[1], viewport[2], viewport[3]);
    gl.glBindTexture(GL.TEXTURE_2D, bound);
    gl.glActiveTexture(unit);
    gl.glUseProgram(program);
    gl.glBindVertexArray(vao);
    for (const [name, on] of states) if (on) gl.glEnable(name);
    return true;
  }

  /** Hand finished frames to the worker and take released slots back. True while any is in flight. */
  poll(): boolean {
    this.collect();
    const drawing = this.slots.filter((s) => s.state === "drawing")
      .sort((a, b) => a.timestamp < b.timestamp ? -1 : 1);
    for (const slot of drawing) {
      const x = this.libs.gl.symbols;
      const status = x.glClientWaitSync(slot.fence, 1, 0n);
      if (status === GL_WAIT_FAILED) throw new Error("glClientWaitSync failed");
      if (status !== GL_ALREADY_SIGNALED && status !== GL_CONDITION_SATISFIED) break;
      x.glDeleteSync(slot.fence);
      slot.fence = null;
      this.hand(slot);
    }
    return this.slots.some((s) => s.state !== "free");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const { gl, gbm, libc } = this.libs;
    if (this.socket >= 0) libc.symbols.close(this.socket);
    for (const slot of this.slots) {
      if (slot.fence) gl.symbols.glDeleteSync(slot.fence);
      gl.symbols.glDeleteFramebuffers(1, new Uint32Array([slot.framebuffer]));
      releaseDmabufTexture(slot.texture);
      gbm.symbols.gbm_bo_destroy(slot.buffer);
    }
    if (this.device) gbm.symbols.gbm_device_destroy(this.device);
    if (this.deviceFd >= 0) libc.symbols.close(this.deviceFd);
    if (this.vao) this.gl.glDeleteVertexArrays(1, new Uint32Array([this.vao]));
    if (this.program) this.gl.glDeleteProgram(this.program);
    gl.close();
    gbm.close();
    libc.close();
  }

  private errno(): number {
    return new Deno.UnsafePointerView(this.libs.libc.symbols.__errno_location()!).getInt32();
  }

  /** CLOCK_MONOTONIC in nanoseconds, the worker's clock. */
  private now(): bigint {
    const time = new BigInt64Array(2);
    this.libs.libc.symbols.clock_gettime(1, time);
    return time[0] * 1_000_000_000n + time[1];
  }

  private connect(path: string): void {
    const encoded = new TextEncoder().encode(path);
    if (encoded.length >= 108 || encoded.includes(0)) throw new Error("invalid media socket path");
    const { libc } = this.libs;
    this.socket = libc.symbols.socket(1, 5 | 0x80000, 0); // AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC
    if (this.socket < 0) throw new Error(`socket: errno ${this.errno()}`);
    const address = new Uint8Array(110);
    new DataView(address.buffer).setUint16(0, 1, true);
    address.set(encoded, 2);
    if (libc.symbols.connect(this.socket, address, address.length) < 0) {
      throw new Error(`connect ${path}: errno ${this.errno()}`);
    }
  }

  private createSlot(): Slot {
    const { gbm, gl } = this.libs;
    const { width, height } = this;
    const buffer = gbm.symbols.gbm_bo_create(
      this.device,
      width,
      height,
      DRM_FORMAT_ARGB8888,
      GBM_BO_USE_RENDERING | GBM_BO_USE_LINEAR,
    );
    if (!buffer) throw new Error("gbm_bo_create failed");
    let texture: DmabufTexture | null = null;
    try {
      const pitch = gbm.symbols.gbm_bo_get_stride(buffer);
      if (pitch !== linearPitch(width)) {
        throw new Error(`GBM pitch ${pitch}, but GL lays the texture out with ${linearPitch(width)}`);
      }
      const fd = gbm.symbols.gbm_bo_get_fd(buffer);
      if (fd < 0) throw new Error("gbm_bo_get_fd failed");
      texture = importDmabufTexture(fd, width, height);
      const ids = new Uint32Array(1), previous = new Int32Array(1);
      this.gl.glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, previous);
      gl.symbols.glGenFramebuffers(1, ids);
      gl.symbols.glBindFramebuffer(GL_FRAMEBUFFER, ids[0]);
      gl.symbols.glFramebufferTexture2D(GL_FRAMEBUFFER, 0x8ce0, GL.TEXTURE_2D, texture.texture, 0);
      const status = gl.symbols.glCheckFramebufferStatus(GL_FRAMEBUFFER);
      gl.symbols.glBindFramebuffer(GL_FRAMEBUFFER, previous[0]);
      if (status !== 0x8cd5) throw new Error(`media framebuffer incomplete: 0x${status.toString(16)}`);
      return {
        buffer,
        texture,
        framebuffer: ids[0],
        pitch,
        state: "free",
        fence: null,
        sequence: 0n,
        timestamp: 0n,
      };
    } catch (error) {
      if (texture) releaseDmabufTexture(texture);
      gbm.symbols.gbm_bo_destroy(buffer);
      throw error;
    }
  }

  /** The frame's pixels are complete, so it goes without a fence (flag 1, one descriptor). */
  private hand(slot: Slot): void {
    const { libc, gbm } = this.libs;
    slot.sequence = ++this.sequence;
    const frame = new Uint8Array(64), v = new DataView(frame.buffer);
    v.setUint32(0, MAGIC, true);
    v.setUint32(4, 1, true);
    v.setUint32(8, this.slots.indexOf(slot), true);
    v.setUint32(12, 1, true);
    v.setBigUint64(16, slot.sequence, true);
    v.setBigUint64(24, slot.timestamp, true);
    v.setUint32(32, this.width, true);
    v.setUint32(36, this.height, true);
    v.setUint32(40, slot.pitch, true);
    v.setUint32(56, FORMAT_BGRA, true);
    const fd = gbm.symbols.gbm_bo_get_fd(slot.buffer);
    if (fd < 0) throw new Error("gbm_bo_get_fd failed");
    const address = (b: Uint8Array<ArrayBuffer> | BigUint64Array<ArrayBuffer>) =>
      Deno.UnsafePointer.value(Deno.UnsafePointer.of(b));
    const iov = new BigUint64Array([address(frame), 64n]);
    const control = new Uint8Array(24), c = new DataView(control.buffer);
    c.setBigUint64(0, 20n, true); // CMSG_LEN(sizeof(int))
    c.setInt32(8, 1, true); // SOL_SOCKET
    c.setInt32(12, 1, true); // SCM_RIGHTS
    c.setInt32(16, fd, true);
    const message = new Uint8Array(56), m = new DataView(message.buffer);
    m.setBigUint64(16, address(iov), true);
    m.setBigUint64(24, 1n, true);
    m.setBigUint64(32, address(control), true);
    m.setBigUint64(40, 24n, true);
    const sent = Number(libc.symbols.sendmsg(this.socket, message, 0x4000 | 0x40));
    const error = sent < 0 ? this.errno() : 0;
    libc.symbols.close(fd);
    if (sent !== 64) throw new Error(`send a GPU frame: errno ${error}`);
    slot.state = "sent";
  }

  private collect(): void {
    const ack = new Uint8Array(16), v = new DataView(ack.buffer);
    for (;;) {
      const n = Number(this.libs.libc.symbols.recv(this.socket, ack, 16n, 0x40));
      if (n < 0) {
        const error = this.errno();
        if (error === EAGAIN || error === EINTR) return;
        throw new Error(`media worker: errno ${error}`);
      }
      if (n === 0) throw new Error("the media worker closed the connection");
      const slot = this.slots[v.getUint32(4, true)];
      if (
        n !== 16 || v.getUint32(0, true) !== MAGIC || slot?.state !== "sent" ||
        slot.sequence !== v.getBigUint64(8, true)
      ) throw new Error("unexpected answer from the media worker");
      slot.state = "free";
    }
  }
}
