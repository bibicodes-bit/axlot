export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
export const SOL = 'So11111111111111111111111111111111111111112';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const STABLES = new Set([USDC, USDT]);
export const isCash = (mint: string) => STABLES.has(mint) || mint === SOL;

export interface AccountChange { account: string; mint: string; decimals: number; pre: bigint; post: bigint }

export type TxKind = 'swap' | 'transfer_in' | 'transfer_out' | 'harvest' | 'unsupported' | 'no_change' | 'failed';

/** One transaction seen from one wallet. Provider-independent. */
export interface NormTx {
  signature: string;
  wallet: string;
  slot: number;
  blockTime: number | null; // unix seconds
  ok: boolean;
  feeLamports: bigint; // network fee, only when this wallet paid it
  solDelta: bigint; // lamports gained or lost excluding the fee; wrapped SOL and own rent included
  changes: AccountChange[];
  swapProgram: string | null;
  /** Set for transactions Axlot prepared itself, whose net effect hides both legs. */
  harvest?: { mint: string; soldRaw: bigint; rebuySpendUsdcRaw: bigint } | undefined;
}

/** "stated" is the owner's own number. It is never treated as proof. */
export type CostConfidence = 'verified' | 'estimated' | 'stated' | 'unknown';
export interface Lot {
  id: string;
  mint: string;
  decimals: number;
  signature: string;
  blockTime: number | null;
  origin: 'swap' | 'transfer_in' | 'linked_transfer' | 'harvest' | 'opening_balance' | 'gap' | 'unsupported';
  originalRaw: bigint;
  remainingRaw: bigint;
  costUsd: bigint | null; // for originalRaw
  costConfidence: CostConfidence;
  costSource: string;
  feeLamports: bigint;
}
export interface Disposal { mint: string; signature: string; blockTime: number | null; raw: bigint; proceedsUsd: bigint | null; costUsd: bigint | null; kind: 'swap' | 'harvest' }

export interface Issue { code: string; blocking: boolean; message: string; signature?: string }
export type EvidenceLevel = 'verified' | 'estimated' | 'stated' | 'incomplete' | 'unsupported';

export interface HoldingEvidence {
  wallet: string;
  mint: string;
  decimals: number;
  balanceRaw: bigint;
  level: EvidenceLevel;
  lots: Lot[];
  disposals: Disposal[];
  costUsd: bigint | null;
  issues: Issue[];
  /** Whether all or some of the balance came by transfer, with no purchase in sight. */
  arrived?: 'all' | 'part' | null;
  /** The amount with no proven cost, which the owner may state. The whole balance when its history doesn't add up. */
  askRaw?: bigint | null;
}
/** What the owner says they paid, in total, for exactly this many tokens. */
export interface StatedCost { raw: bigint; usd: bigint }

export interface TokenBalance { account: string; mint: string; decimals: number; raw: bigint; program: string; /** Why this token's own rules make a harvest unsafe, if they do. */ restriction?: string | null }
export interface UsdQuote { usd: bigint; source: string; confidence: 'verified' | 'estimated' }

/** Every market observation carries its provenance. */
export interface PriceObs {
  provider: string; via: string; mint: string; currency: 'USD';
  value: bigint; retrievedAt: number; // ms
  marketAgeMs: number | null; // how old the provider says the price is
  liquidityUsd: bigint | null;
  warnings: string[];
}
export interface MarketObs {
  provider: string; mint: string; currency: 'USD'; retrievedAt: number;
  value: bigint; liquidityUsd: bigint; pairs: number; volume24hUsd: bigint; txns24h: number;
  topPair: string; url: string | null; symbol: string | null; name: string | null; warnings: string[];
}
export interface QuoteLeg {
  inputMint: string; outputMint: string; inRaw: bigint; outRaw: bigint; minOutRaw: bigint;
  slippageBps: number; priceImpactBps: bigint; route: string[];
}
export interface RoundTripQuote {
  provider: string; via: string; mint: string; retrievedAt: number;
  sell: QuoteLeg; rebuy: QuoteLeg;
  networkFeeLamports: bigint; priorityFeeLamports: bigint;
  solPrice: bigint;
  legs?: unknown; // provider payload used to build the transaction; never persisted
  warnings: string[];
}

export interface Settings {
  minLossBps: number; minLossUsd: string; maxPriceImpactBps: number; minLiquidityUsd: string;
  maxQuoteAgeSec: number; maxSlippageBps: number; minNetLossUsd: string; maxCostShareBps: number;
  intervalMinutes: number; dryRun: boolean;
}
export const DEFAULT_SETTINGS: Settings = {
  minLossBps: 1000, minLossUsd: '25', maxPriceImpactBps: 100, minLiquidityUsd: '50000',
  maxQuoteAgeSec: 45, maxSlippageBps: 50, minNetLossUsd: '20', maxCostShareBps: 2500,
  intervalMinutes: 30, dryRun: true,
};
