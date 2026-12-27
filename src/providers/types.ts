import type { MarketObs, NormTx, PriceObs, RoundTripQuote, TokenBalance, UsdQuote } from '../core/types.ts';

export interface SignatureInfo { signature: string; slot: number; blockTime: number | null; ok: boolean }
export interface WalletProvider {
  name: string;
  /** How many transactions can be read at once. One when absent. */
  parallel?(): Promise<number>;
  slot(): Promise<number>;
  lamports(wallet: string): Promise<bigint>;
  tokenAccounts(wallet: string): Promise<TokenBalance[]>;
  signatures(address: string, opts: { before?: string; until?: string; limit: number }): Promise<SignatureInfo[]>;
  transaction(signature: string, wallet: string): Promise<NormTx | null>;
}
export interface PriceProvider { name: string; prices(mints: string[], currentSlot: number): Promise<Map<string, PriceObs>> }
export interface MarketProvider { name: string; market(mint: string): Promise<MarketObs | null> }
export interface QuoteProvider { name: string; roundTrip(o: { mint: string; amountRaw: bigint; wallet: string; slippageBps: number; solPrice: bigint }): Promise<RoundTripQuote> }
/** Null means there is no dependable price. A failure worth trying again throws. */
export interface HistoryPriceProvider { name: string; usdAt(mint: string, blockTime: number): Promise<UsdQuote | null> }
export interface Providers {
  wallet: WalletProvider; price: PriceProvider; market: MarketProvider; quote: QuoteProvider; history: HistoryPriceProvider;
}
