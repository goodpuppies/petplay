import type { DisplayMouseButton, DisplayMouseSink } from "./mouse.ts";

export const STABLE_CLICK_HOLD_MS = 180;

export type DisplayMousePoint = { x: number; y: number };

export type DisplayDragCoordinatorOptions = {
  stableClickHoldMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
};

type ActiveDisplayDrag = {
  pointerId: number;
  nativeButton: number;
  button: DisplayMouseButton;
  domain: string;
  startSurfaceId: symbol;
  startSink: DisplayMouseSink;
  start: DisplayMousePoint;
  latestSurfaceId: symbol;
  latestSink: DisplayMouseSink;
  latest: DisplayMousePoint;
  timer: ReturnType<typeof setTimeout> | null;
  dragStarted: boolean;
};

/**
 * Coordinates desktop mouse clicks and drags across all mounted `DisplayInstanceFrame`s.
 *
 * Keeping active drag state here (instead of locking a single display mesh with
 * `setPointerCapture`) lets a pointer press started on one display carry seamlessly onto any
 * other display that shares the same desktop `domain`, while keeping unrelated machines isolated
 * and guaranteeing button release if the pointer ends in empty space or on another surface.
 */
export class DisplayDragCoordinator {
  readonly #activeByPointer = new Map<number, ActiveDisplayDrag>();
  readonly #stableClickHoldMs: number;
  readonly #setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly #clearTimer: (timer: ReturnType<typeof setTimeout>) => void;

  constructor(options: DisplayDragCoordinatorOptions = {}) {
    this.#stableClickHoldMs = options.stableClickHoldMs ?? STABLE_CLICK_HOLD_MS;
    this.#setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.#clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  hasActiveDrag(): boolean {
    return this.#activeByPointer.size > 0;
  }

  getLatestCoords(pointerId: number): DisplayMousePoint | null {
    return this.#activeByPointer.get(pointerId)?.latest ?? null;
  }

  pointerDown(params: {
    pointerId: number;
    nativeButton: number;
    button: DisplayMouseButton;
    domain: string;
    surfaceId: symbol;
    sink: DisplayMouseSink;
    coords: DisplayMousePoint;
  }): void {
    const previous = this.#activeByPointer.get(params.pointerId);
    if (previous != null) {
      this.#finishRelease(previous);
    }
    const drag: ActiveDisplayDrag = {
      pointerId: params.pointerId,
      nativeButton: params.nativeButton,
      button: params.button,
      domain: params.domain,
      startSurfaceId: params.surfaceId,
      startSink: params.sink,
      start: params.coords,
      latestSurfaceId: params.surfaceId,
      latestSink: params.sink,
      latest: params.coords,
      timer: null,
      dragStarted: false,
    };
    drag.timer = this.#setTimer(() => this.#beginDrag(drag), this.#stableClickHoldMs);
    this.#activeByPointer.set(params.pointerId, drag);
  }

  /**
   * Handle pointer motion over a display surface.
   * Returns `"handled"` when an active drag owns this pointer (caller must not emit a raw hover),
   * or `"pass"` when no drag is active for `pointerId`.
   */
  pointerMove(params: {
    pointerId: number;
    domain: string;
    surfaceId: symbol;
    sink: DisplayMouseSink;
    coords: DisplayMousePoint;
  }): "handled" | "pass" {
    const drag = this.#activeByPointer.get(params.pointerId);
    if (drag == null) return "pass";
    if (drag.domain !== params.domain) {
      // Do not move a different machine's cursor while dragging on `drag.domain`.
      return "handled";
    }
    drag.latest = params.coords;
    drag.latestSurfaceId = params.surfaceId;
    drag.latestSink = params.sink;
    if (!drag.dragStarted) {
      // Crossing onto another display of the same desktop before the hold timer fires is
      // unambiguously a cross-display drag, so start it immediately.
      if (params.surfaceId !== drag.startSurfaceId) {
        this.#beginDrag(drag);
      }
      return "handled";
    }
    params.sink({ kind: "move", ...params.coords });
    return "handled";
  }

  pointerUp(params: {
    pointerId: number;
    domain: string;
    surfaceId: symbol;
    sink: DisplayMouseSink;
    coords: DisplayMousePoint | null;
    cancelled?: boolean;
  }): boolean {
    const drag = this.#activeByPointer.get(params.pointerId);
    if (drag == null) return false;
    this.#activeByPointer.delete(params.pointerId);
    this.#clearDragTimer(drag);
    if (drag.dragStarted) {
      if (drag.domain === params.domain && params.coords != null) {
        params.sink({ kind: "move", ...params.coords });
        params.sink({
          kind: "button",
          button: drag.button,
          pressed: false,
          ...params.coords,
        });
      } else {
        drag.latestSink({
          kind: "button",
          button: drag.button,
          pressed: false,
          ...drag.latest,
        });
      }
    } else if (
      !params.cancelled &&
      drag.domain === params.domain &&
      params.surfaceId === drag.startSurfaceId
    ) {
      drag.startSink({ kind: "move", ...drag.start });
      drag.startSink({
        kind: "button",
        button: drag.button,
        pressed: true,
        ...drag.start,
      });
      drag.startSink({
        kind: "button",
        button: drag.button,
        pressed: false,
        ...drag.start,
      });
    }
    return true;
  }

  /**
   * Release a pointer whose `pointerup` / `pointercancel` landed off any display surface
   * (e.g. empty space or non-display UI).
   */
  releasePointer(pointerId: number): boolean {
    const drag = this.#activeByPointer.get(pointerId);
    if (drag == null) return false;
    this.#finishRelease(drag);
    return true;
  }

  /** Release any drag currently anchored on a display surface that is unmounting. */
  releaseSurface(surfaceId: symbol): void {
    for (const drag of [...this.#activeByPointer.values()]) {
      if (
        drag.latestSurfaceId === surfaceId ||
        (!drag.dragStarted && drag.startSurfaceId === surfaceId)
      ) {
        this.#finishRelease(drag);
      }
    }
  }

  /** Release every active drag (e.g. on main-controller hand switch or scene teardown). */
  releaseAll(): void {
    for (const drag of [...this.#activeByPointer.values()]) {
      this.#finishRelease(drag);
    }
  }

  /**
   * Fallback safety net for releases swallowed by unrelated UI elements before reaching the scene:
   * releases any drag whose underlying pointer no longer reports its button down.
   */
  reconcilePointers(
    isButtonStillDown: (pointerId: number, nativeButton: number) => boolean,
  ): void {
    for (const drag of [...this.#activeByPointer.values()]) {
      if (!isButtonStillDown(drag.pointerId, drag.nativeButton)) {
        this.#finishRelease(drag);
      }
    }
  }

  #clearDragTimer(drag: ActiveDisplayDrag): void {
    if (drag.timer != null) {
      this.#clearTimer(drag.timer);
      drag.timer = null;
    }
  }

  #beginDrag(drag: ActiveDisplayDrag): void {
    if (drag.dragStarted) return;
    if (this.#activeByPointer.get(drag.pointerId) !== drag) return;
    this.#clearDragTimer(drag);
    drag.dragStarted = true;
    drag.startSink({ kind: "move", ...drag.start });
    drag.startSink({
      kind: "button",
      button: drag.button,
      pressed: true,
      ...drag.start,
    });
    drag.latestSink({ kind: "move", ...drag.latest });
  }

  #finishRelease(drag: ActiveDisplayDrag): void {
    this.#activeByPointer.delete(drag.pointerId);
    this.#clearDragTimer(drag);
    if (drag.dragStarted) {
      drag.latestSink({
        kind: "button",
        button: drag.button,
        pressed: false,
        ...drag.latest,
      });
    }
  }
}

export const sharedDisplayDragCoordinator = new DisplayDragCoordinator();
