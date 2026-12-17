import 'dotenv/config'; // must load before anything reads process.env
import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { bearer, emailOTP, twoFactor } from 'better-auth/plugins';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Resend } from 'resend';
import { emailTemplates } from '../common/email/templates';
import { resolveAppleClientSecret } from './apple-client-secret';

// Prisma 7 uses a driver adapter instead of embedding the URL in the schema.
const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
const prisma = new PrismaClient({ adapter });

/**
 * Normalize a phone number to canonical E.164 for the global platform.
 * Planovar is worldwide, so a number is NOT assumed to be Nigerian: any number
 * that includes a country code (leading `+`) is preserved as `+<digits>`, and a
 * bare number with no dial code is only minimally normalized to its digits —
 * we do NOT inject a `+234` (or any) country code. The apps always prepend the
 * selected country's dial code, so submitted numbers should already carry `+`.
 * Preserving one canonical form still keeps the `phone @unique` anti-dup
 * constraint from being sidestepped by formatting. Empty → null.
 */
export function normalizePhone(raw?: string | null): string | null {
  if (!raw) return null;
  const hasPlus = raw.trim().startsWith('+');
  const digits = raw.replace(/\D/g, ''); // keep digits only
  if (digits.length === 0) return null;
  // International number as entered (dial code included, e.g. +1, +44, +234):
  // preserve it in canonical E.164 form.
  if (hasPlus) return `+${digits}`;
  // Bare number with no country code → cannot assume a region on a global
  // platform. Return the digits as entered (minimal normalization); do not
  // prefix any dial code.
  return digits;
}

// ── Email OTP delivery (Resend, branded templates) ─────────────────────────
// auth.config runs outside Nest DI, so we use Resend directly here. Falls back
// to console logging in dev when RESEND_API_KEY is unset.
const resend = process.env.RESEND_API_KEY
  ? new Resend(process.env.RESEND_API_KEY)
  : null;
const EMAIL_FROM = process.env.EMAIL_FROM ?? 'noreply@planovar.ng';

async function deliverOtp(email: string, otp: string, type: string) {
  // Always log in dev so the flow is testable without checking an inbox.
  if (process.env.NODE_ENV !== 'production') {
    console.log(`[OTP] ${type} → ${email}: ${otp}`);
  }
  if (!resend) return;
  const purpose =
    type === 'sign-in' ? 'login' : type === 'forget-password' ? 'reset' : 'verify';
  const { subject, html } = emailTemplates.otp(otp, purpose);
  const { error } = await resend.emails.send({ from: EMAIL_FROM, to: email, subject, html });
  if (error) console.error(`[OTP] Resend rejected ${type} → ${email}:`, error);
}

// ── Social providers — only enabled when their credentials are configured ──
const socialProviders: Record<string, unknown> = {};
if (process.env.GOOGLE_CLIENT_ID) {
  socialProviders.google = {
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? '',
  };
}
// Apple's client secret is a signed, expiring JWT — supplied directly or minted
// at boot from the signing key (see resolveAppleClientSecret). The web-relay
// flow (OAuthRelayController) validates against the Service ID, so no app bundle
// id is required; `appBundleIdentifier` is only needed for NATIVE iOS token
// validation, which this platform does not use.
const appleClientSecret = resolveAppleClientSecret();
if (process.env.APPLE_SERVICE_ID && appleClientSecret) {
  socialProviders.apple = {
    clientId: process.env.APPLE_SERVICE_ID,
    clientSecret: appleClientSecret,
    ...(process.env.APPLE_APP_BUNDLE_ID && {
      appBundleIdentifier: process.env.APPLE_APP_BUNDLE_ID,
    }),
  };
}

// ── Sign in with Apple cross-site callback handling ────────────────────────
// Apple uses `response_mode=form_post`, so it delivers the OAuth callback as a
// CROSS-SITE POST to /api/auth/callback/apple. Two consequences we handle:
//
//  1. State storage. With the default "database" strategy Better Auth persists
//     the OAuth state in a `verification` row at /oauth/start and looks it up at
//     the callback. Our relay starts the flow with a SERVER-SIDE
//     `auth.api.signInSocial()` call, and that row was not being found at the
//     cross-site callback (`State mismatch: verification not found`). The
//     "cookie" strategy instead carries the whole state in a single encrypted,
//     httpOnly `oauth_state` cookie — self-contained, no DB round-trip, and the
//     documented choice for stateless/relayed OAuth. (Set via `account` below.)
//
//  2. Cookie delivery. A `SameSite=Lax` cookie is not sent on a cross-site
//     POST, so the `oauth_state` cookie must be `SameSite=None` to survive
//     Apple's callback. Browsers only accept SameSite=None together with
//     `Secure`, so this is gated to HTTPS; local http dev keeps the Lax default
//     (Apple is not exercised there). Scoped to the short-lived OAuth-dance
//     cookies only — the session cookie stays SameSite=Lax, so the platform's
//     CSRF posture is unchanged.
const isHttps = (process.env.API_BASE_URL ?? '').startsWith('https://');

export const auth = betterAuth({
  database: prismaAdapter(prisma, { provider: 'postgresql' }),

  // ── Base URL ────────────────────────────────────────────────────────────
  baseURL: process.env.API_BASE_URL ?? 'http://localhost:3000',

  // ── Trusted origins — Better Auth validates the Origin header independently
  // of NestJS CORS. All client surfaces must be listed here.
  trustedOrigins: [
    'http://localhost:3000', // Swagger UI / API itself
    'http://localhost:3001', // Flutter client web
    'http://localhost:3002', // Flutter vendor web
    'http://localhost:3003', // Admin console (default Next port)
    'http://localhost:3004', // Admin console (documented port)
    // Sign in with Apple posts its OAuth callback (response_mode=form_post)
    // from Apple's domain, so the request arrives with Origin
    // `https://appleid.apple.com`. Better Auth validates Origin against this
    // list, so Apple's origin must be trusted or the callback is rejected with
    // INVALID_ORIGIN (the sign-in then shows an "Invalid origin" error page).
    'https://appleid.apple.com',
    ...(process.env.TRUSTED_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  ],

  // ── Secret (used to sign sessions) ─────────────────────────────────────
  // SECURITY: never fall back to a hardcoded secret in production — a public
  // signing secret lets anyone forge session tokens for any user (incl. ADMIN).
  // Fail fast at boot if it isn't set; a fixed dev-only value keeps local dev
  // frictionless.
  secret: (() => {
    const s = process.env.BETTER_AUTH_SECRET?.trim();
    if (s) return s;
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'BETTER_AUTH_SECRET is required in production (used to sign sessions). Set it and restart.',
      );
    }
    return 'dev-only-insecure-secret-do-not-use-in-prod';
  })(),

  // ── Rate limiting (brute-force protection for auth/OTP) ─────────────────
  // Better Auth's built-in, per-path limiter. Without this the 6-digit email
  // OTP (10-min TTL) is brute-forceable. Values are per-IP; kept generous
  // enough to tolerate carrier NAT while still bounding automated abuse.
  // NOTE: per-account limiting is a stronger follow-up.
  rateLimit: {
    enabled: true,
    window: 60,
    max: 120,
    customRules: {
      '/sign-in/email': { window: 60, max: 20 },
      '/sign-up/email': { window: 60, max: 10 },
      '/email-otp/send-verification-otp': { window: 60, max: 5 },
      '/email-otp/verify-email': { window: 60, max: 15 },
      '/forget-password': { window: 60, max: 10 },
      '/reset-password': { window: 60, max: 10 },
    },
  },

  // ── ID generation — always UUID so our FK columns stay @db.Uuid ────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // Store OAuth state in an encrypted cookie instead of a DB verification row
  // (see the cross-site notes above): removes the "verification not found"
  // failure for the server-side relay flow.
  account: {
    storeStateStrategy: 'cookie',
  },

  advanced: {
    generateId: () => crypto.randomUUID(),
    // Widen the OAuth-dance cookies so they survive Apple's cross-site
    // form_post callback. `oauth_state` is the cookie carrying state under the
    // cookie strategy; `state` is kept too for safety. Session cookie untouched.
    ...(isHttps && {
      cookies: {
        oauth_state: { attributes: { sameSite: 'none', secure: true } },
        state: { attributes: { sameSite: 'none', secure: true } },
      },
    }),
  } as any,

  // ── Email + password ────────────────────────────────────────────────────
  emailAndPassword: {
    enabled: true,
    // Env-driven: enable verification in staging/prod once email is configured.
    requireEmailVerification:
      process.env.REQUIRE_EMAIL_VERIFICATION === 'true',
    minPasswordLength: 8,
  },

  // ── Social OAuth (Google + Apple) — see top of file; only configured providers ──
  socialProviders,

  // ── Plugins ─────────────────────────────────────────────────────────────
  plugins: [
    // Lets the mobile/web apps authenticate with `Authorization: Bearer <token>`
    // (token stored in flutter_secure_storage) instead of cookies. The token is
    // returned in the `set-auth-token` response header on sign-in/sign-up.
    bearer(),
    // TOTP-based two-factor auth (authenticator apps). Requires the TwoFactor
    // table (see prisma/schema.prisma) + user.twoFactorEnabled. When a user with
    // 2FA enabled signs in, Better Auth returns { twoFactorRedirect: true } and
    // the client must complete /two-factor/verify-totp.
    twoFactor({ issuer: 'Planovar' }),
    emailOTP({
      otpLength: 6,
      expiresIn: 600, // 10 minutes
      async sendVerificationOTP({ email, otp, type }) {
        await deliverOtp(email, otp, type);
      },
    }),
  ],

  // ── Domain-specific fields on the user table ────────────────────────────
  user: {
    additionalFields: {
      role: {
        type: 'string',
        defaultValue: 'CLIENT',
        // SECURITY: never client-settable — otherwise anyone could self-register
        // as ADMIN/VENDOR. New users are CLIENT; the role is elevated server-side
        // (e.g. VendorsService.onboard sets VENDOR; admins are provisioned manually).
        input: false,
      },
      phone: {
        type: 'string',
        required: false,
        input: true,
      },
      // Prisma maps firstName→first_name and lastName→last_name at the ORM
      // level via @map(). Better Auth must use the Prisma field names (camelCase),
      // not the DB column names — so no fieldName override here.
      firstName: {
        type: 'string',
        required: false,
        input: true,
      },
      lastName: {
        type: 'string',
        required: false,
        input: true,
      },
      // ISO date string (YYYY-MM-DD), supplied at vendor signup.
      dateOfBirth: {
        type: 'string',
        required: false,
        input: true,
      },
      isActive: {
        type: 'boolean',
        defaultValue: true,
        input: false, // only set server-side
      },
    },
  },

  // ── Database hooks ─────────────────────────────────────────────────────────
  // Normalize the phone to E.164 and reject duplicates with a friendly message
  // (otherwise the `phone @unique` violation surfaces as an opaque 500/422).
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          const phone = normalizePhone(
            (user as { phone?: string | null }).phone,
          );
          if (phone) {
            const existing = await prisma.user.findUnique({
              where: { phone },
              select: { id: true },
            });
            if (existing) {
              throw new APIError('UNPROCESSABLE_ENTITY', {
                message:
                  'This phone number is already registered. Please sign in or use a different number.',
              });
            }
          }
          return { data: { ...user, phone } };
        },
      },
    },
  },

  // ── Session config ───────────────────────────────────────────────────────
  session: {
    expiresIn: 60 * 60 * 24 * 30,        // 30 days
    updateAge: 60 * 60 * 24,             // refresh if used within 1 day of expiry
    cookieCache: {
      enabled: true,
      maxAge: 60 * 5,                    // 5-minute client-side cache
    },
  },
});

export type Auth = typeof auth;
export type Session = typeof auth.$Infer.Session;
export type AuthUser = typeof auth.$Infer.Session.user;
