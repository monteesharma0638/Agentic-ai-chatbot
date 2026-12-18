import { timingSafeEqual } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { MfAgent } from '../agent/agent.js';
import { ChatBodySchema, type AgentEvent, type ChatUser } from '../agent/types.js';
import { decodeUserToken, signUserToken, verifyUserToken } from '../auth/userToken.js';
import { isProduction, type AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import type { McpHub } from '../mcp/hub.js';
import type { ProfileProvider, UserProfile } from '../profile/providers.js';
import { conversationKey, type ConversationStore } from '../store/conversations.js';
import type { UsageService } from '../usage/usage.js';
import { createInternalRouter } from './internal.js';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(here, '../../public');
// Literal `new URL(..., import.meta.url)` so Vercel's bundler includes the file in the function.
const PLAYGROUND_FILE = fileURLToPath(new URL('../../playground/playground.html', import.meta.url));
const VISITOR_ID = /^[A-Za-z0-9_-]{16,64}$/;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Fixed-window counter keyed by user id or IP. */
function createRateLimiter(perMinute: number) {
  const windows = new Map<string, { start: number; count: number }>();
  return (key: string): boolean => {
    const now = Date.now();
    const w = windows.get(key);
    if (!w || now - w.start >= 60_000) {
      windows.set(key, { start: now, count: 1 });
      if (windows.size > 20_000) {
        for (const [k, v] of windows) if (now - v.start >= 60_000) windows.delete(k);
      }
      return true;
    }
    return ++w.count <= perMinute;
  };
}

function parseTrustProxy(value: string): string | number | boolean {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return /^\d+$/.test(value) ? Number(value) : value;
}

/** Constant-time string comparison (avoids leaking the configured token via timing). */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Reads a display name from a profile payload: a common name field, at the top level or one object deep. */
function pickProfileName(profile: UserProfile | null): string | undefined {
  const KEYS = [
    'name', 'full_name', 'fullname', 'fullName', 'first_name', 'firstname', 'firstName',
    'fname', 'customer_name', 'cust_name', 'display_name', 'user_name', 'username',
  ];
  const pick = (o: unknown): string | undefined => {
    if (!o || typeof o !== 'object') return undefined;
    const r = o as Record<string, unknown>;
    for (const k of KEYS) {
      const v = r[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return undefined;
  };
  if (!profile) return undefined;
  const r = profile as Record<string, unknown>;
  // Robo Rupee's profile API nests the user under `record` (name at record.first_name); others use data/user/etc.
  return (
    pick(r) ?? pick(r.record) ?? pick(r.user) ?? pick(r.user_id) ?? pick(r.customer) ?? pick(r.profile) ?? pick(r.data) ?? pick(r.details)
  );
}

/** The greeting uses the first word, capitalised — the same shape the widget derives from a JWT name. */
function firstName(name: string): string {
  const first = name.trim().split(/\s+/)[0] ?? '';
  return first ? first[0].toUpperCase() + first.slice(1) : '';
}

declare module 'express-serve-static-core' {
  interface Request {
    chatUser?: ChatUser;
  }
}

export function createApp(deps: {
  agent: MfAgent;
  hub: McpHub;
  store: ConversationStore;
  usage: UsageService;
  config: AppConfig;
  log: Logger;
  profile?: ProfileProvider | null;
}) {
  const { agent, hub, store, usage, config, log } = deps;
  const profile = deps.profile ?? null;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', parseTrustProxy(config.TRUST_PROXY));

  // ---------- CORS (browser → this service directly) ----------
  const allowedOrigins = new Set(config.ALLOWED_ORIGINS);
  if (allowedOrigins.size === 0) log.warn('ALLOWED_ORIGINS is empty — only same-origin pages (e.g. the playground) can use the API');
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Visitor-Id');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
    } else if (origin && origin !== `${req.protocol}://${req.get('host')}`) {
      return void res.status(403).json({ error: 'origin_not_allowed' });
    }
    if (req.method === 'OPTIONS') return void res.status(204).end();
    next();
  });
  // A chat message may carry an attached image or PDF, so the two chat routes get a larger body limit;
  // every other endpoint takes no body. (Mounted per route below rather than blanket over /api.)
  const chatJson = express.json({ limit: `${config.MAX_UPLOAD_MB}mb` });

  // ---------- identity ----------
  /**
   * Verifies a browser-supplied bearer token the same way for every route, and returns null when tokens
   * aren't enabled at all (no playground token match and no signing secret). Playground only: a token the
   * operator pre-loaded in PLAYGROUND_USER_TOKEN is trusted as-is (decoded, not signature-verified), so a
   * real host-app JWT can be used in the playground without putting the host's signing secret in this env.
   * Tied to the playground kill-switch: it stops working the moment ENABLE_PLAYGROUND is false.
   */
  const verifyBearerToken = (token: string): ReturnType<typeof verifyUserToken> | null => {
    if (config.PLAYGROUND_USER_TOKEN && config.ENABLE_PLAYGROUND && safeEqual(token, config.PLAYGROUND_USER_TOKEN)) {
      return decodeUserToken(token);
    }
    if (!config.WIDGET_TOKEN_SECRET) return null;
    return verifyUserToken(token, config.WIDGET_TOKEN_SECRET);
  };

  const identify = (req: Request, res: Response, next: NextFunction) => {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      const token = auth.slice(7).trim();
      const result = verifyBearerToken(token);
      if (result === null) return void res.status(401).json({ error: 'tokens_not_enabled' });
      if (!result.ok) {
        return void res.status(401).json({
          error: result.reason === 'expired' ? 'token_expired' : 'invalid_token',
          message: 'Your session has timed out. Refresh the page to keep chatting.',
        });
      }
      const { uid, name, risk, userType } = result.claims;
      // Keep the verified token so the portfolio/profile providers can read this user's own data from the host app.
      req.chatUser = { id: uid, name, risk_profile: risk, guest: false, user_type: userType, token };
      return next();
    }
    const visitor = req.header('x-visitor-id');
    if (config.ALLOW_ANONYMOUS && visitor && VISITOR_ID.test(visitor)) {
      req.chatUser = { id: `guest:${visitor}`, guest: true };
      return next();
    }
    res.status(401).json({ error: 'auth_required', message: 'Please log in to chat with the assistant.' });
  };

  const allowUser = createRateLimiter(config.RATE_LIMIT_PER_MINUTE);
  const allowIp = createRateLimiter(config.RATE_LIMIT_PER_IP_PER_MINUTE);

  const parseChat = (req: Request, res: Response) => {
    const parsed = ChatBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: 'invalid_request',
        message: 'Invalid request.',
        issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
      return null;
    }
    if (parsed.data.message.length > config.MAX_MESSAGE_CHARS) {
      res.status(422).json({ error: 'message_too_long', message: `That message is a bit long. Please keep it under ${config.MAX_MESSAGE_CHARS} characters.` });
      return null;
    }
    if (!allowUser(req.chatUser!.id) || !allowIp(`ip:${req.ip}`)) {
      res.status(429).json({ error: 'rate_limited', message: "You're asking questions a little too fast. Wait a few seconds, then try again." });
      return null;
    }
    return {
      message: parsed.data.message,
      conversationId: parsed.data.conversation_id,
      context: parsed.data.context,
      profile: parsed.data.profile,
      attachments: parsed.data.attachments,
      user: req.chatUser!,
    };
  };

  /** Aborts the agent (and pending Gemini/MCP calls) if the browser goes away. */
  const abortOnClose = (res: Response) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    return controller.signal;
  };

  // ---------- routes ----------
  app.get('/health', async (_req, res) => {
    // Reconnects to any MCP server that was down (e.g. started after the agent).
    await hub.listTools().catch(() => undefined);
    const servers = hub.status();
    const ok = servers.every((s) => s.connected);
    res
      .status(ok ? 200 : 503)
      .json({ status: ok ? 'ok' : 'degraded', model: config.GEMINI_MODEL, store: store.kind, mcp: servers });
  });

  app.post('/api/chat/stream', identify, chatJson, async (req, res) => {
    const input = parseChat(req, res);
    if (!input) return;
    const signal = abortOnClose(res);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const send = (event: AgentEvent) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    try {
      for await (const event of agent.chat(input, signal)) {
        if (signal.aborted) break;
        send(event);
      }
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  });

  /** Non-streaming variant (mobile apps, server-side callers, testing). */
  app.post('/api/chat', identify, chatJson, async (req, res) => {
    const input = parseChat(req, res);
    if (!input) return;
    const signal = abortOnClose(res);
    const tools: { name: string; ok: boolean; ms: number }[] = [];
    const charts: unknown[] = [];
    for await (const event of agent.chat(input, signal)) {
      if (event.type === 'tool_end') tools.push({ name: event.name, ok: event.ok, ms: event.ms });
      else if (event.type === 'chart') charts.push(event.chart);
      else if (event.type === 'error') {
        const status = { busy: 409, rate_limited: 429, blocked: 200 }[event.code] ?? 502;
        return void res.status(status).json({ error: event.code, message: event.message });
      } else if (event.type === 'done') {
        return void res.json({
          conversation_id: event.conversation_id,
          reply: event.reply,
          charts,
          tools,
          model: event.model,
          usage: event.usage,
        });
      }
    }
    if (!res.headersSent) res.status(499).end();
  });

  const conversationKeyFor = (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!CONVERSATION_ID.test(id)) {
      res.status(422).json({ error: 'invalid_conversation_id' });
      return null;
    }
    return conversationKey(req.chatUser!.id, id);
  };

  app.get('/api/conversations/:id', identify, async (req, res) => {
    const key = conversationKeyFor(req, res);
    if (!key) return;
    const record = await store.get(key);
    if (!record) return void res.status(404).json({ error: 'not_found' });
    res.json({ conversation_id: record.id, messages: record.transcript, updated_at: record.updatedAt });
  });

  app.delete('/api/conversations/:id', identify, async (req, res) => {
    const key = conversationKeyFor(req, res);
    if (!key) return;
    await store.delete(key);
    res.status(204).end();
  });

  // ---------- widget script ----------
  // The signed-in user's first name, so the widget can always greet by name even when the host's JWT carries
  // no name claim: taken from the token when it has one, otherwise read from the profile API (briefly cached
  // per user so a page reload doesn't re-hit the host app).
  const nameCache = new Map<string, { name: string; at: number }>();
  const NAME_TTL_MS = 5 * 60_000;
  const resolveUserName = async (uid: string, jwtName: string | undefined, token: string): Promise<string> => {
    if (jwtName) return firstName(jwtName);
    if (!profile) return '';
    const hit = nameCache.get(uid);
    if (hit && Date.now() - hit.at < NAME_TTL_MS) return hit.name;
    try {
      const fetched = await profile.getProfile(uid, token);
      const picked = pickProfileName(fetched);
      // If a profile came back but no field looked like a name, log its key names (never values) so the real
      // field can be added to pickProfileName.
      if (!picked && fetched && Object.keys(fetched).length) {
        log.warn({ user: uid, keys: Object.keys(fetched) }, 'widget config: profile had no recognised name field');
      }
      const name = picked ? firstName(picked) : '';
      nameCache.set(uid, { name, at: Date.now() });
      if (nameCache.size > 10_000) for (const [k, v] of nameCache) if (Date.now() - v.at >= NAME_TTL_MS) nameCache.delete(k);
      return name;
    } catch (err) {
      // The greeting is best-effort: a profile-API hiccup must never break config loading.
      log.warn({ err: (err as Error).message, user: uid }, 'widget config: profile name lookup failed');
      return '';
    }
  };

  /** Settings the widget needs before the first message (greeting, suggested questions); adds the user's name when signed in. */
  app.get('/api/widget/config', async (req, res) => {
    const body: Record<string, unknown> = {
      assistant_name: config.ASSISTANT_NAME,
      app_name: config.APP_NAME,
      portfolio: config.PORTFOLIO_SOURCE !== 'none',
    };
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      // Per-user from here on: never let a shared cache serve one user's name to another.
      res.setHeader('Cache-Control', 'private, no-store');
      res.vary('Authorization');
      const token = auth.slice(7).trim();
      const result = verifyBearerToken(token);
      if (result?.ok) {
        const name = await resolveUserName(result.claims.uid, result.claims.name, token);
        if (name) body.user_name = name;
      }
    } else {
      res.setHeader('Cache-Control', 'public, max-age=300');
    }
    res.json(body);
  });

  const embedPath = resolve(PUBLIC_DIR, 'embed.js');
  app.get('/embed.js', (req, res) => {
    if (!existsSync(embedPath)) {
      return void res.status(503).type('text/plain').send('// embed.js not built yet: run `npm run build -w widget`');
    }
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    // Revalidate every load (cheap 304 when unchanged) so a redeploy's new widget shows up immediately
    // instead of being masked by a stale cached copy for up to the max-age.
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Vary', 'Accept-Encoding');
    const gzPath = `${embedPath}.gz`;
    // Only serve the pre-compressed copy if it's at least as new as embed.js (never a stale bundle).
    const gzFresh = existsSync(gzPath) && statSync(gzPath).mtimeMs >= statSync(embedPath).mtimeMs;
    if (/\bgzip\b/.test(req.headers['accept-encoding'] ?? '') && gzFresh) {
      res.setHeader('Content-Encoding', 'gzip');
      return void res.sendFile(gzPath, { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
    }
    res.sendFile(embedPath);
  });

  // ---------- server-to-server API (another backend reads chats / usage) ----------
  app.use('/internal', createInternalRouter({ store, usage, config, log }));

  // ---------- development playground ----------
  if (config.ENABLE_PLAYGROUND) {
    const password = config.PLAYGROUND_PASSWORD ? Buffer.from(config.PLAYGROUND_PASSWORD) : null;
    /** Browser login (HTTP Basic, any username) when PLAYGROUND_PASSWORD is set. */
    const playgroundAuth = (req: Request, res: Response, next: NextFunction) => {
      if (!password) return next();
      const [scheme, encoded] = (req.headers.authorization ?? '').split(' ');
      const given = scheme === 'Basic' && encoded ? Buffer.from(encoded, 'base64').toString().split(':').slice(1).join(':') : '';
      const actual = Buffer.from(given);
      if (actual.length === password.length && timingSafeEqual(actual, password)) return next();
      res.setHeader('WWW-Authenticate', 'Basic realm="MF Chat Playground", charset="UTF-8"');
      res.status(401).send('Playground password required.');
    };

    app.get('/', (_req, res) => res.redirect('/playground'));
    app.get('/playground', playgroundAuth, (_req, res) => res.sendFile(PLAYGROUND_FILE));
    /** Mints a signed user token exactly like the Blade snippet does, for testing. */
    app.get('/dev/token', playgroundAuth, (req, res) => {
      // A pre-loaded real host-app token wins, so the playground signs in as that exact user.
      if (config.PLAYGROUND_USER_TOKEN) {
        return void res.json({ token: config.PLAYGROUND_USER_TOKEN, note: 'using PLAYGROUND_USER_TOKEN (host-app JWT)' });
      }
      if (!config.WIDGET_TOKEN_SECRET) return void res.json({ token: null, note: 'WIDGET_TOKEN_SECRET not set; guest mode only' });
      const uid = String(req.query.uid ?? 'demo-user').slice(0, 64);
      const name = req.query.name ? String(req.query.name).slice(0, 60) : undefined;
      res.json({ token: signUserToken({ uid, name, exp: Math.floor(Date.now() / 1000) + 12 * 3600 }, config.WIDGET_TOKEN_SECRET) });
    });
    log.info(`Playground enabled at /playground${password ? ' (password protected)' : ''}`);
    if (!password && isProduction(config)) {
      log.warn(
        'The playground is public on this production deployment: anyone with the URL can chat and create test ' +
          'logins. Set ENABLE_PLAYGROUND=false (or PLAYGROUND_PASSWORD) before launch.',
      );
    }
  }

  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err.type === 'entity.parse.failed') return void res.status(400).json({ error: 'invalid_json' });
    if (err.type === 'entity.too.large') return void res.status(413).json({ error: 'payload_too_large' });
    log.error({ err: err.message }, 'unhandled error');
    if (!res.headersSent) res.status(err.status ?? 500).json({ error: 'internal_error' });
  });

  return app;
}
