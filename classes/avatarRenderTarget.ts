/**
 * The picture an avatar is drawn into: multisampled, blended and resolved in linear light, returned sRGB encoded.
 *
 *   const target = new AvatarRenderTarget(1080, 1920, 4);
 *   target.begin();                          // binds it, sets the viewport
 *   renderer.renderExtraction(...);          // clears and draws, as into a window
 *   const texture = target.end();            // GL id of an RGBA8 texture, bytes are sRGB, row 0 is the bottom
 *
 * Between begin() and end() avatar programs write linear colour and the GPU encodes it (GL_FRAMEBUFFER_SRGB, switched on
 * around those draws only). Everything else, such as raylib's shaders, writes bytes that are encoded already, as always.
 * The returned id stays valid until resize() or dispose(). The bound framebuffer and viewport are put back by end().
 */
import { avatarGl, create } from "./avatarGl.ts";
import { loadGlFunctions } from "./glFunctions.ts";
import { rlDrawRenderBatchActive } from "./rlglExtras.ts";

const COLOR = 0x1800, SRGB8_ALPHA8 = 0x8c43, RGBA8 = 0x8058;

export class AvatarRenderTarget {
  /** The target that is being drawn into, if any. */
  static current: AvatarRenderTarget | null = null;
  private readonly gl = loadGlFunctions();
  private readonly x = avatarGl();
  private drawFbo = 0;
  private resolveFbo = 0;
  private color = 0;
  private depth = 0;
  private resolved = 0;
  private view = 0;
  private readonly saved = new Int32Array(8);

  constructor(public width: number, public height: number, public samples: number) {
    this.build();
  }

  private build() {
    const { x, gl } = this, w = this.width, h = this.height;
    if (!(w > 0 && h > 0)) throw Error(`Avatar render target of ${w} x ${h}`);
    const max = new Int32Array(1);
    gl.glGetIntegerv(0x8d57, max);
    const samples = Math.max(0, Math.min(this.samples, max[0]));
    this.color = create(x.glCreateRenderbuffers);
    x.glNamedRenderbufferStorageMultisample(this.color, samples > 1 ? samples : 0, SRGB8_ALPHA8, w, h);
    this.depth = create(x.glCreateRenderbuffers);
    x.glNamedRenderbufferStorageMultisample(this.depth, samples > 1 ? samples : 0, 0x8cad, w, h); // DEPTH32F_STENCIL8
    this.drawFbo = create(x.glCreateFramebuffers);
    x.glNamedFramebufferRenderbuffer(this.drawFbo, 0x8ce0, 0x8d41, this.color);
    x.glNamedFramebufferRenderbuffer(this.drawFbo, 0x821a, 0x8d41, this.depth);
    this.resolved = create((n, o) => x.glCreateTextures(0x0de1, n, o));
    x.glTextureStorage2D(this.resolved, 1, SRGB8_ALPHA8, w, h);
    this.resolveFbo = create(x.glCreateFramebuffers);
    x.glNamedFramebufferTexture(this.resolveFbo, 0x8ce0, this.resolved, 0);
    // The same bytes without the sRGB label: whoever samples or reads it gets the encoded picture.
    this.view = create(gl.glGenTextures);
    x.glTextureView(this.view, 0x0de1, this.resolved, RGBA8, 0, 1, 0, 1);
    for (const [k, v] of [[0x2801, 0x2601], [0x2800, 0x2601], [0x2802, 0x812f], [0x2803, 0x812f]]) x.glTextureParameteri(this.view, k, v);
    for (const f of [this.drawFbo, this.resolveFbo]) {
      const s = x.glCheckNamedFramebufferStatus(f, 0x8d40);
      if (s !== 0x8cd5) throw Error(`Avatar render target incomplete: 0x${s.toString(16)}`);
    }
  }

  begin(): void {
    if (AvatarRenderTarget.current) throw Error("Another avatar render target is still open");
    rlDrawRenderBatchActive();
    this.gl.glGetIntegerv(0x8ca6, this.saved.subarray(0, 1));
    this.gl.glGetIntegerv(0x0ba2, this.saved.subarray(4, 8));
    this.x.glBindFramebuffer(0x8d40, this.drawFbo);
    this.x.glViewport(0, 0, this.width, this.height);
    this.gl.glDepthMask(1);
    this.x.glClearNamedFramebufferfv(this.drawFbo, COLOR, 0, new Float32Array(4));
    this.x.glClearNamedFramebufferfi(this.drawFbo, 0x84f9, 0, 1, 0);
    AvatarRenderTarget.current = this;
  }

  /** Resolves and returns the GL texture id of the sRGB-encoded RGBA8 picture. */
  end(): number {
    if (AvatarRenderTarget.current !== this) throw Error("end() without begin()");
    rlDrawRenderBatchActive();
    AvatarRenderTarget.current = null;
    const { x, gl, width: w, height: h } = this;
    gl.glEnable(0x8db9); // average the samples in linear light
    x.glBlitNamedFramebuffer(this.drawFbo, this.resolveFbo, 0, 0, w, h, 0, 0, w, h, 0x4000, 0x2600);
    gl.glDisable(0x8db9);
    x.glBindFramebuffer(0x8d40, this.saved[0]);
    x.glViewport(this.saved[4], this.saved[5], this.saved[6], this.saved[7]);
    return this.view;
  }

  /** The last resolved picture as RGBA bytes, first row at the bottom. Waits for the GPU. */
  read(): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(this.width * this.height * 4);
    this.x.glGetTextureImage(this.view, 0, 0x1908, 0x1401, out.length, out);
    return out;
  }

  resize(width: number, height: number, samples: number): void {
    if (width === this.width && height === this.height && samples === this.samples) return;
    this.dispose();
    this.width = width;
    this.height = height;
    this.samples = samples;
    this.build();
  }

  dispose(): void {
    if (AvatarRenderTarget.current === this) this.end();
    if (!this.drawFbo) return;
    this.x.glDeleteFramebuffers(2, new Uint32Array([this.drawFbo, this.resolveFbo]));
    this.x.glDeleteRenderbuffers(2, new Uint32Array([this.color, this.depth]));
    this.gl.glDeleteTextures(2, new Uint32Array([this.view, this.resolved]));
    this.drawFbo = 0;
  }
}
