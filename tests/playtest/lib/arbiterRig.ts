/**
 * A stand-in for the decoupled renderer's input side, so a `--novr` playtest can run the split UI
 * (`classes/splitUiTestHooks.ts`). Like `overlayRenderOwner` it registers as a webxr view, takes
 * webxr's and the UI actors' scene packets into the real `OverlaySceneMultiplexer`, returns their
 * credit, keeps grab locks, and runs the real `OverlayRayArbiter` on the merged scene, sending the
 * `RAYFOCUS` messages the renderer sends (`rayFocusPosts`). The controller rays come from the
 * playtest (`RAYS`, once per frame) instead of OpenVR, and it draws nothing.
 *
 * Every other message the renderer gets from these actors is accepted and ignored.
 */
import { actorState, PostMan } from "../../../submodules/stageforge/mod.ts";
import { OverlaySceneMultiplexer } from "../../../classes/overlaySceneMerge.ts";
import {
  OVERLAY_SCENE_WIRE_FORMAT,
  type OverlayScenePacket,
} from "../../../classes/overlaySceneWire.ts";
import {
  type ArbiterHand,
  OverlayRayArbiter,
  rayFocusPosts,
} from "../../../classes/overlayRayArbiter.ts";

const state = actorState({
  name: "arbiter_rig",
  webxr: null as string | null,
  packets: 0,
});

const mux = new OverlaySceneMultiplexer();
/** Packets per source: accepted, stale (no baseline yet), and refused as repeats. */
const packetLog: Record<string, { accepted: number; stale: number; repeat: number }> = {};
const arbiter = new OverlayRayArbiter();
/** Every lock request, in order, for the playtest to read. */
const lockLog: Array<{ hand: ArbiterHand; sourceId: string | null; from?: string }> = [];

const ignore = () => {};
/** A view that draws what the apps in the scene draw (`utils/look/film.ts`), and acknowledges it. */
let audience: string | null = null;

new PostMan(
  state,
  {
    __INIT__: () => {},
    STARTRIG: (payload: { webxr: string }) => {
      // chromeUi may already have sent its scene (it starts before webxr's id is known here) and
      // then idles at 0 Hz: keep what arrived. A rig serves one attach and is then shut down.
      state.webxr = payload.webxr;
      PostMan.PostMessage({
        target: payload.webxr,
        type: "REGISTERWEBXRVIEW",
        payload: { actorId: state.id, label: "arbiter-rig", wireFormat: OVERLAY_SCENE_WIRE_FORMAT },
      });
      return { ok: true, id: state.id };
    },
    STOPRIG: () => {
      if (state.webxr) {
        PostMan.PostMessage({
          target: state.webxr,
          type: "UNREGISTERWEBXRVIEW",
          payload: { actorId: state.id },
        });
      }
      state.webxr = null;
      return { ok: true };
    },
    WEBXRVIEWFRAMEPACKET: (packet: OverlayScenePacket) => {
      state.packets++;
      const { result } = mux.receivePacket(packet, state.webxr);
      const count = packetLog[result.sourceId] ??= { accepted: 0, stale: 0, repeat: 0 };
      if (result.accepted) count.accepted++;
      else if (result.stale) count.stale++;
      else count.repeat++;
      if (audience && result.sourceId.startsWith("actor-")) {
        PostMan.PostMessage({ target: audience, type: "WEBXRVIEWFRAMEPACKET", payload: packet });
        return;
      }
      const target = result.ackTarget ?? state.webxr;
      if (target) {
        PostMan.PostMessage({
          target,
          type: "WEBXRVIEWFRAMEACK",
          payload: { actorId: state.id, delivery: result.delivery },
        });
      }
    },
    /** One arbitration with the playtest's controller rays (column-major 4×4, target-ray space). */
    RAYS: (payload: { left: number[] | null; right: number[] | null }) => {
      const scene = mux.current();
      if (!scene) return { sources: [] };
      mux.markAdopted(scene);
      const changes = arbiter.update(
        scene.payload,
        {
          ...(payload.left ? { "left-ray": payload.left } : {}),
          ...(payload.right ? { "right-ray": payload.right } : {}),
        },
        mux.sourceIdSet(),
      );
      for (
        const { target, payload: focus } of rayFocusPosts(
          changes,
          (id) => mux.ackTargetFor(id),
          state.webxr,
        )
      ) {
        PostMan.PostMessage({ target, type: "RAYFOCUS", payload: focus });
      }
      return { sources: [...mux.sourceIdSet()], focus: arbiter.getSnapshot() };
    },
    /** From before the first app starts: a view cannot join a scene halfway. */
    SHOWTO: (payload: { view: string }) => {
      audience = payload.view;
      return true;
    },
    SETRAYGRABLOCK: (payload: { hand: ArbiterHand; sourceId: string | null; from?: string }) => {
      lockLog.push(payload);
      arbiter.setGrabLock(payload.hand, payload.sourceId, payload.from);
      return arbiter.getSnapshot();
    },
    REMOVEOVERLAYSOURCE: (payload: { sourceId: string }) => {
      const removed = mux.removeSource(payload.sourceId);
      if (audience) PostMan.PostMessage({ target: audience, type: "REMOVEOVERLAYSOURCE", payload });
      const changes = arbiter.clearSource(payload.sourceId);
      for (
        const { target, payload: focus } of rayFocusPosts(
          changes,
          (id) => mux.ackTargetFor(id),
          state.webxr,
        )
      ) {
        PostMan.PostMessage({ target, type: "RAYFOCUS", payload: focus });
      }
      return { removed };
    },
    GETRIG: () => ({
      packets: state.packets,
      packetLog,
      sources: [...mux.sourceIdSet()],
      focus: arbiter.getSnapshot(),
      locks: [...lockLog],
      /** Per source: how many panels, texts and instances its last scene had, and a panel's place. */
      scenes: (mux.current()?.adopted ?? []).map(({ sourceId, scene }) => {
        const ui = scene.payload.ui;
        const first = ui.panels[0]?.worldMatrix;
        return {
          sourceId,
          panels: ui.panels.length,
          texts: ui.texts.length,
          surfaces: ui.surfaces?.length ?? 0,
          instances: scene.payload.leftEye.frame.instances.length,
          firstPanelAt: first
            ? [first[12], first[13], first[14]].map((v) => +Number(v).toFixed(3))
            : null,
        };
      }),
      /** The UI surfaces the arbiter tests rays against: id, centre, and size. */
      surfaces: (mux.current()?.payload.ui.surfaces ?? []).map((surface) => {
        const m = surface.worldMatrix;
        return {
          id: surface.surfaceId,
          matrix: Array.from(m as ArrayLike<number>, Number),
          at: [m[12], m[13], m[14]].map((v) => +Number(v).toFixed(3)),
          size: [Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6])].map((v) =>
            +Number(v).toFixed(3)
          ),
        };
      }),
    }),
    /**
     * Every text the merged scene draws (hidden UI is not extracted), with the surface it is on:
     * what the user would see, whichever actor drew it.
     */
    GETTEXTS: () => {
      const ui = mux.current()?.payload.ui;
      if (!ui) return [];
      const surfaces = ui.surfaces ?? [];
      return ui.texts.map((text) => {
        const m = text.worldMatrix;
        return {
          text: text.text,
          surfaceId: surfaces.find((s) => s.rootIndex === text.rootIndex)?.surfaceId ?? null,
          at: [m[12], m[13], m[14]].map(Number),
          normal: [m[8], m[9], m[10]].map(Number),
          alpha: Number(text.color[3] ?? 1),
        };
      });
    },
    // chromeUi's grab release handshake and webxr's renderer traffic: nothing to draw here.
    FOLLOWSTART: ignore,
    FOLLOWRELEASE: (payload: { seq?: number; replyTo?: string } | null) => {
      // No drawn pose to hold: the sender lands where its own scene has the item.
      if (payload?.replyTo != null && payload.seq != null) {
        PostMan.PostMessage({
          target: payload.replyTo,
          type: "FOLLOWRELEASED",
          payload: { seq: payload.seq, pose: null },
        });
      }
    },
    FOLLOWFREEZEUPDATE: ignore,
  } as const,
);
