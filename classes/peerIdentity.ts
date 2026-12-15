/**
 * Persistent PetPlay ML-DSA-65 (post-quantum) identity, room topic derivation, and TOFU trust
 * store, for peers met in a shared room of some platform (VRChat's instances so far, through the
 * VRChat mod's presence actor).
 *
 * People are keyed by platform and that platform's id (`personId`, e.g. `vrchat:usr_…`).
 *
 * - Identity (`identity.json` in `configDir()`): an ML-DSA-65 keypair persisted across restarts so
 *   peers recognize each other even when the underlying iroh node id is ephemeral.
 * - Room topic (`roomTopic`): a hash of the platform and the full room id. For VRChat it is
 *   `vrc-inst-<sha256>` of the instance id (including any `~hidden(...)` / `~private(...)` /
 *   `~nonce(...)` tags), as before. The public topic server only ever sees the hash.
 * - Challenge-response (`signChallenge` / `verifyChallenge`, `v4`): binds `(actorId, personId,
 *   roomId, nonce, channelBinding)` to the ML-DSA-65 key so a peer proves live PQ key possession,
 *   knowledge of the raw room id, and ownership of the underlying `X25519MLKEM768`-protected QUIC
 *   TLS session (via RFC 5705 channel binding). `v3` (a bare VRChat user id) is no longer answered.
 * - Preimage proof (`roomPreimageProof` / `verifyRoomPreimageProof`): sent in `CHALLENGE` requests
 *   so peers refuse to reveal their `personId`/`displayName`/`publicKey` to an attacker who only
 *   knows the topic hash.
 * - TOFU trust store (`vrc-trust.json` in `configDir()`): pins `personId -> publicKey`. Once a user
 *   confirms a peer in VR, future sessions in any room auto-trust that peer; a different key
 *   claiming the same `personId` is flagged as `key_mismatch`. Version 1 files (bare `usr_…` keys)
 *   are migrated once to `vrchat:usr_…`.
 */
import { dirname, join } from "@std/path";
import { configDir } from "./appPaths.ts";

const encoder = new TextEncoder();

export const IDENTITY_FILENAME = "identity.json";
export const VRC_TRUST_FILENAME = "vrc-trust.json";
export const IDENTITY_ALGORITHM = "ML-DSA-65";
export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_65_SIGNATURE_BYTES = 3309;

// Deno WebCrypto supports "raw-public" for ML-DSA keys; TypeScript's DOM lib types lag behind.
const RAW_PUBLIC_FORMAT = "raw-public" as "raw";

export type LocalIdentity = {
  publicKey: string;
  fingerprint: string;
  privateKey: CryptoKey;
};

export type TrustedPeerRecord = {
  userId: string;
  publicKey: string;
  fingerprint: string;
  displayName: string;
  trustedAt: string;
  lastSeenAt: string;
};

export type TrustEvaluation = "trusted" | "pending" | "key_mismatch" | "not_in_instance";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toHex(bytes: ArrayBuffer, length = 32): string {
  return [...new Uint8Array(bytes).slice(0, length)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Short human-readable fingerprint (e.g. `a1b2-c3d4-e5f6`) derived from a base64url public key. */
export async function keyFingerprint(publicKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`petplay:id:${publicKey}`));
  const hex = toHex(digest, 6);
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

/** A person on a platform: `vrchat:usr_…`. */
export function personId(platform: string, id: string): string {
  return `${platform}:${id}`;
}

/** The platform's own id of a `personId` (`usr_…` for `vrchat:usr_…`). */
export function platformIdOf(person: string): string {
  const colon = person.indexOf(":");
  return colon < 0 ? person : person.slice(colon + 1);
}

/**
 * Deterministic, privacy-preserving Stageforge topic name for a room. VRChat's keeps the
 * derivation it always had (`vrc-inst-…`).
 */
export async function roomTopic(platform: string, roomId: string): Promise<string> {
  const text = platform === "vrchat"
    ? `petplay:vrc:instance:v1:${roomId}`
    : `petplay:room:v1:${platform}:${roomId}`;
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return `${platform === "vrchat" ? "vrc-inst" : "room"}-${toHex(digest, 16)}`;
}

/**
 * Symmetric 256-bit AES-GCM key (base64url) derived from the raw room id (domain-separated from
 * `roomTopic`) used to seal `actorId` and Iroh routes on the public topic server.
 */
export async function roomTopicKey(platform: string, roomId: string): Promise<string> {
  const text = platform === "vrchat"
    ? `petplay:vrc:topic-key:v1:${roomId}`
    : `petplay:room-key:v1:${platform}:${roomId}`;
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return toBase64Url(new Uint8Array(digest));
}

/** Fresh random challenge nonce (16 bytes, base64url). */
export function randomNonce(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * One-way proof that a peer knows the raw room id (not just its public topic hash), bound to
 * `(from, to, nonce)` so it cannot be replayed in reverse or to another peer.
 */
export async function roomPreimageProof(params: {
  roomId: string;
  from: string;
  to: string;
  nonce: string;
}): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(
      `petplay:peers:preimage:v2|${params.roomId}|${params.from}|${params.to}|${params.nonce}`,
    ),
  );
  return toBase64Url(new Uint8Array(digest));
}

/** Verifies a peer's one-way room id preimage proof in constant time. */
export async function verifyRoomPreimageProof(params: {
  proof: string;
  roomId: string;
  from: string;
  to: string;
  nonce: string;
}): Promise<boolean> {
  if (typeof params.proof !== "string" || !params.proof) return false;
  const expected = await roomPreimageProof(params);
  if (params.proof.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= params.proof.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

function challengePayload(params: {
  actorId: string;
  personId: string;
  roomId: string;
  nonce: string;
  channelBinding?: string;
}): Uint8Array<ArrayBuffer> {
  const binding = params.channelBinding ?? "";
  const text =
    `petplay:peers:challenge:v4|${params.actorId}|${params.personId}|${params.roomId}|${params.nonce}|${binding}`;
  const encoded = encoder.encode(text);
  const buf = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  buf.set(encoded);
  return buf;
}

/**
 * Signs a peer challenge proving this actor holds `identity`, knows the raw `roomId`,
 * and owns the underlying transport session (`channelBinding`, when present).
 */
export async function signChallenge(
  identity: LocalIdentity,
  params: {
    actorId: string;
    personId: string;
    roomId: string;
    nonce: string;
    channelBinding?: string;
  },
): Promise<string> {
  const sig = await crypto.subtle.sign(
    { name: IDENTITY_ALGORITHM },
    identity.privateKey,
    challengePayload(params),
  );
  return toBase64Url(new Uint8Array(sig));
}

/** Verifies a peer's challenge response signature against its claimed raw ML-DSA-65 public key. */
export async function verifyChallenge(params: {
  publicKey: string;
  signature: string;
  actorId: string;
  personId: string;
  roomId: string;
  nonce: string;
  channelBinding?: string;
}): Promise<boolean> {
  try {
    const rawKey = fromBase64Url(params.publicKey);
    if (rawKey.byteLength !== ML_DSA_65_PUBLIC_KEY_BYTES) return false;
    const rawSig = fromBase64Url(params.signature);
    if (rawSig.byteLength !== ML_DSA_65_SIGNATURE_BYTES) return false;
    const key = await crypto.subtle.importKey(
      RAW_PUBLIC_FORMAT,
      rawKey,
      { name: IDENTITY_ALGORITHM },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: IDENTITY_ALGORITHM },
      key,
      rawSig,
      challengePayload(params),
    );
  } catch {
    return false;
  }
}

type StoredIdentityFile = {
  version: 2;
  alg: typeof IDENTITY_ALGORITHM;
  jwk: JsonWebKey & { pub?: string };
};

function writeJsonAtomic(path: string, data: unknown): void {
  Deno.mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  Deno.writeTextFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  Deno.renameSync(tmp, path);
}

/** Raw Ed25519 public keys are 32 bytes; the identities PetPlay used before ML-DSA-65. */
export function isLegacyPublicKey(publicKey: string): boolean {
  try {
    return fromBase64Url(publicKey).length === 32;
  } catch {
    return false;
  }
}

export function defaultIdentityPath(): string {
  return Deno.env.get("PETPLAY_IDENTITY_PATH") ?? join(configDir(), IDENTITY_FILENAME);
}

export function defaultVrcTrustPath(): string {
  return Deno.env.get("PETPLAY_VRC_TRUST_PATH") ?? join(configDir(), VRC_TRUST_FILENAME);
}

/** Loads the persisted ML-DSA-65 identity from disk, or generates and saves one if absent/legacy. */
export async function loadOrCreateIdentity(path = defaultIdentityPath()): Promise<LocalIdentity> {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(path)) as {
      version?: number;
      alg?: string;
      jwk?: JsonWebKey & { pub?: string };
    };
    if (
      parsed?.version === 2 &&
      parsed.alg === IDENTITY_ALGORITHM &&
      parsed.jwk &&
      typeof parsed.jwk.pub === "string"
    ) {
      const privateKey = await crypto.subtle.importKey(
        "jwk",
        parsed.jwk,
        { name: IDENTITY_ALGORITHM },
        true,
        ["sign"],
      );
      const publicKey = parsed.jwk.pub;
      return {
        publicKey,
        fingerprint: await keyFingerprint(publicKey),
        privateKey,
      };
    }
    if (parsed?.version === 1) {
      console.warn(`[vrc] upgrading legacy Ed25519 identity at ${path} to ${IDENTITY_ALGORITHM}`);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      console.warn(`[vrc] failed to load identity from ${path}, generating a new one:`, error);
    }
  }

  const pair = (await crypto.subtle.generateKey(
    { name: IDENTITY_ALGORITHM },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey & {
    pub?: string;
  };
  const rawPub = new Uint8Array(await crypto.subtle.exportKey(RAW_PUBLIC_FORMAT, pair.publicKey));
  const publicKey = toBase64Url(rawPub);
  writeJsonAtomic(
    path,
    { version: 2, alg: IDENTITY_ALGORITHM, jwk } satisfies StoredIdentityFile,
  );
  return {
    publicKey,
    fingerprint: await keyFingerprint(publicKey),
    privateKey: pair.privateKey,
  };
}

type StoredTrustFile = {
  version: 2;
  peers: Record<string, TrustedPeerRecord>;
};

/** Persistent TOFU trust store mapping `personId`s (`vrchat:usr_…`) to pinned ML-DSA-65 keys. */
export class PeerTrustStore {
  #path: string;
  #peers = new Map<string, TrustedPeerRecord>();

  constructor(path = defaultVrcTrustPath()) {
    this.#path = path;
    this.reload();
  }

  get path(): string {
    return this.#path;
  }

  reload(): void {
    this.#peers.clear();
    try {
      const parsed = JSON.parse(Deno.readTextFileSync(this.#path)) as {
        version?: number;
        peers?: Record<string, TrustedPeerRecord>;
      };
      const version = parsed?.version;
      if ((version === 1 || version === 2) && parsed.peers && typeof parsed.peers === "object") {
        for (const [key, rec] of Object.entries(parsed.peers)) {
          if (
            rec && typeof rec.publicKey === "string" && typeof rec.fingerprint === "string" &&
            typeof rec.displayName === "string"
          ) {
            // Version 1 keyed people by their bare VRChat id.
            const userId = version === 1 && !key.includes(":") ? personId("vrchat", key) : key;
            this.#peers.set(userId, { ...rec, userId });
          }
        }
        if (version === 1) this.#save();
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        console.warn(`[vrc] failed to load trust store from ${this.#path}:`, error);
      }
    }
  }

  #save(): void {
    const peers: Record<string, TrustedPeerRecord> = {};
    for (const [userId, rec] of this.#peers.entries()) peers[userId] = rec;
    writeJsonAtomic(this.#path, { version: 2, peers } satisfies StoredTrustFile);
  }

  list(): TrustedPeerRecord[] {
    return [...this.#peers.values()];
  }

  get(userId: string): TrustedPeerRecord | null {
    return this.#peers.get(userId) ?? null;
  }

  /** Evaluates a verified peer's trust status given whether they are in our room. */
  evaluate(userId: string, publicKey: string, inInstance: boolean): TrustEvaluation {
    if (!inInstance) return "not_in_instance";
    const pinned = this.#peers.get(userId);
    if (!pinned) return "pending";
    return pinned.publicKey === publicKey ? "trusted" : "key_mismatch";
  }

  /** Pins `userId -> publicKey`. Refuses to overwrite a mismatched key unless `force` is true. */
  trust(
    params: { userId: string; publicKey: string; fingerprint: string; displayName: string },
    options?: { force?: boolean },
  ): TrustedPeerRecord {
    const existing = this.#peers.get(params.userId);
    if (existing && existing.publicKey !== params.publicKey && !options?.force) {
      throw new Error(
        `key mismatch for ${params.userId}: pinned ${existing.fingerprint}, got ${params.fingerprint} (pass force: true to replace)`,
      );
    }
    const now = new Date().toISOString();
    const record: TrustedPeerRecord = {
      userId: params.userId,
      publicKey: params.publicKey,
      fingerprint: params.fingerprint,
      displayName: params.displayName,
      trustedAt: existing && existing.publicKey === params.publicKey ? existing.trustedAt : now,
      lastSeenAt: now,
    };
    this.#peers.set(params.userId, record);
    this.#save();
    return record;
  }

  /**
   * Re-pins a person whose pinned key is a pre-ML-DSA (Ed25519, 32-byte) identity to their new
   * ML-DSA-65 key. Every PetPlay identity was regenerated when identities moved to ML-DSA-65
   * (Dec 2026), so a legacy pin can only ever mismatch; prompting "Key Changed" for it just trains
   * people to click through. A mismatch between two ML-DSA keys still prompts.
   */
  upgradeLegacyPin(
    params: { userId: string; publicKey: string; fingerprint: string; displayName: string },
  ): boolean {
    const existing = this.#peers.get(params.userId);
    if (!existing || !isLegacyPublicKey(existing.publicKey) || isLegacyPublicKey(params.publicKey)) {
      return false;
    }
    this.trust(params, { force: true });
    return true;
  }

  /** Updates `lastSeenAt` / `displayName` for an already-trusted peer. */
  touch(userId: string, displayName: string): void {
    const existing = this.#peers.get(userId);
    if (!existing) return;
    existing.lastSeenAt = new Date().toISOString();
    if (displayName) existing.displayName = displayName;
    this.#save();
  }

  untrust(userId: string): boolean {
    const existed = this.#peers.delete(userId);
    if (existed) this.#save();
    return existed;
  }
}
