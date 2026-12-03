import { assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import {
  IDENTITY_ALGORITHM,
  instancePreimageProof,
  loadOrCreateIdentity,
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  randomNonce,
  signChallenge,
  verifyChallenge,
  verifyInstancePreimageProof,
  vrcInstanceTopic,
  vrcInstanceTopicKey,
  VrcTrustStore,
} from "../../classes/vrc/identity.ts";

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
    const topic = await vrcInstanceTopic(instanceId);
    const topicKey = await vrcInstanceTopicKey(instanceId);
    assertEquals(topic.startsWith("vrc-inst-"), true);
    assertEquals(topic.includes("wrld_abc"), false);
    assertEquals(topicKey.length, 43); // 32 bytes base64url without padding
    assertNotEquals(topicKey, topic);
    assertEquals(topicKey, await vrcInstanceTopicKey(instanceId));

    const nonce = randomNonce();
    const proof = await instancePreimageProof({
      instanceId,
      from: "vrcPeers@bob",
      to: "vrcPeers@alice",
      nonce,
    });
    assertEquals(
      await verifyInstancePreimageProof({
        proof,
        instanceId,
        from: "vrcPeers@bob",
        to: "vrcPeers@alice",
        nonce,
      }),
      true,
    );
    // Knowing only the topic hash, reversing direction, or changing nonce must fail.
    assertEquals(
      await verifyInstancePreimageProof({
        proof,
        instanceId: topic,
        from: "vrcPeers@bob",
        to: "vrcPeers@alice",
        nonce,
      }),
      false,
    );
    assertEquals(
      await verifyInstancePreimageProof({
        proof,
        instanceId,
        from: "vrcPeers@alice",
        to: "vrcPeers@bob",
        nonce,
      }),
      false,
    );
    assertEquals(
      await verifyInstancePreimageProof({
        proof,
        instanceId,
        from: "vrcPeers@bob",
        to: "vrcPeers@alice",
        nonce: randomNonce(),
      }),
      false,
    );

    const channelBinding = "channel-binding-exporter-value-for-test-123";
    const sig = await signChallenge(id1, {
      actorId: "vrcPeers@alice",
      vrcUserId: "usr_alice",
      instanceId,
      nonce,
      channelBinding,
    });
    assertEquals(sig.length, Math.ceil((ML_DSA_65_SIGNATURE_BYTES * 4) / 3));

    assertEquals(
      await verifyChallenge({
        publicKey: id1.publicKey,
        signature: sig,
        actorId: "vrcPeers@alice",
        vrcUserId: "usr_alice",
        instanceId,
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
        actorId: "vrcPeers@alice",
        vrcUserId: "usr_alice",
        instanceId,
        nonce,
        channelBinding: "different-tls-session-exporter-value-456",
      }),
      false,
    );
    assertEquals(
      await verifyChallenge({
        publicKey: id1.publicKey,
        signature: sig,
        actorId: "vrcPeers@alice",
        vrcUserId: "usr_alice",
        instanceId,
        nonce,
      }),
      false,
    );

    // Wrong nonce, wrong instanceId (e.g. only the topic hash), or wrong userId must fail.
    assertEquals(
      await verifyChallenge({
        publicKey: id1.publicKey,
        signature: sig,
        actorId: "vrcPeers@alice",
        vrcUserId: "usr_alice",
        instanceId,
        nonce: randomNonce(),
        channelBinding,
      }),
      false,
    );
    assertEquals(
      await verifyChallenge({
        publicKey: id1.publicKey,
        signature: sig,
        actorId: "vrcPeers@alice",
        vrcUserId: "usr_alice",
        instanceId: topic,
        nonce,
        channelBinding,
      }),
      false,
    );
    assertEquals(
      await verifyChallenge({
        publicKey: id1.publicKey,
        signature: sig,
        actorId: "vrcPeers@alice",
        vrcUserId: "usr_mallory",
        instanceId,
        nonce,
        channelBinding,
      }),
      false,
    );
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("VrcTrustStore enforces TOFU pinning, mismatch detection, and force re-trust", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "petplay-vrctrust-" });
  try {
    const trustPath = join(dir, "vrc-trust.json");
    const bob1 = await loadOrCreateIdentity(join(dir, "bob1.json"));
    const bob2 = await loadOrCreateIdentity(join(dir, "bob2.json"));
    assertNotEquals(bob1.publicKey, bob2.publicKey);

    const store = new VrcTrustStore(trustPath);
    assertEquals(store.evaluate("usr_bob", bob1.publicKey, false), "not_in_instance");
    assertEquals(store.evaluate("usr_bob", bob1.publicKey, true), "pending");

    store.trust({
      userId: "usr_bob",
      publicKey: bob1.publicKey,
      fingerprint: bob1.fingerprint,
      displayName: "Bob",
    });

    // Reload from disk to verify persistence.
    const reloaded = new VrcTrustStore(trustPath);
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
