import { join } from 'node:path';
import { config } from './config.ts';
import { Store } from './db.ts';
import { Deepgram } from './providers/deepgram.ts';
import { demoProviders, seedDemo } from './providers/demo.ts';
import { Jupiter } from './providers/jupiter.ts';
import { DexScreener, PastPrices } from './providers/market.ts';
import { SolanaRpc } from './providers/solana.ts';
import { Resend } from './providers/resend.ts';
import type { Providers } from './providers/types.ts';

export interface Dataset { name: 'live' | 'demo'; store: Store; providers: Providers; rpc: SolanaRpc | null }

/** Live and simulated data live in separate databases, so they can't mix. */
export function openLive(): Dataset & { jupiter: Jupiter; deepgram: Deepgram; mailer: Resend; rpc: SolanaRpc } {
  const store = new Store(join(config.dataDir, 'live.db'));
  const rpc = new SolanaRpc(config.rpcUrl, { heliusUrl: config.heliusUrl, listUrl: config.gatewayListUrl, onCall: (c) => store.recordCall(c) });
  const jupiter = new Jupiter({ requireConnector: config.requireConnector, gatewayUrl: config.gatewayUrl, listUrl: config.gatewayListUrl, onCall: (c) => store.recordCall(c) });
  const deepgram = new Deepgram({ gatewayUrl: config.deepgramUrl, listUrl: config.gatewayListUrl, onCall: (c) => store.recordCall(c) });
  const mailer = new Resend({ gatewayUrl: config.resendUrl, listUrl: config.gatewayListUrl, from: config.mailFrom, onCall: (c) => store.recordCall(c) });
  return { name: 'live', store, rpc, jupiter, deepgram, mailer, providers: { wallet: rpc, price: jupiter, quote: jupiter, market: new DexScreener(), history: new PastPrices() } };
}
export function openDemo(): Dataset {
  const store = new Store(join(config.dataDir, 'demo.db'));
  seedDemo(store);
  return { name: 'demo', store, providers: demoProviders(), rpc: null };
}
