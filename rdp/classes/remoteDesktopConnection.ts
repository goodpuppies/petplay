/** A viewer's connection to a computer that offers its desktop (`remoteDesktopHost.ts`). */
import { type HostHello, REMOTE_DESKTOP_PATH } from "./remoteDesktopHost.ts";

const OPEN_MS = 10_000;
/** Starting a feed may wait for someone at the computer to allow the capture. */
const REPLY_MS = 60_000;

export class RemoteDesktopConnection {
  readonly closed: Promise<void>;
  #next = 1;
  #waiting = new Map<number, { resolve: (value: unknown) => void; reject: (e: Error) => void }>();

  private constructor(private readonly socket: WebSocket, readonly hello: HostHello) {
    this.closed = new Promise((resolve) => {
      socket.onclose = () => {
        for (const { reject } of this.#waiting.values()) reject(new Error("Computer disconnected"));
        this.#waiting.clear();
        resolve();
      };
    });
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data) as { id?: number; result?: unknown; error?: string };
      const waiting = message.id == null ? undefined : this.#waiting.get(message.id);
      if (!waiting) return;
      this.#waiting.delete(message.id!);
      if (message.error != null) waiting.reject(new Error(message.error));
      else waiting.resolve(message.result);
    };
  }

  /** `url` is the computer's, `ws://address:port`. */
  static open(url: string): Promise<RemoteDesktopConnection> {
    const socket = new WebSocket(`${url}${REMOTE_DESKTOP_PATH}`);
    return new Promise((resolve, reject) => {
      const fail = (why: string) => {
        clearTimeout(timer);
        socket.close();
        reject(new Error(why));
      };
      const timer = setTimeout(() => fail("no answer"), OPEN_MS);
      socket.onerror = (event) => fail((event as ErrorEvent).message || "connection failed");
      socket.onclose = () => fail("connection refused");
      socket.onmessage = (event) => {
        const hello = JSON.parse(event.data)?.hello as HostHello | undefined;
        if (typeof hello?.machine !== "string" || !hello.machine) return fail("not a PetPlay");
        clearTimeout(timer);
        socket.onerror = null;
        resolve(new RemoteDesktopConnection(socket, hello));
      };
    });
  }

  call<T>(type: string, payload: unknown = null): Promise<T> {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Computer disconnected"));
    }
    const id = this.#next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new Error(`No answer to ${type}`));
      }, REPLY_MS);
      this.#waiting.set(id, {
        resolve: (value) => (clearTimeout(timer), resolve(value as T)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.socket.send(JSON.stringify({ id, type, payload }));
    });
  }

  /** Without a reply, for input. */
  send(type: string, payload: unknown): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type, payload }));
  }

  close(): void {
    this.socket.close();
  }
}
