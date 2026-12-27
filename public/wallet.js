// Wallet Standard, without a library. Axlot asks only for an address and for a
// signature on one transaction you have reviewed. It never sees a key.
const wallets = new Set();
const api = Object.freeze({ register: (...w) => { w.forEach((x) => wallets.add(x)); return () => w.forEach((x) => wallets.delete(x)); } });
addEventListener('wallet-standard:register-wallet', (e) => e.detail(api));
dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }));

export const available = () => [...wallets].filter((w) => w.features['standard:connect'] && w.features['solana:signTransaction']);
export async function connect(wallet) {
  const { accounts } = await wallet.features['standard:connect'].connect();
  const a = accounts.find((x) => x.chains.includes('solana:mainnet'));
  if (!a) throw new Error('That wallet has no Solana account.');
  return a;
}
export async function sign(address, txBase64) {
  for (const w of available()) {
    const account = w.accounts.find((a) => a.address === address) ?? (await connect(w).catch(() => null));
    if (account?.address !== address) continue;
    const transaction = Uint8Array.from(atob(txBase64), (c) => c.charCodeAt(0));
    const [r] = await w.features['solana:signTransaction'].signTransaction({ account, transaction, chain: 'solana:mainnet' });
    return btoa(String.fromCharCode(...r.signedTransaction));
  }
  throw new Error('Connect the wallet that holds this token, then try again.');
}
