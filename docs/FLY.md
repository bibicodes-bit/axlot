# Running Axlot on Fly.io

You need flyctl v0.5.39 or later, and a Sprites 2 organization (new accounts have one). On Windows, run these in Git Bash.

```sh
fly auth login
export FLY_ORG=your-org-slug
scripts/sprite.sh create
scripts/sprite.sh deploy
```

## Connectors

In the Fly.io dashboard, open your organization, then **Connectors**, then **Add connection**. Paste keys there and nowhere else.

**Jupiter** (required). Get a free key from <https://developers.jup.ag/portal>, then choose **Custom API**:

| Field | Value |
|---|---|
| Name | `jupiter` |
| Base URL | `https://api.jup.ag` |
| Authentication | Custom header, `x-api-key` |
| Test URL | `https://api.jup.ag/price/v3?ids=So11111111111111111111111111111111111111112` |
| Sprite access | Name prefix `axlot` |

**Helius** (optional, for faster Solana reads). Get a free key from <https://dashboard.helius.dev>, then choose **Custom API** again:

| Field | Value |
|---|---|
| Name | `helius` |
| Base URL | `https://mainnet.helius-rpc.com` |
| Authentication | Custom header, `X-Api-Key` |
| Test URL | Leave empty. Helius only answers POST requests, so Fly's test can't check it |
| Sprite access | Name prefix `axlot` |

Axlot finds it within ten minutes, or at the next check. If Helius stops answering, reads continue on the public service and the page says so. The free plan allows 10 requests a second and 1 million credits a month.

**Deepgram** (for spoken notes). Choose **Deepgram**, paste your key, and give it the same Sprite access.

**Resend** (for messages, optional). Choose **Resend**, paste a key that can only send, and give it the same Sprite access. Then save your address under **Settings** on the private page and press **Send a test**. Until you verify a domain with Resend, it can only write to the address on your own Resend account. After that, set `AXLOT_MAIL_FROM` to send from your domain.

A new connector can't be used by any Sprite until its access policy is saved.

```sh
scripts/sprite.sh verify      # makes a real request through the connector
scripts/sprite.sh schedule    # native Automation, every 30 minutes
scripts/sprite.sh run-now
scripts/sprite.sh status
scripts/sprite.sh public      # opens the public page only
```

The private page is at `https://app--axlot--default--YOUR-ORG.sprites.app/`. Leave it private: it shows your wallet and settings. The public page offers live, one-off checks of any address and an optional demo. It never shows your wallets, unless you publish one wallet's record in the private page's Settings. That makes its address, holdings, total cost and decisions visible to anyone.

## A shorter link (optional)

A Sprite's address can't be renamed. The `link` folder holds a small Fly app that passes visitors to the public page and sleeps when nobody is there. Put your own app name in `link/fly.toml` and your Sprite's address in `link/Caddyfile`, then:

```sh
fly apps create YOUR-APP-NAME
cd link && fly deploy --ha=false
```

The Sprite's spend limit doesn't cover this app.

## Network policy

`scripts/network-policy.json` allows Solana RPC, DexScreener, Coinbase, GeckoTerminal and package registries (needed by `deploy`). Everything else is blocked, including direct calls to Jupiter and Deepgram, which must use the gateway.

```sh
scripts/sprite.sh limits 5     # network rules, and a $5 monthly spend cap
scripts/sprite.sh verify
```

`verify` should show `example.org` as blocked and the connector check still working. Adding the first rules restarts the Sprite. A policy limits where data can go, not what is sent to an allowed service.

## Checkpoint, restore, fork

```sh
scripts/sprite.sh checkpoint "before accounting change"
scripts/sprite.sh fork-test v1      # a copy, with its schedule paused
```

Restoring a checkpoint also rolls the database back. Transactions sent since then would be missing from Axlot's records, so take a backup first and check your wallet's history afterwards.

## Backup and restore

A backup is made daily and before each deploy, in `/home/sprite/axlot-data/backups`. The newest seven are kept. To restore, inside the Sprite:

```sh
sprite-env service stop http; sprite-env service stop app
cd /home/sprite/axlot-data && mkdir -p before-restore && mv live.db* before-restore/
cp backups/axlot-DATE.db live.db
sprite-env service start http; sprite-env service start app
```

## Cost

The Sprite sleeps between checks. At list prices, a one-minute check using about one CPU and 1 GB costs roughly $0.001, or about $0.05 a day at 30-minute intervals. That is an estimate, not a measurement. `scripts/sprite.sh limits` sets a monthly cap. When it's reached, the Sprite stops.

## Verified so far

Checked on a real Sprite on December 27, 2026.

- [x] Deploy, both services, and sign-in required from outside
- [x] Jupiter request through the connector. Direct requests are blocked
- [x] Helius request through the connector
- [x] Deepgram request through the connector returned audio (12 seconds the first time)
- [x] Automation started by hand completes a check
- [x] The Sprite sleeps when idle
- [x] Automation starts by itself on schedule, and steps aside while another check is running
- [x] A scheduled check wakes a sleeping Sprite and finishes by itself (no wallet was being watched)
- [x] Data and services survive a cold restart
- [x] Data survives a redeploy
- [x] Network policy blocks other hosts, direct calls to Jupiter and Deepgram, and raw IP addresses
- [x] Checkpoint created
- [ ] Restore and fork
- [x] Spend limit set ($5 a month). Reaching it has not been tested
