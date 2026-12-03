import { DynamicModule, MiddlewareConsumer, Module, NestModule, Provider } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, DiscoveryModule } from '@nestjs/core';
import { ContextMiddleware } from './common/context.middleware';
import { ProblemFilter } from './common/problem.filter';
import { RATE_LIMITER, type RateLimiter } from './common/rate-limiter';
import { ENV, type Env } from './config/env';
import { HealthController } from './health/health.controller';
import { TenantController } from './tenancy/tenant.controller';
import { ResponseCheckInterceptor } from './openapi/response-check.interceptor';
import { AUDIT_WRITER, type AuditWriter } from './audit/audit';
import { AuthController, MeController } from './identity/auth.controller';
import { AuthService } from './identity/auth.service';
import { USER_STORE, type UserStore } from './identity/user-store';
import { IDEMPOTENCY_STORE, IdempotencyInterceptor, type IdempotencyStore } from './idempotency/idempotency';
import { AccessGuard } from './identity/access.guard';
import { OTP_STORE, OtpService, SMS_SENDER, type OtpStore, type SmsSender } from './identity/otp.service';
import { SESSION_STORE, SessionService, type SessionStore } from './identity/session.service';
import { TokenService } from './identity/token.service';
import { TENANT_DIRECTORY, type TenantDirectory } from './tenancy/tenant-directory';
import { CLOCK, systemClock, type Clock } from './common/clock';
import { DB, type Db } from './db/db';
import { AddressesController, AdminGeoController, GeoController } from './geo/geo.controller';
import { GeoService } from './geo/geo.service';
import { AdminMerchantsController, DiscoveryController, MerchantPortalController } from './catalog/catalog.controller';
import { CatalogService } from './catalog/catalog.service';
import { MerchantService } from './catalog/merchant.service';
import { AdminPricingController, AdminPromotionsController } from './pricing/pricing.controller';
import { PricingService } from './pricing/pricing.service';
import { CartController } from './cart/cart.controller';
import { CartService } from './cart/cart.service';
import { EstimateRouting, ROUTING, type RoutingProvider } from './routing/routing';
import { AdminOrdersController, MerchantOrdersController, OrdersController, WebhooksController } from './orders/orders.controller';
import { OrdersService } from './orders/orders.service';
import { PaymentsService } from './payments/payments.service';
import { HttpPaystack, PAYSTACK, PAYSTACK_TRANSFERS, type PaystackGateway, type TransferGateway } from './payments/paystack';
import { TenantSecrets } from './payments/tenant-secrets';
import { BanksController } from './payments/banks.controller';
import { AdminDispatchController, CourierController, DispatchTimer } from './dispatch/dispatch.controller';
import { CouriersService } from './dispatch/couriers.service';
import { DispatchService } from './dispatch/dispatch.service';
import { FinanceService } from './finance/finance.service';
import { BrandingController, FinanceController, OpsController, PlatformController, PlatformHealthController } from './ops/ops.controller';
import { OpsService } from './ops/ops.service';
import { PlatformService } from './platform/platform.service';
import { AdminCommissionController, PortalController } from './merchant-portal/portal.controller';
import { PortalService } from './merchant-portal/portal.service';
import { PrivacyController, ReviewsController, SupportController } from './engagement/engagement.controller';
import { EngagementService } from './engagement/engagement.service';
import { AdminLedgerController } from './ledger/ledger.controller';
import { IntegrationsController } from './integrations/integrations.controller';
import { IntegrationsService, PROVIDER_FETCH } from './integrations/integrations.service';
import { IDENTITY_CHECK, SandboxIdentityCheck, type IdentityCheck } from './integrations/kyc';
import type { FetchLike } from './common/provider-http';
import { PlacesController } from './geo/places.controller';
import { AccountLinksController, StaffController } from './identity/account.controller';
import { AccountService } from './identity/account.service';
import { NotificationsController, OutboxTimer } from './notifications/notifications.controller';
import { NotificationsService } from './notifications/notifications.service';
import { READINESS_CHECKS, type ReadinessCheck } from './health/lifecycle';
import { BREACHED_PASSWORDS, NoBreachCheck, PwnedPasswords, type BreachedPasswords } from './identity/breached-passwords';
import { ExpoPushSender, MemoryPushSender, PUSH_SENDER, type PushSender } from './notifications/push';
import { MAILER, MemoryMailer, SmtpMailer, type Mailer } from './integrations/mailer';
import { PLACES, placesFromEnv, type PlacesProvider } from './integrations/places';
import { LedgerService } from './ledger/ledger.service';

/**
 * Infrastructure adapters are injected, not imported, so the same module runs against
 * Postgres/Redis in production and in-memory fakes in unit tests.
 */
export interface Adapters {
  tenantDirectory: TenantDirectory;
  idempotencyStore: IdempotencyStore;
  sessionStore: SessionStore;
  otpStore: OtpStore;
  smsSender: SmsSender;
  rateLimiter: RateLimiter;
  userStore: UserStore;
  auditWriter: AuditWriter;
  /** Postgres for modules that query it directly (geo, catalogue): spatial SQL has no useful in-memory fake. */
  db: Db;
  clock?: Clock;
  /** Road distance provider. Defaults to the offline estimate (development and tests). */
  routing?: RoutingProvider;
  /** Paystack HTTP client. Tests pass a fake. */
  paystack?: PaystackGateway;
  transfers?: TransferGateway;
  /** Courier identity checks. Defaults to the development sandbox. */
  identityCheck?: IdentityCheck;
  /** Address search. Defaults to Google when MAPS_PROVIDER=google with a key, else the development list. */
  places?: PlacesProvider;
  /** Email. Defaults to SMTP_URL when set, else an in-memory mailbox. */
  mailer?: Mailer;
  /** Breached-password check. Defaults to Have I Been Pwned except in tests. */
  breachedPasswords?: BreachedPasswords;
  /** Readiness checks besides the database (main.ts adds Redis). */
  readinessChecks?: Record<string, ReadinessCheck>;
  /** Push. Defaults to Expo when PUSH_PROVIDER=expo, else in memory. */
  push?: PushSender;
  /** Fake HTTP for provider adapters built inside the module (credential checks). */
  providerFetch?: FetchLike;
  /** Extra controllers (tests use this to mount probe routes). */
  extraControllers?: Array<new (...args: never[]) => unknown>;
  extraProviders?: Provider[];
}

@Module({})
export class AppModule implements NestModule {
  static forRoot(env: Env, a: Adapters): DynamicModule {
    return {
      module: AppModule,
      imports: [DiscoveryModule],
      controllers: [
        HealthController, TenantController, AuthController, MeController,
        GeoController, AddressesController, AdminGeoController,
        DiscoveryController, MerchantPortalController, AdminMerchantsController,
        CartController, AdminPricingController, AdminPromotionsController,
        OrdersController, MerchantOrdersController, AdminOrdersController, WebhooksController, AdminLedgerController,
        ReviewsController, SupportController, PrivacyController, CourierController, AdminDispatchController, PortalController, AdminCommissionController, OpsController, FinanceController, BrandingController, PlatformController, PlatformHealthController, IntegrationsController, PlacesController, AccountLinksController, StaffController, NotificationsController, BanksController,
        ...(a.extraControllers ?? []),
      ],
      providers: [
        { provide: ENV, useValue: env },
        { provide: TENANT_DIRECTORY, useValue: a.tenantDirectory },
        { provide: IDEMPOTENCY_STORE, useValue: a.idempotencyStore },
        { provide: SESSION_STORE, useValue: a.sessionStore },
        { provide: OTP_STORE, useValue: a.otpStore },
        { provide: SMS_SENDER, useValue: a.smsSender },
        { provide: RATE_LIMITER, useValue: a.rateLimiter },
        { provide: USER_STORE, useValue: a.userStore },
        { provide: AUDIT_WRITER, useValue: a.auditWriter },
        { provide: DB, useValue: a.db },
        { provide: CLOCK, useValue: a.clock ?? systemClock },
        { provide: ROUTING, useValue: a.routing ?? new EstimateRouting() },
        { provide: PAYSTACK, useValue: a.paystack ?? new HttpPaystack() },
        { provide: PAYSTACK_TRANSFERS, useValue: a.transfers ?? new HttpPaystack() },
        { provide: MAILER, useValue: a.mailer ?? (env.SMTP_URL ? new SmtpMailer(env.SMTP_URL, env.EMAIL_FROM) : new MemoryMailer()) },
        AccountService,
        { provide: BREACHED_PASSWORDS, useValue: a.breachedPasswords ?? ((env.PASSWORD_BREACH_CHECK ?? (env.NODE_ENV === 'test' ? 'off' : 'hibp')) === 'hibp' ? new PwnedPasswords() : new NoBreachCheck()) },
        ...(a.readinessChecks ? [{ provide: READINESS_CHECKS, useValue: a.readinessChecks }] : []),
        { provide: PUSH_SENDER, useValue: a.push ?? (env.PUSH_PROVIDER === 'expo' ? new ExpoPushSender(env.EXPO_ACCESS_TOKEN) : new MemoryPushSender()) },
        NotificationsService, OutboxTimer,
        { provide: PLACES, useValue: a.places ?? placesFromEnv(env) },
        { provide: IDENTITY_CHECK, useValue: a.identityCheck ?? new SandboxIdentityCheck() },
        ...(a.providerFetch ? [{ provide: PROVIDER_FETCH, useValue: a.providerFetch }] : []),
        IntegrationsService,
        PricingService,
        CartService,
        TenantSecrets,
        LedgerService,
        EngagementService, CouriersService, DispatchService, DispatchTimer, PortalService, OpsService, FinanceService, PlatformService,
        PaymentsService,
        OrdersService,
        GeoService,
        MerchantService,
        CatalogService,
        TokenService,
        SessionService,
        OtpService,
        AuthService,
        { provide: APP_FILTER, useClass: ProblemFilter },
        { provide: APP_GUARD, useClass: AccessGuard },
        { provide: APP_INTERCEPTOR, useClass: ResponseCheckInterceptor },
        { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
        ...(a.extraProviders ?? []),
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(ContextMiddleware).forRoutes('{*path}');
  }
}
