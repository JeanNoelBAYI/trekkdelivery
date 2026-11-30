import { z } from 'zod';
import { apiSchema } from '../openapi/contract';

const DeviceId = z.string().trim().min(1).max(100).regex(/^[\w.:-]+$/, 'letters, digits and . _ : - only')
  .describe('Stable per-install id, shown in the session list');
const Phone = z.string().trim().min(7).max(25).describe('Any common format, e.g. 0803 123 4567 or +2348031234567');
const Code = z.string().trim().regex(/^\d{6}$/, 'must be 6 digits');
const Timestamp = z.string().describe('ISO-8601 UTC');

// ───────────── Requests ─────────────

export const OtpRequestBody = apiSchema('OtpRequestBody', 'request', z.object({
  phone: Phone,
  purpose: z.literal('login').default('login'),
}));

export const OtpVerifyBody = apiSchema('OtpVerifyBody', 'request', z.object({
  phone: Phone,
  code: Code,
  deviceId: DeviceId.optional(),
}));

export const LoginBody = apiSchema('LoginBody', 'request', z.object({
  identifier: z.string().trim().min(3).max(254).describe('Email or phone'),
  password: z.string().min(1).max(256),
  totp: Code.optional().describe('Authenticator code. Required for staff who have enrolled'),
  deviceId: DeviceId.optional(),
}));

export const RefreshBody = apiSchema('RefreshBody', 'request', z.object({
  refreshToken: z.string().min(40).max(200),
}));

export const TotpConfirmBody = apiSchema('TotpConfirmBody', 'request', z.object({ code: Code }));

export const LOCALES = ['en-NG', 'en', 'fr', 'yo', 'ha', 'ig', 'pcm'] as const;

export const UpdateMeBody = apiSchema('UpdateMeBody', 'request', z
  .object({
    displayName: z.string().trim().min(1).max(120).nullable().optional(),
    locale: z.enum(LOCALES).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'nothing to update'));

export const ChangePasswordBody = apiSchema('ChangePasswordBody', 'request', z.object({
  currentPassword: z.string().max(256).optional().describe('Required when the account already has a password'),
  newPassword: z.string().max(256).describe('At least 10 characters; not common, not containing your name, email or phone'),
}));

// ───────────── Responses ─────────────

export const PublicUserSchema = apiSchema('PublicUser', 'response', z.object({
  id: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  locale: z.string(),
  phoneVerified: z.boolean(),
  hasPassword: z.boolean(),
  roles: z.array(z.string()).describe('Roles active in this session (staff roles need an MFA session)'),
}));

export const TokenResponseSchema = apiSchema('TokenResponse', 'response', z.object({
  tokenType: z.literal('Bearer'),
  accessToken: z.string(),
  accessTokenExpiresAt: Timestamp,
  refreshToken: z.string().describe('Store securely. Rotates on every refresh; the previous one stops working'),
  refreshTokenExpiresAt: Timestamp,
  user: PublicUserSchema,
  mfaEnrollmentRequired: z.boolean().describe('Staff roles are held back until an authenticator app is set up'),
  withheldRoles: z.array(z.string()),
}));

export const OtpRequestedSchema = apiSchema('OtpRequested', 'response', z.object({
  sentTo: z.string().describe('Masked phone number'),
  expiresAt: Timestamp,
}));

export const SessionListSchema = apiSchema('SessionList', 'response', z.object({
  data: z.array(z.object({
    id: z.string(),
    deviceId: z.string().nullable(),
    authLevel: z.enum(['otp', 'password', 'mfa']),
    lastRefreshedAt: Timestamp,
    expiresAt: Timestamp,
    current: z.boolean(),
  })),
}));

export const TotpEnrollmentSchema = apiSchema('TotpEnrollment', 'response', z.object({
  secret: z.string().describe('Base32 secret for manual entry'),
  otpauthUri: z.string().describe('Render as a QR code'),
}));

export const TotpConfirmedSchema = apiSchema('TotpConfirmed', 'response', z.object({
  accessToken: z.string(),
  accessTokenExpiresAt: Timestamp,
  roles: z.array(z.string()),
}));
