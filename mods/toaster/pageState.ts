/** The settings pages' connection to the mod's actor, over the local control plane. */
import { useCallback, useEffect, useState } from "react";
import { getAgentReplBaseUrl } from "@petplay/classes/utils.ts";
import type { ToasterStatus } from "./actor.ts";
import { DEFAULT_CONFIG, type ToasterConfig } from "./config.ts";

const POLL_MS = 1000;

export async function send<T>(type: string, payload: unknown = null): Promise<T | null> {
  try {
    const response = await fetch(`${getAgentReplBaseUrl()}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "toaster", type, payload, reply: true }),
    });
    const body = await response.json();
    return body?.ok ? body.result as T : null;
  } catch {
    return null;
  }
}

/** The mod's status, fresh while the page is shown, and a way to change its settings. */
export function useToasterStatus(
  active: boolean,
): [ToasterStatus, (patch: Partial<ToasterConfig>) => void] {
  const [status, setStatus] = useState<ToasterStatus>({
    config: DEFAULT_CONFIG,
    channels: Object.keys(DEFAULT_CONFIG.channels),
    followingLog: true,
  });
  const receive = useCallback((next: ToasterStatus | null) => {
    if (next) setStatus((now) => JSON.stringify(now) === JSON.stringify(next) ? now : next);
  }, []);
  useEffect(() => {
    if (!active) return;
    const poll = () => void send<ToasterStatus>("GETSTATE").then(receive);
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => clearInterval(timer);
  }, [active, receive]);
  const update = useCallback((patch: Partial<ToasterConfig>) => {
    setStatus((now) => ({ ...now, config: { ...now.config, ...patch } }));
    void send<ToasterStatus>("UPDATECONFIG", patch).then(receive);
  }, [receive]);
  return [status, update];
}
