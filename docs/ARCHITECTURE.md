# Architecture

```
Sprite Automation (every 30 min) -> src/worker.ts scan --automation
                                        |
Browser -> src/server.ts ----------> src/scan.ts -> src/core/  (no network, no provider code)
                                        |              ledger.ts    purchases, FIFO, balance chain
                                        |              decision.ts  rules and costs
                                        |              briefing.ts  the note
                                        +-> src/providers/  Solana RPC, Jupiter, DexScreener, Coinbase, GeckoTerminal, Deepgram, Resend, demo
                                        +-> src/db.ts       SQLite: live.db and demo.db, never mixed
                    src/messages.ts   the weekly summary and emails to the owner
                    src/proposals.ts  builds, tests, checks and sends reviewed transactions
```

**Numbers.** Token amounts are raw integers. USD values are integers with 18 decimal places. JSON numbers are read as text, so they never become floats.

**Evidence.** A holding is *verified* (paid in stablecoins), *estimated* (paid in SOL), *stated* (its owner typed in the cost), *incomplete* or *unsupported*. Only the first three can be recommended, and a stated cost is labelled as the owner's number everywhere it appears. It counts only for the exact amount it was given for, and a proven cost always replaces it. One missing transaction breaks the balance chain and makes the holding incomplete.

**Costs.** The rebuy spends only what the sale guarantees. "Most it could cost" assumes both swaps land at their worst allowed price, and that figure drives the decision.

**Decisions.** Evidence checks and economic checks must all pass. Anything unknown means "insufficient evidence", never a guess. Quotes are requested only after the cheaper checks pass.

**Scoring refusals.** `src/core/refusals.ts` judges past refusals with fixed rules, and `src/record.ts` stores them in the same database transaction as the check. A refusal is scored only when a visible loss was stopped by a price disagreement or by costs. A tie, a real loss or a vanished loss counts against Axlot. A changed balance, a large market move, or no reliable price after three days counts as "can't tell".

**What would change its mind.** Each failed check is turned into the figure that would satisfy it, using only numbers already in the decision.

**Messages.** Off until the owner saves an address. A scheduled check stores its message in the same database transaction as its decisions, and it is sent afterwards. Each message has a fixed key that Resend uses to drop repeats, and is tried up to three times. An alert older than six hours is dropped, because its prices are out of date. Token names are stripped to letters and digits, since anyone can name a token.

**Public record.** Off by default, for one wallet at a time, and only for checks after it was turned on. The public server builds its reply from a fixed list of fields. Purchases, other wallets, settings and error messages are not on that list.

**Jobs.** Each scheduled run's key is its half-hour, such as `auto:2026-12-27T10:00Z`, so it can complete only once. A database constraint allows one running job. A job with no heartbeat for three minutes is marked interrupted and can be retried, up to three times. Missed runs become one catch-up run. Transaction history is saved as it arrives, so an interrupted read resumes.

**Trades.** Preparing repeats every check with fresh data, builds one v0 transaction from two Jupiter `/swap/v2/build` legs, allows only five known programs, and simulates it. `/order` and `/execute` handle one swap at a time and can't be combined, so they aren't used. A sent transaction is looked up by signature afterwards and never sent again.

**Model use.** None in the decision path. Deepgram only reads the finished note aloud.
