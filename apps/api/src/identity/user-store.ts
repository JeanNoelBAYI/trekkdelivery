import type { TenantStatus } from '../common/request-context';

export type UserStatus = 'active' | 'suspended' | 'pending_deletion' | 'deleted';

export interface UserRecord {
  id: string;
  tenantId: string;
  phoneE164: string | null;
  email: string | null;
  passwordHash: string | null;
  displayName: string | null;
  locale: string;
  status: UserStatus;
  phoneVerifiedAt: Date | null;
  emailVerifiedAt: Date | null;
  createdAt: Date;
}

/** One role assignment with the permissions its role grants (system or tenant-custom). */
export interface RoleGrant {
  roleKey: string;
  /** NULL tenant = built-in role. Custom roles always count as staff roles. */
  isSystem: boolean;
  scopeType: 'tenant' | 'merchant' | 'city';
  scopeId: string | null;
  permissions: string[];
}

export interface StaffTotp {
  secretEnc: Uint8Array | null;
  enrolledAt: Date | null;
  lastStep: number | null;
}

export interface UserStore {
  findById(id: string): Promise<UserRecord | null>;
  findByPhone(phone: string): Promise<UserRecord | null>;
  findByEmail(email: string): Promise<UserRecord | null>;
  /**
   * Creates a customer from a verified phone and assigns the built-in `customer` role, in one
   * transaction. Safe under a race: if the phone was registered concurrently, returns that user.
   */
  createCustomerByPhone(tenantId: string, phone: string, at: Date): Promise<{ user: UserRecord; created: boolean }>;
  markPhoneVerified(userId: string, at: Date): Promise<void>;
  updateProfile(userId: string, patch: { displayName?: string | null; locale?: string }): Promise<UserRecord>;
  setPasswordHash(userId: string, hash: string): Promise<void>;
  grants(userId: string): Promise<RoleGrant[]>;
  totp(userId: string): Promise<StaffTotp>;
  /** Stores a new pending secret (not yet enrolled). Refused by the caller if already enrolled. */
  setPendingTotp(tenantId: string, userId: string, secretEnc: Uint8Array): Promise<void>;
  confirmTotp(userId: string, step: number, at: Date): Promise<void>;
  /** Compare-and-set: records the step only if it is newer than the stored one (replay protection across pods). */
  advanceTotpStep(userId: string, step: number): Promise<boolean>;
}

export const USER_STORE = Symbol('USER_STORE');

export type { TenantStatus };
