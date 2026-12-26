/**
 * Whether anyone can see the scene yet. `webxr` runs before the headset shows anything (its renderer
 * starts, SteamVR or WiVRn connects), so what is only up for seconds waits for this.
 */
let source: () => boolean = () => true;

/** From `webxr`, which knows its renderer and views. */
export function setPictureSource(shown: () => boolean): void {
  source = shown;
}

export function pictureShown(): boolean {
  return source();
}

export type RendererPicture = {
  id?: string;
  running?: boolean;
  publishedFrames?: number;
  /** OpenXR: null while no headset is connected. Not reported with SteamVR. */
  session?: unknown;
};

/** From the last status of the renderer `id`; an earlier renderer's status says nothing. */
export function rendererShows(id: string, status: RendererPicture | null): boolean {
  return status?.id === id && status.running === true && (status.publishedFrames ?? 0) > 0 &&
    status.session !== null;
}
