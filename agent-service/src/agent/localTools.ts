import type { FunctionDeclaration } from '@google/genai';
import type { McpHub, ToolCallResult } from '../mcp/hub.js';
import type { PortfolioProvider } from '../portfolio/providers.js';
import type { ProfileProvider } from '../profile/providers.js';
import type { ChatUser } from './types.js';

export interface LocalToolContext {
  hub: McpHub;
  user: ChatUser;
  portfolio: PortfolioProvider | null;
  profile: ProfileProvider | null;
  signal?: AbortSignal;
  timeoutMs: number;
}

export interface LocalTool {
  declaration: FunctionDeclaration;
  /** Only offered to the model when this returns true for the request. */
  enabled(ctx: LocalToolContext): boolean;
  execute(args: Record<string, unknown>, ctx: LocalToolContext): Promise<ToolCallResult>;
}

/**
 * Tools that live in the agent rather than the MCP server because they need
 * the verified identity of the caller (never an id chosen by the model).
 */
export const LOCAL_TOOLS: LocalTool[] = [
  {
    declaration: {
      name: 'get_my_portfolio',
      description:
        "Get the signed-in user's own mutual fund holdings from the app, valued at the latest NAV: per-fund value, gain, " +
        'weights, XIRR (when transaction history is available) and allocation by asset class, category and AMC.',
    },
    enabled: (ctx) => ctx.portfolio !== null && !ctx.user.guest,
    async execute(_args, ctx) {
      const holdings = await ctx.portfolio!.getHoldings(ctx.user.id, ctx.user.token, ctx.signal);
      if (!holdings.length) {
        return { ok: true, data: { holdings: [], note: 'The user has no mutual fund holdings in the app.' }, text: '' };
      }
      return ctx.hub.callTool(
        'analyze_portfolio',
        {
          holdings: holdings.map((h) => ({
            ...(h.scheme_code !== undefined && { scheme_code: h.scheme_code }),
            ...(h.isin && { isin: h.isin }),
            units: h.units,
            ...(h.invested_amount !== undefined && { invested_amount: h.invested_amount }),
            ...(h.transactions?.length && { transactions: h.transactions }),
            ...(h.scheme_name && { scheme_name: h.scheme_name }),
            ...(h.asset_class && { asset_class: h.asset_class }),
            ...(h.current_value !== undefined && { current_value: h.current_value }),
            ...(h.nav !== undefined && { nav: h.nav }),
            ...(h.nav_date && { nav_date: h.nav_date }),
          })),
        },
        { signal: ctx.signal, timeoutMs: ctx.timeoutMs },
      );
    },
  },
  {
    declaration: {
      name: 'get_my_profile',
      description:
        "Get the signed-in user's own personal details from the app — such as their name, contact details, date of " +
        'birth, city, KYC status and risk profile. Call this only when the user asks about their own information, or ' +
        "when answering clearly needs it (e.g. to greet them by name or tailor a plan to their details). Don't call it " +
        'for general mutual-fund questions.',
    },
    enabled: (ctx) => ctx.profile !== null && !ctx.user.guest,
    async execute(_args, ctx) {
      const profile = await ctx.profile!.getProfile(ctx.user.id, ctx.user.token, ctx.signal);
      if (!profile || Object.keys(profile).length === 0) {
        return { ok: true, data: { profile: null, note: 'No profile details are on file for this user.' }, text: '' };
      }
      return { ok: true, data: { profile }, text: '' };
    },
  },
];
