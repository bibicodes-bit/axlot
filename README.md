# Axlot

**The agent that knows when to leave your tokens alone.**

**[Try Axlot: tryaxlot.fly.dev](https://tryaxlot.fly.dev)** (no sign-in, no wallet connection needed)

![Axlot's welcome page: "Know when not to harvest a loss", with Axlot floating in a pool](docs/images/welcome.png)

You know that token. You bought it at the wrong time, it's down 40%, and you've stopped opening the app. Someone tells you to sell it, buy it straight back, and at least book the loss.

Maybe that's a good idea. But is it really down 40%? Do you remember what you paid? And what will two swaps cost you in a thin market?

Axlot checks all of that for you. It lives on a [Fly.io Sprite](https://fly.io/sprites), wakes up every 30 minutes, looks at your Solana wallet, and leaves you a note like this:

> **Checked 5 holdings. Touched none. Here's why.**
> KELP looks 40% down, but my two price sources are 14.10% apart, so I left it alone.
> PIPIT looks 22% down, but selling and rebuying could cost $111.11, so holding is better.
> FJORD is worth your review. It's 36% down, a potential loss of $737.00, for at most $21.43 in costs.

![Axlot's note after a check, from the simulated demo](docs/images/note.png)

*KELP, PIPIT and FJORD are made up for the demo. The decisions aren't: they come from the same engine that reads real wallets.*

Most of the time, the answer is no. That's the point.

## What is loss harvesting, and why does it matter?

Say you bought a token for $1,000 and it's now worth $600. You're down $400, but only on paper. Sell it, and that $400 becomes a **realized loss**: it's on the record. Buy the token straight back, and you still hold about the same amount.

**Why people care.** In some places, a realized loss can be set against gains you made elsewhere. A bad year still hurts, but the loss may at least count for something. A loss you never realize usually can't. And because prices move, the chance can be gone by the time you notice it.

**Why it's easy to get wrong.** You pay for two swaps. The price on your screen may not be one you can really get. You may not remember what you paid. Some places don't count the loss if you buy back too soon. And your new purchase price is lower, so a later gain could be bigger.

**How Axlot helps:**

| The hard part | What Axlot does |
|---|---|
| Noticing in time | Checks your wallet every 30 minutes, so you don't have to |
| Remembering what you paid | Rebuilds your purchases from the blockchain, and stops if anything is missing |
| Trusting the price | Compares two sources, and holds back if they disagree |
| Knowing if it's worth it | Works out the most it could cost before suggesting anything |
| Doing it without a mistake | Puts the sell and rebuy in one transaction, so you're never left halfway |
| Staying in charge | Shows you everything first. Nothing happens without your signature |

What it can't do yet is tell you how your country treats the loss, because it doesn't include tax laws. For now, that's a question for someone qualified.

## Why I built this

It started with an idea I loved: an agent that sells a losing token and buys it straight back for you. Then one question wouldn't leave me alone: how does it know when *not* to?

Anyone can press sell. The hard part is noticing that the price looks wrong, that the history has a hole in it, or that the fees would eat the whole thing. So before there was any code, there was one rule at the top of the page: **Axlot must know when not to harvest.** Everything else here grew out of that.

And yes, it's a pink axolotl in a pool. Bad news about your tokens is easier to take from something that's smiling.

## What's real so far

It's easy to make a hackathon project sound finished. Here's where this one honestly stands, as of December 28, 2026.

| | |
|---|---|
| A real wallet, checked on the Sprite | Yes. Axlot checked 8 tokens from a [public wallet](https://solscan.io/account/4Pz3xn96MqBtRKi5AzACMK1SdNWETPGu8YZvarrxQYcY) in 52 seconds, and declined all 8 with a reason for each |
| Waking up by itself to check a watched wallet | Yes. The Automation woke the Sprite, checked 13 tokens in a real wallet, and declined them all |
| Learning from that wallet | Yes. Three tokens had been bought in "gasless" swaps, which Axlot couldn't read. After a fix, a check I started by hand found their cost. All three were in profit, so the answer was still no |
| Trying wallets it had never seen | Yes, before that fix. It fully checked 7 public wallets holding 16 tokens and found nothing worth harvesting: 11 had incomplete purchase history, 3 had unsupported token rules, 1 had no reliable price, and 1 loss was too small |
| Working with a cost you type in | Yes, in a quick check of that same public wallet. With a made-up cost for its Bonk, Axlot used real prices and real quotes for both swaps, and gave a full answer. The cost was a test, so the loss was too |
| Keeping its memory through a cold restart | Yes |
| Keys kept off the Sprite | Yes. Jupiter, Deepgram and Helius all answered through Sprites connectors |
| Sell and rebuy in one transaction | Built, and simulated on mainnet without errors. Never signed or sent |
| Emailing me when something changes | Built and tested with a stand-in mail service. No real email has been sent yet |
| Scoring its own refusals | Built and tested. No real refusal has been scored yet |
| A harvest signed by a real person | Not yet |

I'd rather show you a "not yet" than have you find it yourself.

## Take it for a spin

Open [tryaxlot.fly.dev](https://tryaxlot.fly.dev). If nobody has visited for a while, give it a few seconds to wake up.

**Start with the demo,** because it shows everything:

1. Press **See the demo**, then open **KELP**. It's 40% down, and Axlot still says no. Every check is there, with the number behind it, along with what would change its mind.
2. Go back and open **FJORD**, then press **Review sell and rebuy**. This one passes. You see both swaps, the most it could cost, and what you'd get back.
3. Scroll the overview to **Was I right to say no?** Axlot marks its own homework, including the one it got wrong.
4. Press **Read it to me** to hear the note. This one needs the Sprite.

**Then try a real wallet.** Switch to **Live** and paste any public Solana address. Live is more limited for now: it takes up to two minutes, looks at up to 8 tokens and only recent transactions, and turns away wallets holding more than 200 tokens. If it can't see what was paid for a token, press **Enter what you paid** and it'll work out the rest from there. It saves nothing and can't trade.

![Axlot declining a token that looks 40% down, with every check shown](docs/images/refusal.png)

## Who it's for

People who hold their own keys, own a few tokens they'd rather not talk about, and don't want to hand a bot permission to trade while they sleep.

If you want something that acts for you, Axlot will feel slow. If you want something that does the boring checking and then asks, that's exactly what it's for.

## Five questions, and all five need a yes

1. **Do I know what you paid?** Every transaction shows your balance before and after. Those have to link up, from your first purchase to today. One missing link and Axlot stops. If you remember the total, you can type it in, and Axlot will carry on with that. It's always marked as your number, because Axlot can't check it.
2. **Is the price real?** Jupiter and DexScreener have to agree within 3%, and the price has to be fresh.
3. **Is the loss big enough to bother with?** You decide the minimum.
4. **Could you actually trade it?** There has to be enough liquidity, with live quotes for both swaps.
5. **Is it worth the cost?** Axlot assumes both swaps land at the worst price allowed, then looks at what's left.

If it doesn't know, it says "I don't know" and leaves the token alone. The rules are fixed and tested. No language model gets a say in the numbers or the decision, because "probably fine" isn't good enough for someone else's money.

A no isn't the end of it, either. Under every refusal, **What would change my mind?** gives you the figure to watch for, like "It could cost at most $82.50. It could cost $111.11 now."

## It can come to you

An agent you have to keep checking on isn't much of an agent. Give your private page an email address and Axlot will write when a token becomes worth reviewing, at most once a day for each token. It can also send a weekly summary: what it checked, what it turned down, and whether it was right. The same summary is on the Activity page.

It's off until you save an address. Emails name tokens and amounts, but never your wallet address, and there are no links in them to click.

## Was it right to say no?

An agent that always says no would look careful and be useless. So Axlot goes back and checks.

| It said no because | It looks again | It was right if | It was too cautious if |
|---|---|---|---|
| Two prices disagreed | When they agree again, within a day | The loss it saw was overstated | The loss was real |
| It would have cost too much | After a day | The loss is still there, so waiting gave nothing up | The price recovered and the loss is gone |

If it can't judge fairly, it says "Can't tell" and doesn't count that as a win. Other kinds of refusal, such as an unknown purchase price, aren't scored.

You can choose to publish the record of one wallet you own. From then on, anyone who can open the page sees every check, including the failed ones and the bad calls. It's off by default.

## Nothing moves without you

- Axlot only needs a public address. It never asks for a seed phrase or private key.
- It has no standing permission over your tokens. Every harvest needs your signature.
- Just before you sign, it checks everything again and does a trial run. Both swaps happen, or neither does.
- It sends only what you reviewed, and never sends it twice.
- Dry-run mode stays on until you turn it off.

Each wallet you watch gets a small profile, with a name only you can see.

![A wallet's profile, from the simulated demo](docs/images/profile.png)

## Why it lives on a Sprite

Axlot does a short burst of work, then nothing until the next half hour. It needs to remember everything and cost almost nothing while it sleeps. That's what a Sprite is good at.

| Fly.io feature | What it does here |
|---|---|
| **Sprite** | Home. The agent, the rules and the web page all run there |
| **Automation** | The alarm clock: one check every 30 minutes, then back to sleep |
| **Connectors** | Reach Jupiter, Deepgram, Helius and Resend while the keys stay off the Sprite |
| **Durable disk** | Memory: purchases, decisions and daily backups, in SQLite |
| **Service URLs** | One page for visitors, and a separate private one for you |
| **Checkpoints and forks** | A way back, or a copy to experiment on |
| **Network policy and spend limit** | Only the services Axlot needs, and a cap on the bill |

If the Sprite sleeps through a few checks, one check catches up. If a check is cut off, the next one carries on from saved progress. The same half-hour can't be counted twice.

| Service | What Axlot asks it for | How it gets there |
|---|---|---|
| Jupiter `/price/v3` | Current price, and how old it is | Sprites connector |
| Jupiter `/swap/v2/build` | Quotes and instructions for both swaps | Sprites connector |
| Deepgram `/v1/speak` | Reading the note aloud | Sprites connector |
| Resend `/emails` | Sending you a message, if you ask for them | Sprites connector |
| DexScreener | A second opinion on price, plus liquidity | Public API |
| Helius, or public Solana RPC without it | Balances, history, trial runs, sending | Sprites connector, or public API |
| Coinbase | What SOL was worth when you bought | Public API |
| GeckoTerminal | What another token was worth when you paid with it | Public API |

On a Sprite, Axlot refuses to call Jupiter any other way than through the connector.

## Run it yourself

You need Node 22.18 or later. No keys, no build step, and nothing gets sent.

```sh
npm install
npm test        # no network, wallet or money needed
npm start       # http://localhost:8080
```

To give it a home on your own Sprite, follow [docs/FLY.md](docs/FLY.md).

## Where it falls short

- **Long histories take a while.** With a Helius connector, the first full check of a wallet with about 1,000 transactions took under four minutes. Without one, public Solana access allows only about one transaction a second.
- **One visitor at a time.** In testing, an exchange's wallet with 3,029 tokens jammed the quick check for everyone else. Now Axlot turns wallets like that away, and stops any quick check after two minutes.
- **It can't tell what gifts cost.** Tokens that arrived by transfer get their own list, because an airdrop, a gift, an exchange withdrawal and a filled order can all look the same. You can enter what you paid. If the amount changes later, Axlot sets your number aside and asks again.
- **Paying with another token gives an estimate.** Axlot uses the lowest price in that 15 minutes, going back about six months. If that market was too quiet or too jumpy, the cost stays unknown. The free price service is slow too, so a wallet with many of these swaps can take a few checks.
- **SOL purchases are estimates.** It uses the lowest SOL price in that minute, so it doesn't overstate your loss.
- **Some newer tokens are refused.** If a Token-2022 token has rules that could change a sale, such as transfer fees, Axlot won't touch it.
- **You get back slightly fewer tokens,** plus a little USDC, because the rebuy spends only what the sale guarantees.
- **Some wallets won't work for signing.** If a wallet changes the transaction before you sign, Axlot rejects it.

## What's next

None of this is built yet. It's roughly the order I'd like to do it in.

1. **A first real harvest.** One small trade, signed by a real person in their own wallet, with the result written up here whether it goes well or not.
2. **A heads-up for your country.** You'd pick where you live, and Axlot would warn you if buying straight back could stop the loss from counting. It would link to the official rule and show when it was last checked. One country at a time, each reviewed by someone qualified. It would warn you, not work out what you owe.
3. **Finding older costs.** Past prices for most tokens only go back about six months today. I'd like to reach further, and faster.
4. **Room for more visitors.** Right now the public check handles one wallet at a time.

What won't change: it won't hold your keys, it won't trade by itself, and "no" will still be a good answer.

## Please read this bit

Axlot isn't tax advice. It shows a *potential* loss before any tax rules. It doesn't include any country's tax laws yet, and in some places buying the same thing straight back can stop a loss from counting. Ask someone qualified before you rely on it. When Axlot sells your oldest purchases first, that's its own bookkeeping, not a tax method.

## Under the hood

TypeScript on Node, SQLite, and a plain JavaScript front end. One runtime dependency: `@solana/web3.js`.

| Folder | What's inside |
|---|---|
| `src/core` | Purchases, rules, costs and the note. No network access |
| `src/providers` | Everything that talks to the outside world, plus the demo data |
| `src` | Checks, jobs, transactions, storage and the server |
| `public` | What you see |
| `scripts` | Getting it onto a Sprite |
| `link` | A tiny Fly app that gives the Sprite's public page a shorter address |

More: [how it's built](docs/ARCHITECTURE.md) · [Fly.io setup](docs/FLY.md) · [demo script](docs/DEMO.md)

Built for [Hack-mas 2026](https://fly.io/hackmas/).
