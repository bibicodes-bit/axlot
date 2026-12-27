// Exact fixed-point arithmetic. USD values and prices are bigints with 18
// decimal places; token quantities are raw on-chain integers. No floats.
export const SCALE = 18;
export const ONE = 10n ** 18n;

export function parseDecimal(input: string): bigint {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(input.trim());
  if (!m || (!m[2] && !m[3])) throw new Error(`Not a decimal number: ${input}`);
  const exp = Number(m[4] ?? 0);
  if (Math.abs(exp) > 60) throw new Error(`Exponent out of range: ${input}`);
  const frac = m[3] ?? '';
  const digits = BigInt((m[2] ?? '') + frac);
  const shift = SCALE - frac.length + exp;
  const v = shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift);
  return m[1] === '-' ? -v : v;
}

/** Plain decimal string, rounded half away from zero to `dp` places. */
export function toDecimal(v: bigint, dp = SCALE, scale = SCALE): string {
  const neg = v < 0n;
  let a = neg ? -v : v;
  if (dp < scale) {
    const cut = 10n ** BigInt(scale - dp);
    a = (a + cut / 2n) / cut;
  } else a *= 10n ** BigInt(dp - scale);
  const s = a.toString().padStart(dp + 1, '0');
  const out = dp ? `${s.slice(0, -dp)}.${s.slice(-dp)}` : s;
  return neg && a !== 0n ? `-${out}` : out;
}

export const rawToDecimal = (raw: bigint, decimals: number) =>
  toDecimal(raw, decimals, decimals).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');

/** USD value of a raw token amount at a price per whole token. */
export const usdValue = (raw: bigint, decimals: number, price: bigint) =>
  (raw * price) / 10n ** BigInt(decimals);

export const bps = (part: bigint, whole: bigint) => (whole === 0n ? 0n : (part * 10_000n) / whole);
export const abs = (v: bigint) => (v < 0n ? -v : v);

/** JSON.parse that keeps every number as its exact source text. */
export function parseJsonExact(text: string): any {
  type Reviver = (key: string, value: unknown, ctx: { source?: string }) => unknown;
  const reviver: Reviver = (_k, v, ctx) => {
    if (typeof v !== 'number') return v;
    if (ctx?.source === undefined) throw new Error('Runtime cannot parse JSON numbers exactly');
    return ctx.source;
  };
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
}
