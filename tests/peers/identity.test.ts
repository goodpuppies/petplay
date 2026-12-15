import { assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import {
  IDENTITY_ALGORITHM,
  personId,
  roomPreimageProof,
  loadOrCreateIdentity,
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  randomNonce,
  signChallenge,
  verifyChallenge,
  roomTopic,
  roomTopicKey,
  verifyRoomPreimageProof,
  PeerTrustStore,
  isLegacyPublicKey,
} from "../../classes/peerIdentity.ts";

Deno.test("ML-DSA-65 identity persists across loads, upgrades legacy Ed25519, and binds TLS channel", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-vrcid-" });
  try {
    const idPath = join(dir, "identity.json");
    const id1 = await loadOrCreateIdentity(idPath);
    const id2 = await loadOrCreateIdentity(idPath);
    assertEquals(id1.publicKey, id2.publicKey);
    assertEquals(id1.fingerprint, id2.fingerprint);
    const stored = JSON.parse(Deno.readTextFileSync(idPath));
    assertEquals(stored.version, 2);
    assertEquals(stored.alg, IDENTITY_ALGORITHM);
    assertEquals(id1.publicKey.length, Math.ceil((ML_DSA_65_PUBLIC_KEY_BYTES * 4) / 3));

    // A legacy v1 Ed25519 identity file is transparently upgraded to ML-DSA-65.
    const legacyPath = join(dir, "legacy-identity.json");
    Deno.writeTextFileSync(
      legacyPath,
      JSON.stringify({ version: 1, jwk: { kty: "OKP", crv: "Ed25519", x: "legacy" } }),
    );
    const upgraded = await loadOrCreateIdentity(legacyPath);
    assertNotEquals(upgraded.publicKey, "legacy");
    assertEquals(JSON.parse(Deno.readTextFileSync(legacyPath)).version, 2);

    const instanceId = "wrld_abc:123~hidden(usr_1)~region(eu)~nonce(secret)";
    const topic = await roomTopic("vrchat", instanceId);
    const topicKey = await roomTopicKey("vrchat", instanceId);
    assertEquals(topic.startsWith("vrc-inst-"), true);
    assertEquals(topic.includes("wrld_abc"), false);
    assertEquals(topicKey.length, 43); // 32 bytes base64url without padding
    assertNotEquals(topicKey, topic);
    assertEquals(topicKey, await roomTopicKey("vrchat", instanceId));
    // VRChat's topic is derived exactly as before the platform split.
    const legacy = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`petplay:vrc:instance:v1:${instanceId}`),
    );
    const legacyHex = [...new Uint8Array(legacy).slice(0, 16)]
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    assertEquals(topic, `vrc-inst-${legacyHex}`);
    // Another platform's room with the same id meets elsewhere.
    assertNotEquals(await roomTopic("resonite", instanceId), topic);

    const nonce = randomNonce();
    const proof = await roomPreimageProof({
      roomId: instanceId,
      from: "peers@bob",
      to: "peers@alice",
      nonce,
    });
    assertEquals(
      await verifyRoomPreimageProof({
        proof,
        roomId: instanceId,
        from: "peers@bob",
        to: "peers@alice",
        nonce,
      }),
      true,
    );
    // Knowing only the topic hash, reversing direction, or changing nonce must fail.
    assertEquals(
      await verifyRoomPreimageProof({
        proof,
        roomId: topic,
        from: "peers@bob",
        to: "peers@alice",
        nonce,
      }),
      false,
    );
    assertEquals(
      await verifyRoomPreimageProof({
        proof,
        roomId: instanceId,
        from: "peers@alice",
        to: "peers@bob",
        nonce,
      }),
      false,
    );
    assertEquals(
      await verifyRoomPreimageProof({
        proof,
        roomId: instanceId,
        from: "peers@bob",
        to: "peers@alice",
        nonce: randomNonce(),
      }),
      false,
    );

    const channelBinding = "channel-binding-exporter-value-for-test-123";
    const sig = await signChallenge(id1, {
      actorId: "peers@alice",
      personId: "usr_alice",
      roomId: instanceId,
      nonce,
      channelBinding,
    });
    assertEquals(sig.length, Math.ceil((ML_DSA_65_SIGNATURE_BYTES * 4) / 3));

    assertEquals(
      await verifyChallenge({
        publicKey: id1.publicKey,
        signature: sig,
        actorId: "peers@alice",
        personId: "usr_alice",
        roomId: instanceId,
        nonce,
        channelBinding,
      }),
      true,
    );

    // Wrong or missing TLS channel binding (MITM across two TLS sessions) must fail.
    assertEquals(
      await verifyChallenge({
        publicKey: id1.publicKey,
        signature: sig,
        actorId: "peers@alice",
        personId: "usr_alice",
        roomId: instanceId,
        nonce,
        channelBinding: "different-tls-session-exporter-value-456",
      }),
      false,
    );
    assertEquals(
      await verifyChallenge({
        publicKey: id1.publicKey,
        signature: sig,
        actorId: "peers@alice",
        personId: "usr_alice",
        roomId: instanceId,
        nonce,
      }),
      false,
    );

    // Wrong nonce, wrong instanceId (e.g. only the topic hash), or wrong userId must fail.
    assertEquals(
      await verifyChallenge({
        publicKey: id1.publicKey,
        signature: sig,
        actorId: "peers@alice",
        personId: "usr_alice",
        roomId: instanceId,
        nonce: randomNonce(),
        channelBinding,
      }),
      false,
    );
    assertEquals(
      await verifyChallenge({
        publicKey: id1.publicKey,
        signature: sig,
        actorId: "peers@alice",
        personId: "usr_alice",
        roomId: topic,
        nonce,
        channelBinding,
      }),
      false,
    );
    assertEquals(
      await verifyChallenge({
        publicKey: id1.publicKey,
        signature: sig,
        actorId: "peers@alice",
        personId: "usr_mallory",
        roomId: instanceId,
        nonce,
        channelBinding,
      }),
      false,
    );
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("PeerTrustStore enforces TOFU pinning, mismatch detection, and force re-trust", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-vrctrust-" });
  try {
    const trustPath = join(dir, "vrc-trust.json");
    const bob1 = await loadOrCreateIdentity(join(dir, "bob1.json"));
    const bob2 = await loadOrCreateIdentity(join(dir, "bob2.json"));
    assertNotEquals(bob1.publicKey, bob2.publicKey);

    const store = new PeerTrustStore(trustPath);
    assertEquals(store.evaluate("usr_bob", bob1.publicKey, false), "not_in_instance");
    assertEquals(store.evaluate("usr_bob", bob1.publicKey, true), "pending");

    store.trust({
      userId: "usr_bob",
      publicKey: bob1.publicKey,
      fingerprint: bob1.fingerprint,
      displayName: "Bob",
    });

    // Reload from disk to verify persistence.
    const reloaded = new PeerTrustStore(trustPath);
    assertEquals(reloaded.evaluate("usr_bob", bob1.publicKey, true), "trusted");
    assertEquals(reloaded.evaluate("usr_bob", bob2.publicKey, true), "key_mismatch");
    assertEquals(reloaded.evaluate("usr_bob", bob1.publicKey, false), "not_in_instance");

    assertThrows(() =>
      reloaded.trust({
        userId: "usr_bob",
        publicKey: bob2.publicKey,
        fingerprint: bob2.fingerprint,
        displayName: "Bob",
      })
    );

    reloaded.trust(
      {
        userId: "usr_bob",
        publicKey: bob2.publicKey,
        fingerprint: bob2.fingerprint,
        displayName: "Bob",
      },
      { force: true },
    );
    assertEquals(reloaded.evaluate("usr_bob", bob2.publicKey, true), "trusted");

    assertEquals(reloaded.untrust("usr_bob"), true);
    assertEquals(reloaded.evaluate("usr_bob", bob2.publicKey, true), "pending");
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("PeerTrustStore migrates a version 1 file to platform-keyed people once", () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-vrctrust-v1-" });
  try {
    const trustPath = join(dir, "vrc-trust.json");
    const record = {
      userId: "usr_bob",
      publicKey: "key",
      fingerprint: "aaaa-bbbb-cccc",
      displayName: "Bob",
      trustedAt: "2026-01-01T00:00:00.000Z",
      lastSeenAt: "2026-01-01T00:00:00.000Z",
    };
    Deno.writeTextFileSync(trustPath, JSON.stringify({ version: 1, peers: { usr_bob: record } }));
    const store = new PeerTrustStore(trustPath);
    const bob = personId("vrchat", "usr_bob");
    assertEquals(bob, "vrchat:usr_bob");
    assertEquals(store.evaluate(bob, "key", true), "trusted");
    assertEquals(store.get("usr_bob"), null);
    const saved = JSON.parse(Deno.readTextFileSync(trustPath));
    assertEquals(saved.version, 2);
    assertEquals(Object.keys(saved.peers), [bob]);
    assertEquals(saved.peers[bob].userId, bob);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("PeerTrustStore re-pins a legacy Ed25519 pin to ML-DSA-65, never an ML-DSA one", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-vrctrust-" });
  try {
    const trustPath = join(dir, "vrc-trust.json");
    const bob1 = await loadOrCreateIdentity(join(dir, "bob1.json"));
    const bob2 = await loadOrCreateIdentity(join(dir, "bob2.json"));
    const legacyKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    assertEquals(isLegacyPublicKey(legacyKey), true);
    assertEquals(isLegacyPublicKey(bob1.publicKey), false);

    // A version 1 file, as written before identities moved to ML-DSA-65.
    Deno.writeTextFileSync(
      trustPath,
      JSON.stringify({
        version: 1,
        peers: {
          usr_bob: {
            userId: "usr_bob",
            publicKey: legacyKey,
            fingerprint: "aaaa-bbbb-cccc",
            displayName: "Bob",
            trustedAt: "2026-11-27T00:00:00.000Z",
            lastSeenAt: "2026-11-27T00:00:00.000Z",
          },
        },
      }),
    );
    const store = new PeerTrustStore(trustPath);
    const bob = "vrchat:usr_bob";
    assertEquals(store.evaluate(bob, bob1.publicKey, true), "key_mismatch");
    const params = { userId: bob, publicKey: bob1.publicKey, fingerprint: bob1.fingerprint, displayName: "Bob" };
    assertEquals(store.upgradeLegacyPin(params), true);
    assertEquals(new PeerTrustStore(trustPath).evaluate(bob, bob1.publicKey, true), "trusted");

    // Once on ML-DSA-65, a different key is a real key change: it still has to be confirmed.
    assertEquals(
      store.upgradeLegacyPin({ ...params, publicKey: bob2.publicKey, fingerprint: bob2.fingerprint }),
      false,
    );
    assertEquals(store.evaluate(bob, bob2.publicKey, true), "key_mismatch");
    // Nobody pinned: nothing to upgrade.
    assertEquals(store.upgradeLegacyPin({ ...params, userId: "vrchat:usr_carol" }), false);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
