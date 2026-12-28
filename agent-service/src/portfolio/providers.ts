import type { Holding } from '../agent/types.js';
import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';

/**
 * Where the signed-in user's holdings come from. The agent only calls this
 * when the model decides it needs the user's portfolio.
 *
 * `token` is the caller's own verified bearer token, forwarded to the host app's
 * read API so it returns *that* user's holdings (never a shared/other user's).
 */
/**
 * The signed-in user's net worth as the Robo Rupee app tracks it: a summary (total assets,
 * liabilities, amount invested, gain), a per-asset-type breakdown and the individual items, plus
 * the mutual-fund consolidated figures. Shape is left open — the whole (trimmed) object is handed
 * to the model so it can answer about any asset the user tracks, not only mutual funds.
 */
export type Networth = Record<string, unknown>;

export interface PortfolioProvider {
  readonly name: string;
  getHoldings(userId: string, token?: string, signal?: AbortSignal): Promise<Holding[]>;
  /** The user's whole net worth across every asset type they track; absent providers don't support it. */
  getNetworth?(userId: string, token?: string, signal?: AbortSignal): Promise<Networth | null>;
  close?(): Promise<void>;
}

const GUEST = /^guest:/;

/** Fixed sample portfolio for local development and demos. */
export class DemoPortfolioProvider implements PortfolioProvider {
  readonly name = 'demo';

  async getHoldings(userId: string): Promise<Holding[]> {
    if (GUEST.test(userId)) return [];
    const monthly = (year: number, month: number, count: number, amount: number) =>
      Array.from({ length: count }, (_, i) => ({
        date: new Date(Date.UTC(year, month - 1 + i, 5)).toISOString().slice(0, 10),
        amount,
      }));
    return [
      { scheme_code: 122639, units: 1450.2, transactions: monthly(2022, 1, 36, 3000) }, // Parag Parikh Flexi Cap
      { scheme_code: 120716, units: 520.75, transactions: monthly(2023, 4, 24, 2500) }, // UTI Nifty 50 Index
      { scheme_code: 119091, units: 4.1, invested_amount: 20000 }, // HDFC Liquid
    ];
  }

  async getNetworth(userId: string): Promise<Networth | null> {
    if (GUEST.test(userId)) return null;
    return {
      summary: { assets: 925000, liabilities: 150000, networth: 775000, invested: 760000, gain: 165000, gain_pct: 21.7, emi: 12000 },
      categories: [
        { key: 'mutual_funds', label: 'Mutual Funds', current: 410000, invested: 350000, gain: 60000, gain_pct: 17.1, count: 3 },
        { key: 'stocks', label: 'Stocks', current: 210000, invested: 180000, gain: 30000, gain_pct: 16.7, count: 4 },
        { key: 'fixed_deposits', label: 'Fixed Deposits', current: 155000, invested: 150000, gain: 5000, gain_pct: 3.3, count: 1 },
        { key: 'gold', label: 'Gold', current: 90000, invested: 50000, gain: 40000, gain_pct: 80, count: 1 },
        { key: 'epf_ppf', label: 'EPF / PPF', current: 60000, invested: 30000, gain: 30000, gain_pct: 100, count: 1 },
      ],
      as_of: new Date().toISOString().slice(0, 10),
    };
  }
}

/**
 * One row of the Robo Rupee holdings API (`GET /api/holdings/get`). Strings are decimal values.
 * The source carries extra administrative fields (amc, folio, plan, option_type, gain, broker, rta,
 * is_demat, has_nominee, last_txn_date); they are typed here for reference but not all are used —
 * `analyze_portfolio` re-values each holding at the live AMFI NAV and derives gain and AMC itself.
 */
interface RoboRupeeRecord {
  scheme?: string;
  amc?: string | null;
  folio?: string | null;
  isin?: string | null;
  plan?: string | null;
  option_type?: string | null;
  asset_class?: string | null;
  asset_type?: string | null;
  units?: string | number | null;
  nav?: string | number | null;
  nav_date?: string | null;
  cost_value?: string | number | null;
  current_value?: string | number | null;
  gain?: string | number | null;
  gain_pct?: string | number | null;
  broker?: string | null;
  rta?: string | null;
  is_demat?: number | null;
  has_nominee?: number | null;
  last_txn_date?: string | null;
}

const toNum = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number.parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
};

const ISIN = /^INF[A-Z0-9]{9}$/;
/** Normalises an ISIN, or returns undefined for a missing/malformed one (so it falls back to name matching). */
const cleanIsin = (v: unknown): string | undefined => {
  const s = String(v ?? '').trim().toUpperCase();
  return ISIN.test(s) ? s : undefined;
};

/**
 * Reads the signed-in user's mutual fund holdings from the Robo Rupee admin API.
 * The API identifies the customer entirely from the bearer token, so each user's
 * own forwarded JWT is used — a shared token would return one customer's data to
 * everyone. Rows are aggregated per scheme (one row per folio in the source) and
 * handed to `analyze_portfolio`, which re-values them at the live AMFI NAV via the
 * ISIN; the API's own `current_value` is kept only as a fallback.
 */
export class RoboRupeePortfolioProvider implements PortfolioProvider {
  readonly name = 'roborupee';

  constructor(
    private readonly cfg: Pick<AppConfig, 'ROBORUPEE_API_URL' | 'ROBORUPEE_HOLDINGS_PATH' | 'ROBORUPEE_API_TOKEN' | 'ROBORUPEE_TIMEOUT_MS'>,
    private readonly log: Logger,
  ) {}

  async getHoldings(userId: string, token?: string, signal?: AbortSignal): Promise<Holding[]> {
    if (GUEST.test(userId)) return [];
    const body = await this.request(userId, token, signal);
    const records = (body as { records?: RoboRupeeRecord[] }).records;
    if (!Array.isArray(records)) {
      throw new Error('Your portfolio is unavailable right now. Please try again in a moment.');
    }
    return aggregateHoldings(records);
  }

  /**
   * The signed-in user's whole net worth — not only mutual funds but every asset type they track
   * (stocks, fixed deposits, gold, EPF/PPF, cash) and any liabilities, with totals and gains. The
   * holdings endpoint returns this in the same payload as the MF records, so one call serves both.
   */
  async getNetworth(userId: string, token?: string, signal?: AbortSignal): Promise<Networth | null> {
    if (GUEST.test(userId)) return null;
    const body = await this.request(userId, token, signal);
    const nw = (body as { networth?: unknown }).networth;
    return nw && typeof nw === 'object' && !Array.isArray(nw) ? trimNetworth(nw as Record<string, unknown>) : null;
  }

  /** One authenticated GET to the holdings endpoint; the customer is taken from the bearer token. */
  private async request(userId: string, token?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const bearer = token || this.cfg.ROBORUPEE_API_TOKEN;
    if (!bearer) {
      throw new Error('Cannot read your portfolio: no access token was provided for the holdings service.');
    }

    const url = new URL(this.cfg.ROBORUPEE_HOLDINGS_PATH, this.cfg.ROBORUPEE_API_URL).toString();
    const timeout = AbortSignal.timeout(this.cfg.ROBORUPEE_TIMEOUT_MS);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let res: Response;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' }, signal: abort });
    } catch (err) {
      if (signal?.aborted) throw err;
      this.log.warn({ err: (err as Error).message, user: userId }, 'holdings API request failed');
      throw new Error('Your portfolio is unavailable right now. Please try again in a moment.');
    }
    if (!res.ok) {
      this.log.warn({ status: res.status, user: userId }, 'holdings API returned an error');
      throw new Error(
        res.status === 401 || res.status === 403
          ? 'Your session has expired. Please refresh the page and sign in again to see your portfolio.'
          : 'Your portfolio is unavailable right now. Please try again in a moment.',
      );
    }

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || (body as { success?: boolean }).success === false) {
      throw new Error('Your portfolio is unavailable right now. Please try again in a moment.');
    }
    return body;
  }
}

/**
 * Keeps the net-worth payload small and model-friendly: the summary, the per-asset-type breakdown
 * and items, the mutual-fund consolidated block, a short returns summary (dropping the zero-filled
 * month-by-month array) and a capped history. Anything not recognised is left out.
 */
export function trimNetworth(raw: Record<string, unknown>): Networth {
  const out: Networth = {};
  if (raw.summary && typeof raw.summary === 'object') out.summary = raw.summary;
  if (Array.isArray(raw.categories)) out.categories = raw.categories;
  if (raw.items && typeof raw.items === 'object') out.items = raw.items;
  if (raw.mfc && typeof raw.mfc === 'object') out.mf_consolidated = raw.mfc;
  if (raw.returns && typeof raw.returns === 'object') {
    const r = raw.returns as Record<string, unknown>;
    out.returns = { this_month: r.this_month ?? null, last_month: r.last_month ?? null, change_pct: r.change_pct ?? null };
  }
  if (Array.isArray(raw.history)) out.history = raw.history.slice(-30);
  if (raw.today) out.as_of = raw.today;
  return out;
}

/** Folios of the same scheme (same ISIN) are merged into one holding; units and values add up. */
export function aggregateHoldings(records: RoboRupeeRecord[]): Holding[] {
  const byScheme = new Map<string, Holding & { current_value: number; units: number }>();
  for (const r of records) {
    if (!r || typeof r !== 'object') continue; // a null / non-object row must not sink the whole portfolio
    const isin = cleanIsin(r.isin);
    const name = r.scheme ? String(r.scheme).trim() : undefined;
    const key = isin || name;
    if (!key) continue;
    const units = toNum(r.units);
    const cost = toNum(r.cost_value);
    const value = toNum(r.current_value);
    const existing = byScheme.get(key);
    if (existing) {
      existing.units += units;
      existing.current_value += value;
      if (cost > 0) existing.invested_amount = (existing.invested_amount ?? 0) + cost;
    } else {
      byScheme.set(key, {
        ...(isin && { isin }),
        ...(name && { scheme_name: name }),
        ...(r.asset_class && { asset_class: String(r.asset_class) }),
        units,
        current_value: value,
        ...(cost > 0 && { invested_amount: cost }),
        ...(r.nav != null && toNum(r.nav) > 0 && { nav: toNum(r.nav) }),
        ...(r.nav_date && { nav_date: String(r.nav_date) }),
      });
    }
  }
  // analyze_portfolio accepts at most 60 holdings; keep the largest by value if a CAS is unusually long.
  return [...byScheme.values()].filter((h) => h.units > 0).sort((a, b) => b.current_value - a.current_value).slice(0, 60);
}

export async function createPortfolioProvider(cfg: AppConfig, log: Logger): Promise<PortfolioProvider | null> {
  if (cfg.PORTFOLIO_SOURCE === 'demo') {
    log.info('Portfolio source: demo data');
    return new DemoPortfolioProvider();
  }
  if (cfg.PORTFOLIO_SOURCE === 'roborupee') {
    log.info({ url: cfg.ROBORUPEE_API_URL }, 'Portfolio source: Robo Rupee holdings API');
    return new RoboRupeePortfolioProvider(cfg, log);
  }
  return null;
}
