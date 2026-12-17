import { Controller, Get, Inject, Query, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { fromNodeHeaders } from 'better-auth/node';
import type { Request, Response } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { auth } from './auth.config';

/** Social providers the relay can start. Mirrors auth.config's socialProviders. */
const SUPPORTED_PROVIDERS = new Set(['google', 'apple']);

/**
 * OAuth token relay.
 *
 * Social sign-in (Google / Apple) establishes a session as a cookie on THIS origin.
 * Mobile/SPA clients authenticate by bearer token, not cookies, and are often
 * cross-origin — so they can't read that cookie. Better Auth is told to use
 * `/oauth/relay?redirect=<appTarget>` as its post-callback `callbackURL`; this
 * endpoint (same origin as the cookie) reads the session token and hands it to
 * the app via the redirect URL. The token value is exactly what the bearer
 * plugin returns as `set-auth-token`, i.e. the session cookie value.
 */
const WEB_ORIGINS = new Set(
  [
    'http://localhost:3001',
    'http://localhost:3002',
    'http://localhost:3003',
    'http://localhost:3004',
    ...(process.env.CORS_ORIGINS ?? '').split(','),
    ...(process.env.TRUSTED_ORIGINS ?? '').split(','),
  ]
    .map((o) => o.trim())
    .filter(Boolean),
);

// Custom URL schemes for the native apps' deep links. One per app × flavor so
// dev/staging/prod builds can be installed side by side without the OAuth
// callback colliding (must match each app's OAUTH_SCHEME in config/<env>.json).
const MOBILE_SCHEMES = [
  // client
  'planovar://',
  'planovardev://',
  'planovarstaging://',
  // vendor
  'planovarvendor://',
  'planovarvendordev://',
  'planovarvendorstaging://',
];

/** Guards against open redirects — only known app targets are allowed. */
function isAllowedRedirect(redirect: string): boolean {
  if (!redirect) return false;
  if (MOBILE_SCHEMES.some((s) => redirect.startsWith(s))) return true;
  try {
    return WEB_ORIGINS.has(new URL(redirect).origin);
  } catch {
    return false;
  }
}

/** Reads the Better Auth session cookie value (raw, matching set-auth-token). */
function readSessionToken(req: Request): string | null {
  const cookie = req.headers.cookie;
  if (!cookie) return null;
  const names = [
    '__Secure-better-auth.session_token',
    'better-auth.session_token',
  ];
  const parts = cookie.split(';').map((c) => c.trim());
  for (const name of names) {
    const prefix = `${name}=`;
    const hit = parts.find((c) => c.startsWith(prefix));
    if (hit) return hit.slice(prefix.length);
  }
  return null;
}

/**
 * HTML hand-off page for native custom-scheme deep links.
 *
 * In-app browsers (SFSafariViewController and similar) silently ignore an HTTP
 * 302 to a custom scheme, so a bare redirect to `planovar://…` leaves the user
 * on a blank page. They do, however, honour a user tap and usually a scripted
 * navigation — so this page auto-triggers the deep link and also presents a
 * "Return to Planovar" button as a guaranteed fallback. The deep link is
 * already validated upstream (isAllowedRedirect); values are escaped for the
 * HTML attribute and the script string to avoid injection.
 */
function renderAppHandoff(deepLink: string): string {
  const htmlAttr = deepLink
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const jsString = JSON.stringify(deepLink);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>Signing you in…</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center;
    justify-content: center; padding: 24px; background: #0f172a; color: #e2e8f0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .card { text-align: center; max-width: 320px; }
  .spinner { width: 36px; height: 36px; margin: 0 auto 20px;
    border: 3px solid rgba(148,163,184,.3); border-top-color: #38bdf8;
    border-radius: 50%; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
  h1 { font-size: 17px; font-weight: 600; margin: 0 0 8px; }
  p { font-size: 14px; color: #94a3b8; margin: 0 0 24px; line-height: 1.5; }
  .btn { display: inline-block; padding: 12px 24px; border-radius: 12px;
    background: #38bdf8; color: #0f172a; font-size: 15px; font-weight: 600;
    text-decoration: none; }
</style>
</head>
<body>
  <div class="card">
    <div class="spinner"></div>
    <h1>Signing you in…</h1>
    <p>If Planovar doesn't open automatically, tap the button below.</p>
    <a class="btn" href="${htmlAttr}">Return to Planovar</a>
  </div>
  <script>
    (function () {
      try { window.location.replace(${jsString}); } catch (e) {}
    })();
  </script>
</body>
</html>`;
}

@ApiExcludeController()
@Controller('oauth')
export class OAuthRelayController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  /**
   * Top-level entry point for social sign-in. Initiating OAuth from a
   * cross-origin SPA via XHR fails with `state_mismatch` because the browser
   * won't store Better Auth's SameSite=Lax state cookie from the XHR response.
   * Navigating the browser here (first-party to the API) sets that cookie
   * correctly, then redirects to the provider. `provider` (google|apple,
   * default google) selects the identity provider; `intent` (client|vendor)
   * records which app the user signed up through, so the relay can type a
   * brand-new account.
   */
  @Get('start')
  async start(
    @Query('redirect') redirect: string,
    @Query('intent') intent: string,
    @Query('provider') provider: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (!isAllowedRedirect(redirect)) {
      res.status(400).send('Invalid or missing redirect target');
      return;
    }
    const chosen = SUPPORTED_PROVIDERS.has(provider) ? provider : 'google';
    const base = process.env.API_BASE_URL ?? 'http://localhost:3000';
    const intentParam =
      intent === 'vendor' || intent === 'client' ? `&intent=${intent}` : '';
    const callbackURL = `${base}/oauth/relay?redirect=${encodeURIComponent(redirect)}${intentParam}`;
    const response = await auth.api.signInSocial({
      body: { provider: chosen as 'google' | 'apple', callbackURL },
      headers: fromNodeHeaders(req.headers),
      asResponse: true,
    });
    // Forward Better Auth's OAuth state/PKCE cookie(s) to the browser.
    const cookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [response.headers.get('set-cookie')].filter(
            (c): c is string => !!c,
          );
    for (const c of cookies) res.append('Set-Cookie', c);
    const data = (await response.json().catch(() => null)) as {
      url?: string;
    } | null;
    if (!data?.url) {
      res.status(502).send(`Could not start ${chosen} sign-in`);
      return;
    }
    res.redirect(data.url);
  }

  @Get('relay')
  async relay(
    @Query('redirect') redirect: string,
    @Query('intent') intent: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (!isAllowedRedirect(redirect)) {
      res.status(400).send('Invalid or missing redirect target');
      return;
    }
    // Type a brand-new account by the app it signed up through. Only ever
    // promotes a just-created user to VENDOR — never re-types an existing
    // account, so an established client signing into the vendor app stays a
    // client (and is then blocked by the vendor app's gate).
    if (intent === 'vendor') {
      await this.typeNewVendor(req).catch(() => void 0);
    }
    const token = readSessionToken(req);
    const sep = redirect.includes('?') ? '&' : '?';
    const target = token
      ? `${redirect}${sep}planovar_token=${encodeURIComponent(token)}`
      : `${redirect}${sep}auth_error=nosession`;
    // Native targets are custom-scheme deep links that in-app browsers won't
    // reach via a 302 — hand off through an HTML page instead. Web origins keep
    // the plain redirect.
    if (MOBILE_SCHEMES.some((s) => redirect.startsWith(s))) {
      res.status(200).type('html').send(renderAppHandoff(target));
      return;
    }
    res.redirect(target);
  }

  /** Promote a freshly-created OAuth user to VENDOR (vendor-app sign-up). */
  private async typeNewVendor(req: Request): Promise<void> {
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });
    const user = session?.user as
      | { id: string; role?: string; createdAt?: string | Date }
      | undefined;
    if (!user || user.role === 'VENDOR') return;
    // Brand-new only: the callback created this user seconds ago.
    const createdMs = user.createdAt ? new Date(user.createdAt).getTime() : 0;
    if (Date.now() - createdMs > 60_000) return;
    await this.prisma.user.update({
      where: { id: user.id },
      data: { role: 'VENDOR' },
    });
  }
}
