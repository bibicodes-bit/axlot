import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const env = process.env;
export const onSprite = existsSync('/.fly');
export const config = {
  dataDir: resolve(env.AXLOT_DATA_DIR ?? join(import.meta.dirname, '..', 'data')),
  port: Number(env.AXLOT_PORT ?? 8080),
  host: env.AXLOT_HOST ?? (onSprite ? '0.0.0.0' : '127.0.0.1'),
  /** "public" serves demo data, agent status and a record its owner chose to publish. Nothing else about a live wallet. */
  surface: (env.AXLOT_SURFACE === 'public' ? 'public' : 'private') as 'public' | 'private',
  rpcUrl: env.AXLOT_RPC_URL ?? 'https://api.mainnet-beta.solana.com',
  // On a Sprite the connector is mandatory unless switched off on purpose.
  requireConnector: env.AXLOT_REQUIRE_CONNECTOR ? env.AXLOT_REQUIRE_CONNECTOR !== '0' : onSprite,
  gatewayUrl: env.AXLOT_JUPITER_GATEWAY_URL,
  heliusUrl: env.AXLOT_HELIUS_GATEWAY_URL,
  deepgramUrl: env.AXLOT_DEEPGRAM_GATEWAY_URL,
  resendUrl: env.AXLOT_RESEND_GATEWAY_URL,
  /** Resend's shared sender can only write to the address on your own Resend account. */
  mailFrom: env.AXLOT_MAIL_FROM,
  gatewayListUrl: onSprite ? 'http://sprite.internal/v1/gateway/list' : undefined,
};
export function bootId(): string {
  try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return 'not-linux'; }
}
