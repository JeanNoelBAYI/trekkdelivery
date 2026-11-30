import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ProblemError } from '../common/problem';
import { ENV, type Env } from '../config/env';
import { keyedHash, randomToken, safeEqual } from './crypto';

/** How a login was proven. Staff roles are only granted to `mfa` sessions. */
export type AuthLevel = 'otp' | 'password' | 'mfa';

/**
 * One row per refresh token. Rows sharing `familyId` are one login on one device.
 * A refresh rotates: the presented row is marked rotated and a new row is created.
 */
export interface SessionRow {
  id: string;
  tenantId: string;
  userId: string;
  familyId: string;
  deviceId: string | null;
  refreshHash: string;
  authLevel: AuthLevel;
  createdAt: Date;
  expiresAt: Date;
  /** The login's hard end. No rotation extends past it. */
  familyExpiresAt: Date;
  rotatedAt: Date | null;
  revokedAt: Date | null;
  revokeReason: string | null;
}

export interface SessionStore {
  insert(row: SessionRow): Promise<void>;
  findById(id: string): Promise<SessionRow | null>;
  /** Compare-and-set: marks the row rotated only if it is not already rotated or revoked. Returns whether it won. */
  markRotated(id: string, at: Date): Promise<boolean>;
  revokeFamily(familyId: string, at: Date, reason: string): Promise<void>;
  /** Revokes every family of the user, optionally keeping one (the caller's own device). */
  revokeAllForUser(userId: string, at: Date, reason: string, exceptFamilyId?: string): Promise<void>;
  /** Raises the auth level of every live row in the family (after TOTP enrolment). */
  upgradeFamily(familyId: string, level: AuthLevel): Promise<void>;
  /** Live rows (newest per family) for the user. */
  listActive(userId: string, now: Date): Promise<SessionRow[]>;
}

export const SESSION_STORE = Symbol('SESSION_STORE');

/** A refresh token re-presented within this window after rotation is treated as a client retry race, not theft. */
export const REUSE_GRACE_MS = 20_000;

export const refreshErrors = {
  invalid: () => new ProblemError(401, 'REFRESH_INVALID', 'Session expired, please sign in again'),
  reused: () => new ProblemError(401, 'REFRESH_REUSED', 'Session revoked for your security, please sign in again'),
  concurrent: () => new ProblemError(409, 'REFRESH_CONCURRENT', 'Session is already being refreshed, retry with the newest token'),
};

export interface IssuedRefresh {
  /** Opaque token returned to the client: `<rowId>.<secret>`. Only its hash is stored. */
  token: string;
  familyId: string;
  expiresAt: Date;
  authLevel: AuthLevel;
}

@Injectable()
export class SessionService {
  constructor(
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async start(
    tenantId: string,
    userId: string,
    deviceId: string | null,
    now = new Date(),
    authLevel: AuthLevel = 'otp',
  ): Promise<IssuedRefresh> {
    const familyExpiresAt = new Date(now.getTime() + this.env.SESSION_MAX_DAYS * 86_400_000);
    return this.issue({ tenantId, userId, deviceId, familyId: randomUUID(), authLevel, familyExpiresAt }, now);
  }

  /**
   * Rotates a refresh token. Presenting an already-rotated token after the grace window
   * means it was copied: the whole family is revoked (OAuth 2.0 Security BCP, refresh token reuse detection).
   */
  async rotate(presented: string, now = new Date()): Promise<IssuedRefresh & { userId: string; tenantId: string }> {
    const [id, secret] = presented.split('.', 2);
    if (!id || !secret || !/^[0-9a-f-]{36}$/.test(id)) throw refreshErrors.invalid();
    const row = await this.store.findById(id);
    if (!row || !safeEqual(row.refreshHash, keyedHash(this.env.HASH_PEPPER, 'refresh', row.id, secret))) {
      throw refreshErrors.invalid();
    }
    if (row.revokedAt || row.expiresAt <= now || row.familyExpiresAt <= now) throw refreshErrors.invalid();
    if (row.rotatedAt) {
      if (now.getTime() - row.rotatedAt.getTime() <= REUSE_GRACE_MS) throw refreshErrors.concurrent();
      await this.store.revokeFamily(row.familyId, now, 'refresh_reuse_detected');
      throw refreshErrors.reused();
    }
    if (!(await this.store.markRotated(row.id, now))) throw refreshErrors.concurrent();
    const next = await this.issue(row, now);
    return { ...next, userId: row.userId, tenantId: row.tenantId };
  }

  revokeFamily(familyId: string, reason: string, now = new Date()): Promise<void> {
    return this.store.revokeFamily(familyId, now, reason);
  }

  /** Password change, suspension: sign out everywhere (optionally except the current device). */
  revokeAll(userId: string, reason: string, now = new Date(), exceptFamilyId?: string): Promise<void> {
    return this.store.revokeAllForUser(userId, now, reason, exceptFamilyId);
  }

  upgrade(familyId: string, level: AuthLevel): Promise<void> {
    return this.store.upgradeFamily(familyId, level);
  }

  listActive(userId: string, now = new Date()): Promise<SessionRow[]> {
    return this.store.listActive(userId, now);
  }

  private async issue(
    base: Pick<SessionRow, 'tenantId' | 'userId' | 'deviceId' | 'familyId' | 'authLevel' | 'familyExpiresAt'>,
    now: Date,
  ): Promise<IssuedRefresh> {
    const id = randomUUID();
    const secret = randomToken(32);
    const sliding = now.getTime() + this.env.REFRESH_TOKEN_TTL_DAYS * 86_400_000;
    const expiresAt = new Date(Math.min(sliding, base.familyExpiresAt.getTime()));
    await this.store.insert({
      id,
      tenantId: base.tenantId,
      userId: base.userId,
      familyId: base.familyId,
      deviceId: base.deviceId,
      refreshHash: keyedHash(this.env.HASH_PEPPER, 'refresh', id, secret),
      authLevel: base.authLevel,
      createdAt: now,
      expiresAt,
      familyExpiresAt: base.familyExpiresAt,
      rotatedAt: null,
      revokedAt: null,
      revokeReason: null,
    });
    return { token: `${id}.${secret}`, familyId: base.familyId, expiresAt, authLevel: base.authLevel };
  }
}
