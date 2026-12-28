import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';

/** The user's personal details, as returned by the host app. Shape is left open: every field is passed to the model. */
export type UserProfile = Record<string, unknown>;

/**
 * Where the signed-in user's personal details come from. The agent only calls
 * this when the model decides it needs the user's own profile (name, contact,
 * KYC, bank, nominee, etc.) to answer.
 *
 * `token` is the caller's own verified bearer token, forwarded to the host app's
 * read API so it returns *that* user's profile (never a shared/other user's).
 */
export interface ProfileProvider {
  readonly name: string;
  getProfile(userId: string, token?: string, signal?: AbortSignal): Promise<UserProfile | null>;
  close?(): Promise<void>;
}

const GUEST = /^guest:/;

/** Fixed sample profile for local development and demos. */
export class DemoProfileProvider implements ProfileProvider {
  readonly name = 'demo';

  async getProfile(userId: string): Promise<UserProfile | null> {
    if (GUEST.test(userId)) return null;
    return {
      name: 'Asha Verma',
      email: 'asha.verma@example.com',
      mobile: '+91 98••• ••210',
      pan: 'ABCDE1234F',
      date_of_birth: '1989-07-14',
      city: 'Pune',
      state: 'Maharashtra',
      risk_profile: 'Moderate',
      kyc_status: 'Verified',
      occupation: 'Salaried',
      annual_income: '₹10–25 lakh',
      investment_goal: 'Retirement',
      nationality: 'Indian',
      residential_status: 'Resident',
    };
  }
}

/**
 * Reads the signed-in user's personal details from the Robo Rupee admin API.
 * The API identifies the customer entirely from the bearer token, so each user's
 * own forwarded JWT is used — a shared token would return one customer's data to
 * everyone. The whole payload is passed to the model (the operator chose full
 * passthrough), so it can answer about the user's name, contact, KYC and so on.
 */
export class RoboRupeeProfileProvider implements ProfileProvider {
  readonly name = 'roborupee';

  constructor(
    private readonly cfg: Pick<AppConfig, 'ROBORUPEE_API_URL' | 'ROBORUPEE_PROFILE_PATH' | 'ROBORUPEE_API_TOKEN' | 'ROBORUPEE_TIMEOUT_MS'>,
    private readonly log: Logger,
  ) {}

  async getProfile(userId: string, token?: string, signal?: AbortSignal): Promise<UserProfile | null> {
    if (GUEST.test(userId)) return null;
    const bearer = token || this.cfg.ROBORUPEE_API_TOKEN;
    if (!bearer) {
      throw new Error('Cannot read your profile: no access token was provided for the profile service.');
    }

    const url = new URL(this.cfg.ROBORUPEE_PROFILE_PATH, this.cfg.ROBORUPEE_API_URL).toString();
    const timeout = AbortSignal.timeout(this.cfg.ROBORUPEE_TIMEOUT_MS);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: '{}',
        signal: abort,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      this.log.warn({ err: (err as Error).message, user: userId }, 'profile API request failed');
      throw new Error('Your profile is unavailable right now. Please try again in a moment.');
    }
    if (!res.ok) {
      this.log.warn({ status: res.status, user: userId }, 'profile API returned an error');
      throw new Error(
        res.status === 401 || res.status === 403
          ? 'Your session has expired. Please refresh the page and sign in again to see your details.'
          : 'Your profile is unavailable right now. Please try again in a moment.',
      );
    }

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || (body as { success?: boolean }).success === false) {
      throw new Error('Your profile is unavailable right now. Please try again in a moment.');
    }
    return redactProfile(unwrapProfile(body));
  }
}

/**
 * Pulls the profile object out of the response. The host app wraps its read APIs as
 * `{ success, data }` / `{ success, record }` (holdings uses `{ success, records }`), so prefer
 * `data`/`record`/`profile`/`user`; otherwise return the body itself with the `success` flag dropped.
 */
export function unwrapProfile(body: Record<string, unknown>): UserProfile {
  const inner = body.data ?? body.record ?? body.profile ?? body.user;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner as UserProfile;
  const { success: _success, ...rest } = body as { success?: unknown } & Record<string, unknown>;
  return rest;
}

/** Top-level keys that carry raw identity documents (e.g. the ~16 KB base64 Aadhaar XML, with a photo). */
const HEAVY_PROFILE_KEYS = new Set(['aadhar_data', 'aadhaar_data', 'aadhar_xml', 'aadhar_photo', 'pan_image', 'document']);

/**
 * Drops the heavy, sensitive raw blobs the profile API returns before the profile reaches the model:
 * the base64 Aadhaar document and anything similarly large. It is a token sink and must never be sent
 * to the model or stored — the masked identifiers (masked_pan, masked aadhar_no) that stay are enough
 * to answer "what's my PAN / Aadhaar on file". Everything else (name, contact, KYC flags, the nested
 * profile and the investor-profile answers) is passed through.
 */
export function redactProfile(profile: UserProfile): UserProfile {
  const out: UserProfile = {};
  for (const [key, value] of Object.entries(profile)) {
    if (HEAVY_PROFILE_KEYS.has(key)) continue;
    if (typeof value === 'string' && value.length > 4000) continue; // guards against future base64 blobs
    out[key] = value;
  }
  return out;
}

/** Profile shares PORTFOLIO_SOURCE: the signed-in user's holdings and profile come from the same backend. */
export async function createProfileProvider(cfg: AppConfig, log: Logger): Promise<ProfileProvider | null> {
  if (cfg.PORTFOLIO_SOURCE === 'demo') {
    log.info('Profile source: demo data');
    return new DemoProfileProvider();
  }
  if (cfg.PORTFOLIO_SOURCE === 'roborupee') {
    log.info({ url: cfg.ROBORUPEE_API_URL }, 'Profile source: Robo Rupee profile API');
    return new RoboRupeeProfileProvider(cfg, log);
  }
  return null;
}
