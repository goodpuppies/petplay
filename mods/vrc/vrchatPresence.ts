/**
 * Who is in the same VRChat instance as the user, from VRChat's own log
 * (`classes/vrc/logParser.ts`). Sends it to the core's peer actor (`vrcPeers`) as
 * `ROOM { platform: "vrchat", roomId, worldName, self, people }` whenever it changes; the core
 * derives the meeting topic, runs the handshake and checks trust.
 *
 * When this actor leaves (the VRChat mod is off), the peer actor forgets the room and VRChat-based
 * discovery stops.
 */
import { type ActorId, actorState, PostMan } from "../../submodules/stageforge/mod.ts";
import { type VrcLogState, VrcLogWatcher } from "../../classes/vrc/logParser.ts";
import { getPetplayLogger, initLogging } from "../../classes/logging.ts";

initLogging({ actor: "vrchatPresence" });
const log = getPetplayLogger("vrchatPresence");

export type RoomPerson = { id: string; name: string };
/** `ROOM`, to the peer actor. `roomId` is VRChat's instance id. */
export type RoomUpdate = {
  platform: "vrchat";
  roomId: string | null;
  worldName: string | null;
  self: RoomPerson | null;
  people: RoomPerson[];
};

const DEFAULT_POLL_MS = 1000;
/** Sends the room again this often even without changes, so a reloaded peer actor catches up. */
const RESEND_MS = 5_000;

const state = actorState({
  name: "vrchatPresence",
  peers: null as ActorId | null,
});

const watcher = new VrcLogWatcher();
let pollIntervalMs = DEFAULT_POLL_MS;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let lastSentKey = "";
let lastSentAt = 0;

function roomOf(snap: VrcLogState): RoomUpdate {
  return {
    platform: "vrchat",
    roomId: snap.instanceId,
    worldName: snap.worldName,
    self: snap.self ? { id: snap.self.userId, name: snap.self.displayName } : null,
    people: snap.players.map((player) => ({ id: player.userId, name: player.displayName })),
  };
}

/** Reads new log lines and sends the room if it changed (or is due again). */
async function poll(): Promise<void> {
  watcher.poll();
  state.peers ??= await PostMan.find("vrcPeers");
  if (!state.peers) return;
  const room = roomOf(watcher.state);
  const key = JSON.stringify([state.peers, room]);
  if (key === lastSentKey && Date.now() - lastSentAt < RESEND_MS) return;
  try {
    await PostMan.PostMessage({ target: state.peers, type: "ROOM", payload: room }, true);
    lastSentKey = key;
    lastSentAt = Date.now();
  } catch (error) {
    log.warning("ROOM to {peers} failed: {error}", { peers: state.peers, error: String(error) });
    // It may have been reloaded under a new id: look it up again next time.
    state.peers = null;
  }
}

function restartPollTimer(): void {
  if (pollTimer !== null) clearInterval(pollTimer);
  pollTimer = setInterval(() => void poll().catch(() => {}), pollIntervalMs);
}

new PostMan(state, {
  __INIT__: () => {
    restartPollTimer();
  },
  __SHUTDOWN__: () => {
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
  },
  /** For tests and peer nodes: a log folder of their own, a faster poll, the peer actor to tell. */
  CONFIGURE: async (
    cfg: { logDir?: string | null; pollIntervalMs?: number; peers?: string } | null,
  ) => {
    if (cfg?.logDir !== undefined) watcher.setLogDir(cfg.logDir);
    if (typeof cfg?.peers === "string") state.peers = cfg.peers as ActorId;
    if (typeof cfg?.pollIntervalMs === "number" && cfg.pollIntervalMs >= 20) {
      pollIntervalMs = cfg.pollIntervalMs;
    }
    restartPollTimer();
    lastSentKey = "";
    await poll();
    return roomOf(watcher.state);
  },
  /** The room as the log shows it now. */
  ROOM: () => roomOf(watcher.state),
});
