import { createHmac, timingSafeEqual } from 'crypto';

const mediaSecret = () => process.env.SERVICE_AUTH_SECRET || process.env.JWT_SECRET || '';
const DEFAULT_TTL_SECONDS = 900;

export interface MediaOwnershipSignOptions {
  ttlSeconds?: number;
  nowMs?: number;
}

export interface MediaOwnershipVerifyOptions {
  nowMs?: number;
  allowLegacyV1?: boolean;
}

function resolveTtlSeconds(ttlSeconds?: number): number {
  const raw = ttlSeconds ?? Number(process.env.MEDIA_OWNERSHIP_TTL_SECONDS || DEFAULT_TTL_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0 || !Number.isInteger(raw)) {
    throw new Error('Media ownership TTL must be a positive integer');
  }
  return raw;
}

function computeV2Digest(secret: string, ownerId: string, url: string, expiresAtSec: number): string {
  return createHmac('sha256', secret).update(JSON.stringify([ownerId, url, expiresAtSec])).digest('hex');
}

export function signMediaOwnership(ownerId: string, url: string, options?: MediaOwnershipSignOptions): string {
  const secret = mediaSecret();
  if (secret.length < 16) throw new Error('Media ownership signing is not configured');
  const ttlSeconds = resolveTtlSeconds(options?.ttlSeconds);
  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  const expiresAtSec = nowSec + ttlSeconds;
  return `v2:${expiresAtSec}:${computeV2Digest(secret, ownerId, url, expiresAtSec)}`;
}

export function verifyMediaOwnership(
  ownerId: string,
  url: string,
  proof: string,
  options?: MediaOwnershipVerifyOptions,
): boolean {
  const secret = mediaSecret();
  if (secret.length < 16) return false;

  const v2Match = /^v2:(\d+):([a-f0-9]{64})$/.exec(proof);
  if (v2Match) {
    const expiresAtSec = Number(v2Match[1]);
    const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
    if (!Number.isSafeInteger(expiresAtSec) || nowSec > expiresAtSec) {
      return false;
    }
    const expected = Buffer.from(`v2:${expiresAtSec}:${computeV2Digest(secret, ownerId, url, expiresAtSec)}`);
    const received = Buffer.from(proof);
    return expected.length === received.length && timingSafeEqual(expected, received);
  }

  if (options?.allowLegacyV1 && /^v1:[a-f0-9]{64}$/.test(proof)) {
    const expected = Buffer.from(
      `v1:${createHmac('sha256', secret).update(JSON.stringify([ownerId, url])).digest('hex')}`,
    );
    const received = Buffer.from(proof);
    return expected.length === received.length && timingSafeEqual(expected, received);
  }

  return false;
}
