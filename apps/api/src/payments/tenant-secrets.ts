import { Inject, Injectable } from '@nestjs/common';
import { CryptoBox } from '../common/crypto-box';
import { ProblemError } from '../common/problem';
import { RequestContextStore } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { DB, type Db } from '../db/db';

export interface PaystackKeys { secretKey: string; publicKey: string }

export const paymentsNotConfigured = () =>
  new ProblemError(503, 'PAYMENTS_NOT_CONFIGURED', 'Card payments are not set up for this service yet', 'Pay with cash on delivery, or try later');

/**
 * Provider credentials, AES-256-GCM sealed and bound to (tenant, provider). The API role can write them
 * and read metadata but never the ciphertext (column grant); reading goes through the platform role here.
 */
@Injectable()
export class TenantSecrets {
  private readonly box: CryptoBox;

  constructor(@Inject(DB) private readonly db: Db, @Inject(ENV) env: Env) {
    this.box = new CryptoBox(env.DATA_ENCRYPTION_KEY);
  }

  private aad = (tenantId: string, provider: string) => `tenant-secret:${tenantId}:${provider}`;

  async put(provider: string, value: unknown): Promise<void> {
    const tenantId = RequestContextStore.requireTenant().id;
    const sealed = this.box.seal(JSON.stringify(value), this.aad(tenantId, provider));
    // UPDATE then INSERT (not ON CONFLICT, which would need read access to the ciphertext column).
    await this.db.inTenant(async (tx) => {
      const n = await tx.$executeRaw`
        UPDATE tenant_secrets SET ciphertext = ${sealed}, key_version = 1, updated_at = now(), last_verified_at = NULL
        WHERE tenant_id = ${tenantId}::uuid AND provider = ${provider}`;
      if (n === 0) {
        await tx.$executeRaw`
          INSERT INTO tenant_secrets (tenant_id, provider, ciphertext, key_version, updated_at)
          VALUES (${tenantId}::uuid, ${provider}, ${sealed}, 1, now())`;
      }
    });
  }

  async metadata(provider: string): Promise<{ updatedAt: Date; lastVerifiedAt: Date | null } | null> {
    const rows = await this.db.inTenant((tx) => tx.$queryRaw<Array<{ updatedAt: Date; lastVerifiedAt: Date | null }>>`
      SELECT updated_at AS "updatedAt", last_verified_at AS "lastVerifiedAt" FROM tenant_secrets WHERE provider = ${provider}`);
    return rows[0] ?? null;
  }

  /** The provider accepted these credentials (a balance or account call succeeded). */
  async markVerified(provider: string): Promise<void> {
    await this.db.inTenant((tx) => tx.$executeRaw`UPDATE tenant_secrets SET last_verified_at = now() WHERE provider = ${provider}`);
  }

  async remove(provider: string): Promise<boolean> {
    return (await this.db.inTenant((tx) => tx.$executeRaw`DELETE FROM tenant_secrets WHERE provider = ${provider}`)) > 0;
  }

  async get<T>(provider: string, tenantId: string = RequestContextStore.requireTenant().id): Promise<T | null> {
    const rows = await this.db.client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE trekk_platform');
      return tx.$queryRaw<Array<{ ciphertext: Uint8Array }>>`
        SELECT ciphertext FROM tenant_secrets WHERE tenant_id = ${tenantId}::uuid AND provider = ${provider}`;
    });
    if (!rows[0]) return null;
    return JSON.parse(this.box.open(rows[0].ciphertext, this.aad(tenantId, provider))) as T;
  }

  async paystack(tenantId?: string): Promise<PaystackKeys> {
    const k = await this.get<PaystackKeys>('paystack', tenantId);
    if (!k) throw paymentsNotConfigured();
    return k;
  }
}
