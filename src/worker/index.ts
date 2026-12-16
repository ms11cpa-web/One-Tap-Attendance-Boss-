import { handleApiRequest, getUserFromSession, REMEMBER_IDLE_MS, SHORT_SESSION_MS } from '../server/routes/api-handler.ts';
import { hashRecoveryCode } from '../server/auth/recovery.ts';
import type { D1DatabaseLike } from '../server/db/types.ts';
import { handleBootstrapRequest } from './bootstrap.ts';
import { handleAmbassadorRequest } from '../server/routes/ambassadors.ts';
import { notificationApi, scheduledNotificationJobs, deliverPendingPush, isNotificationPath, shouldFlushPush } from '../server/notifications/notification-core.ts';
import type { PushSecrets } from '../server/notifications/web-push.ts';
import { handleCrmRequest } from '../server/crm/router.ts';
import { closePreviousOpenShifts } from '../server/utils/attendance-rollover.ts';
import { getDhakaDateString } from '../server/utils/time.ts';
import { deactivateExpiredEmployees, initializeActiveEmployeeBalances } from '../server/utils/workforce.ts';

export interface Env extends PushSecrets {
  DB: D1DatabaseLike;
  BOSS_BOOTSTRAP_SECRET?: string;
  ASSETS?: {
    fetch: (request: Request) => Promise<Response>;
  };
}

export default {
  async fetch(request: Request, env: Env, context?: {waitUntil(promise: Promise<unknown>): void}): Promise<Response> {
    const url = new URL(request.url);

    // API Route routing
    if (url.pathname.startsWith('/api/')) {
      const cookieHeader = request.headers.get('Cookie') || '';
      const authHeader = request.headers.get('Authorization') || '';
      const tokenMatch = cookieHeader.match(/boss_session=([^;]+)/);
      const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
      const token = (bearerMatch ? bearerMatch[1] : undefined) || (tokenMatch ? tokenMatch[1] : undefined);
      const ambassadorToken = cookieHeader.match(/(?:^|;\s*)boss_ambassador_session=([^;]+)/)?.[1];
      const commissionToken = cookieHeader.match(/(?:^|;\s*)boss_commission_session=([^;]+)/)?.[1];

      const query: Record<string, string> = {};
      url.searchParams.forEach((val, key) => {
        query[key] = val;
      });

      let body: Record<string, unknown> = {};
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        try {
          body = await request.json();
        } catch {
          body = {};
        }
      }

      const clientIp =
        request.headers.get('cf-connecting-ip') ||
        request.headers.get('x-forwarded-for') ||
        '127.0.0.1';

      // Cookie auth is same-origin only for state-changing requests.
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())) {
        const origin = request.headers.get('Origin');
        if (origin && origin !== url.origin) {
          return Response.json({ error: 'Invalid request origin.' }, { status: 403 });
        }
      }

      let apiRes: { status: number; data?: unknown; headers?: Record<string, string>; binary?: Uint8Array };
      try {
        // Public, one-time bootstrap routes must run before the authenticated
        // router, which queries the sessions table.
        if (url.pathname.startsWith('/api/bootstrap/')) {
          apiRes = await handleBootstrapRequest(request.method, url.pathname, body, env);
        } else if (isNotificationPath(url.pathname)) {
          apiRes = await notificationApi(request.method,url.pathname,body,{token,ambassadorToken,commissionToken},env.DB,env);
        } else if (url.pathname.startsWith('/api/crm/') || url.pathname.startsWith('/api/ambassadors/crm/')) {
          apiRes = await handleCrmRequest(request.method,url.pathname.startsWith('/api/ambassadors/crm/') ? url.pathname.replace('/api/ambassadors/crm/','/api/crm/') : url.pathname,body,{officeToken:(url.pathname.startsWith('/api/ambassadors/crm/')||url.pathname.startsWith('/api/crm/agent/'))?undefined:token,ambassadorToken:url.pathname.startsWith('/api/ambassadors/crm/')?ambassadorToken:undefined,commissionToken,query},env.DB);

        } else if (url.pathname.startsWith('/api/ambassadors/')) {
          apiRes = await handleAmbassadorRequest(request.method, url.pathname, body, { token, ambassadorToken, ip: clientIp, query }, env.DB);
        } else {
          // When migrations have not been applied, explain the real problem
          // instead of returning an opaque 500 from the login handler.
          apiRes = await handleApiRequest(
            request.method,
            url.pathname,
            query,
            body,
            { token, ip: clientIp },
            env.DB
          );
        }
      } catch (error) {
        console.error('[Boss API] Unhandled request error', {
          path: url.pathname,
          error: error instanceof Error ? error.message : 'unknown',
        });
        const message = error instanceof Error ? error.message : '';
        apiRes = /no such table|has no column|database not initialized/i.test(message)
          ? { status: 503, data: { error: 'Database tables are not initialized. Apply D1 migrations to boss-production-db.' } }
          : { status: 500, data: { error: 'Server error. Contact the administrator; details are in Cloudflare Workers logs.' } };
      }

      // Refresh remembered-device expiration ONLY for genuine user activity.
      // Passive GET/refresh requests never extend the 20-day inactivity period.
      const activity = request.method.toUpperCase() === 'POST' || request.method.toUpperCase() === 'PUT' || request.method.toUpperCase() === 'DELETE';
      if (activity && token && !(isNotificationPath(url.pathname)&&url.pathname.endsWith('/device')) && !url.pathname.startsWith('/api/ambassadors/notifications/member/') && !url.pathname.startsWith('/api/crm/notifications/') && apiRes.status < 400 && !['/api/auth/login','/api/auth/logout','/api/auth/logout-all', '/api/auth/recovery/reset'].includes(url.pathname)) {
        const activeUser = await getUserFromSession(env.DB, token);
        if (activeUser) {
          const hash = await hashRecoveryCode(token);
          const session = await env.DB.prepare('SELECT remember_device FROM sessions WHERE id = ? OR id = ?').bind(hash, token).first<{remember_device:number}>();
          if (session) {
            const idleDuration = Number(session.remember_device) === 1 ? REMEMBER_IDLE_MS : SHORT_SESSION_MS;
            const now = Date.now();
            await env.DB.prepare('UPDATE sessions SET last_activity_at = ?, expires_at = ? WHERE id = ? OR id = ?')
              .bind(now, now + idleDuration, hash, token).run();
            apiRes.headers = { ...(apiRes.headers || {}), 'Set-Cookie': `boss_session=${token}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${Math.floor(idleDuration / 1000)}` };
          }
        }
      }

      if (apiRes.status < 400 && shouldFlushPush(request.method,url.pathname) && context) {
        context.waitUntil(deliverPendingPush(env.DB,env,60).catch(err=>console.warn('[Boss push]',err instanceof Error?err.message:'unknown')));
      }
      const headers = new Headers(apiRes.headers || {});
      headers.set('Cache-Control', 'no-store');
      if (!headers.has('Content-Type') && !apiRes.binary) {
        headers.set('Content-Type', 'application/json');
      }

      if (apiRes.binary) {
        return new Response(apiRes.binary as unknown as BodyInit, {
          status: apiRes.status,
          headers,
        });
      }

      return new Response(JSON.stringify(apiRes.data), {
        status: apiRes.status,
        headers,
      });
    }

    // Static Assets serving (Cloudflare Workers Assets or Pages)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  },
  async scheduled(_event: unknown, env: Env, context: {waitUntil(promise:Promise<unknown>):void}):Promise<void> {
    context.waitUntil((async()=>{
      // These operations are idempotent and run on every hourly tick. This
      // avoids missing the annual rollover if a midnight cron is delayed and
      // revokes expired employee access promptly rather than waiting a day.
      const today=getDhakaDateString();
      await closePreviousOpenShifts(env.DB,today);
      await deactivateExpiredEmployees(env.DB,today);
      await initializeActiveEmployeeBalances(env.DB,today);
      await scheduledNotificationJobs(env.DB,Date.now()).catch(error=>console.warn("[Boss reminders]",error instanceof Error?error.message:"unknown"));
      await deliverPendingPush(env.DB,env,80);
    })());
  },
};
