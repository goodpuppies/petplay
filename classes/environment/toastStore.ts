/**
 * Toast notifications: a small queue shown head-locked in the headset (see `toastOverlay.tsx`).
 *
 * Anything in the webxr isolate can call {@link pushToast}: PetPlay's own status (layout saved,
 * capture lost) and the external notification receiver in `externalNotificationReceiver.ts`, which is
 * how VRChat tools that target common overlay notification APIs reach it.
 *
 * At most {@link MAX_VISIBLE_TOASTS} show at once; the rest wait in arrival order. A toast's
 * timeout starts when it becomes visible, not when it arrives, so a burst does not expire unseen.
 */
import { useSyncExternalStore } from "react";
import { getSetting } from "../settings.ts";
import { type HudMessage, TOASTER_CHANNEL, type ToasterChannelData } from "../toasterTypes.ts";
import { deliverModMessage } from "../mods/modMessages.ts";

export const MAX_VISIBLE_TOASTS = 4;
/** The `toastSeconds` setting's default. */
export const DEFAULT_TOAST_MS = 20000;
/** External senders pass seconds and sometimes absurd values; keep a toast on screen 1–60 s. */
export const MIN_TOAST_MS = 1000;
export const MAX_TOAST_MS = 60000;

export type ToastTone = "info" | "warning" | "error";

export type ToastInput = {
  title: string;
  content?: string;
  /** Who sent it, shown small ("PetPlay", or an external sender's `sourceApp`). */
  source?: string;
  /**
   * How long it stays; never shorter than the user's `toastSeconds` unless `exactTimeout` (external
   * senders ask for a second or two, which is too short to read in VR).
   */
  timeoutMs?: number;
  /** Keep `timeoutMs` even below the user's setting: PetPlay's own brief confirmations. */
  exactTimeout?: boolean;
  tone?: ToastTone;
  /**
   * PetPlay's and mods' own news: the Toaster mod takes it while it is on, and the wrist is
   * left to real notifications (VRChat tools, the desktop's). It shows `title: content` with the
   * tone's icon; give another text or an icon here. What only a developer cares about is no toast
   * at all: `showHudMessage` or `logNotice`.
   */
  hud?: Partial<HudMessage>;
};

export type Toast = Required<Omit<ToastInput, "timeoutMs" | "exactTimeout" | "hud">> & {
  id: number;
  timeoutMs: number;
  /** Set when the toast becomes visible. */
  shownAt: number | null;
};

export type ToastQueue = {
  push: (input: ToastInput) => Toast;
  dismiss: (id: number) => void;
  /** Expire visible toasts whose time is up and promote waiting ones. */
  tick: () => void;
  visible: () => readonly Toast[];
  pending: () => number;
  subscribe: (listener: () => void) => () => void;
};

/** The user's notification time (`toastSeconds`), in ms. */
export function toastDurationMs(): number {
  return getSetting("toastSeconds") * 1000;
}

/**
 * A toast's time on screen: the user's {@link toastDurationMs} unless the sender asks for longer
 * (or `exact`, for exactly its own), within 1–60 s.
 */
export function clampToastMs(
  ms: number | undefined,
  userMs: number = toastDurationMs(),
  exact = false,
): number {
  const valid = ms != null && Number.isFinite(ms) && ms > 0;
  const chosen = !valid ? userMs : exact ? ms : Math.max(ms, userMs);
  return Math.min(MAX_TOAST_MS, Math.max(MIN_TOAST_MS, chosen));
}

function createToast(id: number, input: ToastInput): Toast {
  return {
    id,
    title: input.title,
    content: input.content ?? "",
    source: input.source ?? "PetPlay",
    tone: input.tone ?? "info",
    timeoutMs: clampToastMs(input.timeoutMs, undefined, input.exactTimeout === true),
    shownAt: null,
  };
}

/** Offers a toast with `hud` to the Toaster mod; whether it took it. */
function shownOnHud(input: ToastInput): boolean {
  if (!input.hud) return false;
  const data: ToasterChannelData = {
    op: "show",
    message: {
      text: input.content ? `${input.title}: ${input.content}` : input.title,
      kind: input.tone == null || input.tone === "info" ? "generic" : input.tone,
      ...input.hud,
    },
  };
  return deliverModMessage({ channel: TOASTER_CHANNEL, data });
}

export function createToastQueue(now: () => number = Date.now): ToastQueue {
  let nextId = 1;
  let shown: Toast[] = [];
  let waiting: Toast[] = [];
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };

  const promote = (): boolean => {
    let changed = false;
    while (shown.length < MAX_VISIBLE_TOASTS && waiting.length > 0) {
      const [next, ...rest] = waiting;
      waiting = rest;
      shown = [...shown, { ...next, shownAt: now() }];
      changed = true;
    }
    return changed;
  };

  return {
    push(input) {
      const toast = createToast(nextId++, input);
      waiting = [...waiting, toast];
      promote();
      emit();
      return shown.find((t) => t.id === toast.id) ?? toast;
    },
    dismiss(id) {
      const before = shown.length + waiting.length;
      shown = shown.filter((t) => t.id !== id);
      waiting = waiting.filter((t) => t.id !== id);
      if (shown.length + waiting.length === before) return;
      promote();
      emit();
    },
    tick() {
      const t = now();
      const kept = shown.filter((toast) => t - (toast.shownAt ?? t) < toast.timeoutMs);
      const expired = kept.length !== shown.length;
      shown = kept;
      if (promote() || expired) emit();
    },
    visible: () => shown,
    pending: () => waiting.length,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The isolate's queue. */
export const toastQueue = createToastQueue();

let toastForwarder: ((input: ToastInput) => void) | null = null;

/** Registers a cross-actor forwarder (used by `webxr` when `chromeUi` owns the wrist toast stack). */
export function setToastForwarder(fn: ((input: ToastInput) => void) | null): void {
  toastForwarder = fn;
}

export function pushToast(input: ToastInput): Toast {
  // Never queued, so no queued toast has its id.
  if (shownOnHud(input)) return createToast(0, input);
  toastForwarder?.(input);
  return toastQueue.push(input);
}

export function useVisibleToasts(): readonly Toast[] {
  return useSyncExternalStore(toastQueue.subscribe, toastQueue.visible, toastQueue.visible);
}
