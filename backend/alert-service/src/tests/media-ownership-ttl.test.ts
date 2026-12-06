import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'crypto';
import { signMediaOwnership, verifyMediaOwnership } from '@ecoalert/shared';

test('media ownership proof enforces v2 TTL, binds owner/URL, and rejects expired or legacy v1 proofs', () => {
  const prevSecret = process.env.SERVICE_AUTH_SECRET;
  process.env.SERVICE_AUTH_SECRET = 'test-ttl-ownership-secret-32chars';

  try {
    const owner = 'citizen-ttl-1';
    const url = 'https://media.example.com/evidence/img1.jpg';
    const baseMs = 1_760_000_000_000;

    const proof = signMediaOwnership(owner, url, { ttlSeconds: 900, nowMs: baseMs });
    assert.match(proof, /^v2:\d+:[a-f0-9]{64}$/);

    // Valid before and right at expiry
    assert.equal(verifyMediaOwnership(owner, url, proof, { nowMs: baseMs }), true);
    assert.equal(verifyMediaOwnership(owner, url, proof, { nowMs: baseMs + 899_000 }), true);
    assert.equal(verifyMediaOwnership(owner, url, proof, { nowMs: baseMs + 900_000 }), true);

    // Expired after TTL
    assert.equal(verifyMediaOwnership(owner, url, proof, { nowMs: baseMs + 901_000 }), false);

    // Wrong owner, wrong URL, tampered expiry
    assert.equal(verifyMediaOwnership('other-user', url, proof, { nowMs: baseMs }), false);
    assert.equal(verifyMediaOwnership(owner, `${url}?tamper=1`, proof, { nowMs: baseMs }), false);
    const parts = proof.split(':');
    const tamperedExpiry = `v2:${Number(parts[1]) + 3600}:${parts[2]}`;
    assert.equal(verifyMediaOwnership(owner, url, tamperedExpiry, { nowMs: baseMs }), false);

    // Legacy v1 proof rejected by default, allowed only when opt-in flag set
    const legacyV1 = `v1:${createHmac('sha256', process.env.SERVICE_AUTH_SECRET)
      .update(JSON.stringify([owner, url]))
      .digest('hex')}`;
    assert.equal(verifyMediaOwnership(owner, url, legacyV1), false);
    assert.equal(verifyMediaOwnership(owner, url, legacyV1, { allowLegacyV1: true }), true);
  } finally {
    if (prevSecret === undefined) delete process.env.SERVICE_AUTH_SECRET;
    else process.env.SERVICE_AUTH_SECRET = prevSecret;
  }
});
