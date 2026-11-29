/**
 * The receiving end of the capture helper's DMA-BUF frame socket (`screen-streamer`'s
 * `dmabuf_sink.rs`, which documents the wire format): the compositor's own capture buffers, lent
 * to us without a copy. We listen on an AF_UNIX SOCK_SEQPACKET path, the helper connects
 * (`frameDmabufSocket`), and a restarted helper connects again.
 *
 * Each frame carries one descriptor the consumer owns (pass it on or `closeFd` it) and must be
 * returned with `release` once the GPU has finished reading it, not merely been told to: until
 * then the compositor will not render into that buffer.
 */
const MAGIC = 0x31445050;
const HEADER = 64;
const AF_UNIX = 1;
const SOCK_SEQPACKET = 5;
const SOCK_CLOEXEC = 0x80000;
const MSG_DONTWAIT = 0x40;
const MSG_NOSIGNAL = 0x4000;
const MSG_CMSG_CLOEXEC = 0x40000000;
const SHUT_RDWR = 2;
const EAGAIN = 11;
const EINTR = 4;

export const DRM_FORMAT_ARGB8888 = 0x34325241;
export const DRM_FORMAT_XRGB8888 = 0x34325258;

export type DmabufFrame = {
  sequence: bigint;
  /** CLOCK_MONOTONIC nanoseconds at capture. */
  timestamp: bigint;
  width: number;
  height: number;
  fourcc: number;
  modifier: bigint;
  offset: number;
  stride: number;
  fd: number;
  /** Identifies the compositor buffer across frames (its inode), to import each one once. */
  buffer: bigint;
};

const libcSymbols = {
  socket: { parameters: ["i32", "i32", "i32"], result: "i32" },
  bind: { parameters: ["i32", "buffer", "u32"], result: "i32" },
  listen: { parameters: ["i32", "i32"], result: "i32" },
  accept4: { parameters: ["i32", "pointer", "pointer", "i32"], result: "i32", nonblocking: true },
  recvmsg_blocking: { name: "recvmsg", parameters: ["i32", "buffer", "i32"], result: "isize", nonblocking: true },
  recvmsg: { parameters: ["i32", "buffer", "i32"], result: "isize" },
  send: { parameters: ["i32", "buffer", "usize", "i32"], result: "isize" },
  shutdown: { parameters: ["i32", "i32"], result: "i32" },
  close: { parameters: ["i32"], result: "i32" },
  unlink: { parameters: ["buffer"], result: "i32" },
  fstat: { parameters: ["i32", "buffer"], result: "i32" },
  __errno_location: { parameters: [], result: "pointer" },
} as const;

type Libc = Deno.DynamicLibrary<typeof libcSymbols>;

/** One `recvmsg` call's buffers, kept alive while a blocking call holds them on another thread. */
class Message {
  readonly bytes = new Uint8Array(HEADER);
  readonly control = new Uint8Array(64);
  readonly iov = new BigUint64Array(2);
  readonly header = new Uint8Array(56);
  constructor() {
    this.iov[0] = Deno.UnsafePointer.value(Deno.UnsafePointer.of(this.bytes));
    this.iov[1] = BigInt(HEADER);
  }
  reset(): void {
    const view = new DataView(this.header.buffer);
    this.header.fill(0);
    view.setBigUint64(16, Deno.UnsafePointer.value(Deno.UnsafePointer.of(this.iov)), true);
    view.setBigUint64(24, 1n, true);
    view.setBigUint64(32, Deno.UnsafePointer.value(Deno.UnsafePointer.of(this.control)), true);
    view.setBigUint64(40, BigInt(this.control.length), true);
  }
}

export class DmabufFrameReceiver {
  #libc: Libc;
  #listener: number;
  #connection = -1;
  #closed = false;
  #message = new Message();
  #stat = new Uint8Array(144);
  #lastSequence = 0n;
  framesReceived = 0;

  private constructor(libc: Libc, listener: number, readonly path: string) {
    this.#libc = libc;
    this.#listener = listener;
  }

  /** Listen on a fresh socket under the runtime directory. Linux, 64-bit only. */
  static start(path = defaultSocketPath()): DmabufFrameReceiver {
    if (Deno.build.os !== "linux" || !["x86_64", "aarch64"].includes(Deno.build.arch)) {
      throw new Error("DMA-BUF frames need 64-bit Linux");
    }
    const libc = Deno.dlopen("libc.so.6", libcSymbols);
    const encoded = new TextEncoder().encode(path);
    if (encoded.length >= 108 || encoded.includes(0)) {
      libc.close();
      throw new Error(`invalid frame socket path ${path}`);
    }
    libc.symbols.unlink(cString(path));
    const listener = libc.symbols.socket(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0);
    if (listener < 0) {
      const errno = errnoOf(libc);
      libc.close();
      throw new Error(`socket: errno ${errno}`);
    }
    const address = new Uint8Array(110);
    new DataView(address.buffer).setUint16(0, AF_UNIX, true);
    address.set(encoded, 2);
    if (
      libc.symbols.bind(listener, address, address.length) < 0 ||
      libc.symbols.listen(listener, 1) < 0
    ) {
      const errno = errnoOf(libc);
      libc.symbols.close(listener);
      libc.close();
      throw new Error(`listen on ${path}: errno ${errno}`);
    }
    return new DmabufFrameReceiver(libc, listener, path);
  }

  get connected(): boolean {
    return this.#connection >= 0;
  }

  /**
   * The next frame: waits for the helper to connect and send. Null once closed. A helper that
   * disconnects is waited for again.
   */
  async next(): Promise<DmabufFrame | null> {
    while (!this.#closed) {
      if (this.#connection < 0) {
        const fd = await this.#libc.symbols.accept4(this.#listener, null, null, SOCK_CLOEXEC);
        if (this.#closed) {
          if (fd >= 0) this.#libc.symbols.close(fd);
          return null;
        }
        if (fd < 0) {
          const errno = this.#errno();
          if (errno === EINTR || errno === EAGAIN) continue;
          throw new Error(`accept frame socket: errno ${errno}`);
        }
        this.#connection = fd;
        this.#lastSequence = 0n;
      }
      const message = this.#message;
      message.reset();
      const n = Number(
        await this.#libc.symbols.recvmsg_blocking(this.#connection, message.header, MSG_CMSG_CLOEXEC),
      );
      if (this.#closed) return null;
      if (n < 0 && (this.#errno() === EINTR || this.#errno() === EAGAIN)) continue;
      if (n <= 0) {
        this.#dropConnection();
        continue;
      }
      return this.#parse(n);
    }
    return null;
  }

  /** A frame already queued behind the last one, without waiting; null if none. */
  poll(): DmabufFrame | null {
    if (this.#closed || this.#connection < 0) return null;
    const message = this.#message;
    message.reset();
    const n = Number(
      this.#libc.symbols.recvmsg(this.#connection, message.header, MSG_DONTWAIT | MSG_CMSG_CLOEXEC),
    );
    if (n < 0) {
      const errno = this.#errno();
      if (errno === EAGAIN || errno === EINTR) return null;
      this.#dropConnection();
      return null;
    }
    if (n === 0) {
      this.#dropConnection();
      return null;
    }
    return this.#parse(n);
  }

  /** Return a frame's buffer to the compositor. Its GPU reads must be complete. */
  release(frame: DmabufFrame): void {
    if (this.#connection < 0) return;
    const ack = new Uint8Array(16);
    const view = new DataView(ack.buffer);
    view.setUint32(0, MAGIC, true);
    view.setBigUint64(8, frame.sequence, true);
    if (Number(this.#libc.symbols.send(this.#connection, ack, 16n, MSG_DONTWAIT | MSG_NOSIGNAL)) !== 16) {
      this.#dropConnection();
    }
  }

  closeFd(fd: number): void {
    if (fd >= 0) this.#libc.symbols.close(fd);
  }

  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Synchronous, so it completes in an actor's shutdown before its worker is terminated. The
   * shutdowns wake the blocking accept/recvmsg on their threads, which then see `closed`. libc
   * stays loaded: those calls may still be returning.
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#libc.symbols.shutdown(this.#listener, SHUT_RDWR);
    if (this.#connection >= 0) this.#libc.symbols.shutdown(this.#connection, SHUT_RDWR);
    this.#libc.symbols.close(this.#listener);
    if (this.#connection >= 0) this.#libc.symbols.close(this.#connection);
    this.#connection = -1;
    this.#libc.symbols.unlink(cString(this.path));
  }

  #dropConnection(): void {
    if (this.#connection < 0) return;
    this.#libc.symbols.close(this.#connection);
    this.#connection = -1;
  }

  #errno(): number {
    return errnoOf(this.#libc);
  }

  #parse(n: number): DmabufFrame | null {
    const message = this.#message;
    const header = new DataView(message.header.buffer);
    const control = new DataView(message.control.buffer);
    const fds: number[] = [];
    const controlLength = Number(header.getBigUint64(40, true));
    for (let at = 0; at + 16 <= controlLength;) {
      const length = Number(control.getBigUint64(at, true));
      if (length < 16 || at + length > controlLength) break;
      if (control.getInt32(at + 8, true) === 1 && control.getInt32(at + 12, true) === 1) {
        for (let offset = at + 16; offset + 4 <= at + length; offset += 4) {
          fds.push(control.getInt32(offset, true));
        }
      }
      at += Math.ceil(length / 8) * 8;
    }
    const h = new DataView(message.bytes.buffer);
    const u32 = (at: number) => h.getUint32(at, true);
    const sequence = h.getBigUint64(8, true);
    const valid = n === HEADER && fds.length === 1 && u32(0) === MAGIC && u32(4) === 1 &&
      u32(36) === 1 && sequence > this.#lastSequence;
    if (!valid) {
      for (const fd of fds) this.#libc.symbols.close(fd);
      // Unknown or out-of-order messages mean we do not speak the helper's protocol.
      this.#dropConnection();
      return null;
    }
    this.#lastSequence = sequence;
    this.framesReceived++;
    const fd = fds[0];
    let buffer = -1n;
    if (this.#libc.symbols.fstat(fd, this.#stat) === 0) {
      buffer = new DataView(this.#stat.buffer).getBigUint64(8, true); // st_ino (x86_64, aarch64)
    }
    return {
      sequence,
      timestamp: h.getBigUint64(16, true),
      width: u32(24),
      height: u32(28),
      fourcc: u32(32),
      modifier: h.getBigUint64(40, true),
      offset: u32(48),
      stride: u32(52),
      fd,
      buffer,
    };
  }
}

function errnoOf(libc: Libc): number {
  return new Deno.UnsafePointerView(libc.symbols.__errno_location()!).getInt32();
}

function cString(text: string): Uint8Array {
  return new TextEncoder().encode(`${text}\0`);
}

function defaultSocketPath(): string {
  const dir = Deno.env.get("XDG_RUNTIME_DIR") || "/tmp";
  return `${dir}/petplay-desktop-frames-${Deno.pid}-${crypto.randomUUID().slice(0, 8)}.sock`;
}
