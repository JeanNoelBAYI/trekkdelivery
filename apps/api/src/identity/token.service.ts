import { Inject, Injectable } from '@nestjs/common';
import { errors as joseErrors, jwtVerify, SignJWT } from 'jose';
import { Problems } from '../common/problem';
import type { Principal } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { isPermission } from './permissions';

const ISSUER = 'trekk';
/** Tenant apps. The Platform Console uses a different audience so its tokens never work here. */
const AUDIENCE = 'trekk-tenant';

export interface AccessClaims {
  userId: string;
  tenantId: string;
  sessionId: string;
  roles: readonly string[];
  permissions: Iterable<string>;
  merchantIds?: readonly string[];
  courierId?: string;
}

/** Short-lived access JWTs (HS256). Verification is stateless; revocation relies on the 10-minute TTL plus refresh-token revocation. */
@Injectable()
export class TokenService {
  private readonly key: Uint8Array;

  constructor(@Inject(ENV) private readonly env: Env) {
    this.key = new TextEncoder().encode(env.JWT_ACCESS_SECRET);
  }

  async issueAccess(c: AccessClaims, now = new Date()): Promise<{ token: string; expiresAt: Date }> {
    const iat = Math.floor(now.getTime() / 1000);
    const exp = iat + this.env.ACCESS_TOKEN_TTL_SECONDS;
    const token = await new SignJWT({
      tid: c.tenantId,
      sid: c.sessionId,
      roles: [...c.roles],
      perms: [...c.permissions],
      ...(c.merchantIds?.length ? { mid: [...c.merchantIds] } : {}),
      ...(c.courierId ? { cid: c.courierId } : {}),
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(c.userId)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(this.key);
    return { token, expiresAt: new Date(exp * 1000) };
  }

  async verifyAccess(token: string, now = new Date()): Promise<Principal> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithms: ['HS256'],
        currentDate: now,
      });
      const { sub, tid, sid, roles, perms, mid, cid } = payload as Record<string, unknown>;
      if (typeof sub !== 'string' || typeof tid !== 'string' || typeof sid !== 'string') throw new Error('claims');
      if (!Array.isArray(roles) || !Array.isArray(perms)) throw new Error('claims');
      return {
        userId: sub,
        tenantId: tid,
        sessionId: sid,
        roles: roles.filter((r): r is string => typeof r === 'string'),
        // Unknown permission strings are dropped, so a stale token cannot grant a removed permission.
        permissions: new Set(perms.filter((p): p is string => typeof p === 'string' && isPermission(p))),
        merchantIds: Array.isArray(mid) ? mid.filter((m): m is string => typeof m === 'string') : [],
        ...(typeof cid === 'string' ? { courierId: cid } : {}),
      };
    } catch (err) {
      if (err instanceof joseErrors.JWTExpired) throw Problems.unauthenticated('Access token expired');
      throw Problems.unauthenticated('Invalid access token');
    }
  }
}
