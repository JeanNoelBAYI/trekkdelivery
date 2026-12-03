import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { z } from 'zod';
import type { Principal } from '../common/request-context';
import { apiSchema, Contract, ValidBody } from '../openapi/contract';
import { Timestamp } from '../openapi/common-schemas';
import { AccountService, ASSIGNABLE_STAFF_ROLES } from './account.service';
import { PASSWORD_MAX } from './crypto';
import { Can, CurrentPrincipal, Public } from './decorators';

const LinkToken = z.string().regex(/^[A-Za-z0-9_-]{40,64}$/, 'Invalid link');

const ForgotBody = apiSchema('ForgotPasswordRequest', 'request', z.object({ email: z.string().trim().email().max(200) }));
const ForgotSchema = apiSchema('ForgotPasswordResult', 'response', z.object({ sent: z.literal(true) }));
const SetPasswordBody = apiSchema('LinkPasswordRequest', 'request', z.object({ token: LinkToken, password: z.string().min(1).max(PASSWORD_MAX) }));
const LinkDoneSchema = apiSchema('LinkPasswordResult', 'response', z.object({ email: z.string().nullable(), signInUrl: z.string() }));

const StaffMember = z.object({
  id: z.string(), email: z.string().nullable(), name: z.string().nullable(), status: z.string(), roles: z.array(z.string()),
  invitePending: z.boolean().describe('Invited, password not chosen yet'), authenticator: z.boolean(), createdAt: Timestamp,
});
const StaffSchema = apiSchema('StaffMember', 'response', StaffMember);
const StaffListSchema = apiSchema('StaffList', 'response', z.object({ data: z.array(StaffMember) }));
const InviteBody = apiSchema('InviteStaffRequest', 'request', z.object({
  email: z.string().trim().email().max(200), name: z.string().trim().min(2).max(120), role: z.enum(ASSIGNABLE_STAFF_ROLES),
}));
const InviteSchema = apiSchema('StaffInvite', 'response', z.object({
  staff: StaffMember, inviteUrl: z.string().describe('The link that was emailed; share it another way if the email did not arrive'), emailed: z.boolean(),
}));
const ResendSchema = apiSchema('StaffInviteResent', 'response', z.object({ inviteUrl: z.string(), emailed: z.boolean() }));
const AccessBody = apiSchema('StaffAccessRequest', 'request', z.object({ active: z.boolean(), reason: z.string().trim().min(3).max(300) }));
const ReasonBody = apiSchema('StaffReasonRequest', 'request', z.object({ reason: z.string().trim().min(3).max(300) }));

/** Email links: password reset and invite acceptance. Public within the tenant (the link is the credential). */
@Controller('auth')
export class AccountLinksController {
  constructor(private readonly accounts: AccountService) {}

  @Post('password/forgot') @Public() @HttpCode(202)
  @Contract({
    operationId: 'forgotPassword', tag: 'Auth', summary: 'Email a password reset link',
    description: 'Same answer whether or not the email has an account. 3 per hour per email, 10 per hour per IP.',
    body: ForgotBody, response: { status: 202, schema: ForgotSchema }, errors: ['RATE_LIMITED'],
  })
  forgot(@ValidBody() b: z.infer<typeof ForgotBody>) {
    return this.accounts.forgot(b.email);
  }

  @Post('password/reset') @Public() @HttpCode(200)
  @Contract({
    operationId: 'resetPassword', tag: 'Auth', summary: 'Choose a new password from an emailed link (signs out every device)',
    body: SetPasswordBody, response: { status: 200, schema: LinkDoneSchema }, errors: ['LINK_INVALID', 'PASSWORD_WEAK'],
  })
  reset(@ValidBody() b: z.infer<typeof SetPasswordBody>) {
    return this.accounts.reset(b.token, b.password);
  }

  @Post('invites/accept') @Public() @HttpCode(200)
  @Contract({
    operationId: 'acceptInvite', tag: 'Auth', summary: 'Choose a password from a staff invite link',
    body: SetPasswordBody, response: { status: 200, schema: LinkDoneSchema }, errors: ['LINK_INVALID', 'PASSWORD_WEAK'],
  })
  accept(@ValidBody() b: z.infer<typeof SetPasswordBody>) {
    return this.accounts.acceptInvite(b.token, b.password);
  }
}

const uuid = () => new ParseUUIDPipe();

@Controller('admin/staff')
export class StaffController {
  constructor(private readonly accounts: AccountService) {}

  @Get() @Can('staff.manage')
  @Contract({ operationId: 'adminListStaff', tag: 'Admin: staff', summary: 'Staff, their roles, pending invites and authenticators', response: { status: 200, schema: StaffListSchema } })
  list() {
    return this.accounts.staff();
  }

  @Post() @Can('staff.manage') @HttpCode(201)
  @Contract({
    operationId: 'adminInviteStaff', tag: 'Admin: staff', summary: 'Invite a staff member by email (link valid 3 days)',
    description: 'Only a super admin can invite another super admin.',
    body: InviteBody, response: { status: 201, schema: InviteSchema }, errors: ['EMAIL_IN_USE', 'ROLE_NOT_ALLOWED'],
  })
  invite(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof InviteBody>) {
    return this.accounts.invite(p, b);
  }

  @Post(':id/invite') @Can('staff.manage') @HttpCode(200)
  @Contract({ operationId: 'adminResendInvite', tag: 'Admin: staff', summary: 'New invite link (the previous one stops working)', response: { status: 200, schema: ResendSchema } })
  resend(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.accounts.resendInvite(p, id);
  }

  @Post(':id/access') @Can('staff.manage') @HttpCode(200)
  @Contract({
    operationId: 'adminSetStaffAccess', tag: 'Admin: staff', summary: 'Remove a staff member’s access (signs them out everywhere) or restore it',
    body: AccessBody, response: { status: 200, schema: StaffSchema }, errors: ['NOT_ON_YOURSELF', 'ROLE_NOT_ALLOWED'],
  })
  access(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof AccessBody>) {
    return this.accounts.setAccess(p, id, b.active, b.reason);
  }

  @Post(':id/authenticator/reset') @Can('staff.manage') @HttpCode(200)
  @Contract({
    operationId: 'adminResetAuthenticator', tag: 'Admin: staff', summary: 'Clear a colleague\'s authenticator (lost phone); they enrol again at next sign-in',
    body: ReasonBody, response: { status: 200, schema: StaffSchema }, errors: ['NOT_ON_YOURSELF', 'ROLE_NOT_ALLOWED'],
  })
  resetAuthenticator(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ValidBody() b: z.infer<typeof ReasonBody>) {
    return this.accounts.resetAuthenticator(p, id, b.reason);
  }
}
