// BTC Ledger bot: Patient Dip Accumulator.
//
// The idea, fitted on the practice window (2026-12-01..04, 288 steps) with an exact
// replay of the house ledger: short-term returns of ETH/SOL/RAY vs BTC carry no usable
// signal (|corr| < 0.1 at every horizon), every fast trend-follower loses money after
// the 0.3% fee, and every exit rule that sells a dip locks in a loss. What wins is
// being invested: all three assets end the practice window up 7-10% vs BTC. So this
// bot buys once per asset and holds to the end:
//
//   - Entry: on an asset's line, buy 33% of total holdings when its close fell at
//     least 0.6% from its previous close (a dip), or at step 144 at the latest
//     (fallback, so all three thirds are invested by mid-window even in a quiet
//     market). One buy per asset, 3 trades total, ~0.9% of fees overall.
//   - Exit: none, except a deep shock exit: sell everything if a held asset falls
//     5% below its fill price (crash insurance for the unseen final window; it
//     never fires on the practice window).
//   - Everything is exact BigInt math; no float, no randomness, no clock, no
//     network, so two runs give the same action log.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON candle line in, one decision
// line out, in lockstep. Prices are decimal integer strings in pBTC per unit.
// An order decided on a line fills at the open of that asset's next candle, so
// the bot tracks its own pending orders, BTC balance and positions exactly the
// way the replay does, and sizes every buy off its own total holdings E.

const STEP_MS = 15 * 60_000;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

const DIP_NUM = 994n; // buy when close <= prevClose * 994/1000 (down 0.6% or more)
const DIP_DEN = 1000n;
const SHOCK_NUM = 95n; // sell when close <= entry * 95/100 (down 5% from fill)
const SHOCK_DEN = 100n;
const FALLBACK_STEP = 144; // buy by mid-window even without a dip
const BUY_PCT = 33; // one third of total holdings per asset
const MIN_PCT = 20; // the replay's minimum trade size
const PBTC = 10n ** 12n;
const FEE_NUM = 9970n; // 0.3% fee: afterFee(x) = x * 9970 / 10000
const FEE_DEN = 10000n;
const HOLD = { action: 'hold' } as const;

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

interface View {
  prevClose: bigint | null; // previous step's close, for the dip test
  latest: bigint; // latest close seen, for marking positions
  qty: bigint; // units held, in 10^-12 units
  entry: bigint; // fill price (open of the fill candle) of the current position
  bought: boolean; // this asset's one buy already filled
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
}

const views = new Map<Asset, View>();
for (const a of ASSETS) {
  views.set(a, { prevClose: null, latest: 0n, qty: 0n, entry: 0n, bought: false, pending: null });
}

let btc = PBTC; // 1.0 BTC of paper money, in pBTC
let t0: number | null = null;

/** Total holdings E: BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const v of views.values()) if (v.qty > 0n) e += value(v.qty, v.latest);
  return e;
}

/** Spend already committed by buys still waiting to fill. */
function waitingBuys(): bigint {
  let s = 0n;
  for (const v of views.values()) if (v.pending !== null && v.pending.side === 'buy') s += v.pending.amount;
  return s;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and a
 * last line with no newline is yielded too. Each is answered before the next
 * is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/** The decision for one candle line. An unreadable line is answered hold. */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' || !(ASSETS as readonly string[]).includes(asset) ||
    !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)
  ) return HOLD;
  const a = asset as Asset;
  const v = views.get(a)!;
  const tt = t as number;
  const o = BigInt(open);
  const k = BigInt(close);
  if (t0 === null) t0 = tt;
  const step = Math.floor((tt - t0) / STEP_MS);

  // The order decided on this asset's previous line filled at this candle's
  // open only when this is the very next step; a later line means the asset
  // had no candle at the next step and the order was rejected.
  if (v.pending !== null) {
    if (tt === v.pending.t + STEP_MS) {
      if (v.pending.side === 'buy') {
        const q = (afterFee(v.pending.amount) * PBTC) / o;
        if (q > 0n) {
          btc -= v.pending.amount;
          v.qty += q;
          v.entry = o;
          v.bought = true;
        }
      } else {
        btc += afterFee(value(v.pending.amount, o));
        v.qty = 0n;
        v.entry = 0n;
      }
    }
    v.pending = null;
  }
  v.latest = k;

  // Holding: the only exit is the deep shock exit, 5% below the fill price.
  if (v.qty > 0n) {
    if (k * SHOCK_DEN <= v.entry * SHOCK_NUM) {
      v.pending = { side: 'sell', amount: v.qty, t: tt };
      v.prevClose = k;
      return { action: 'sell', pct: 100 };
    }
    v.prevClose = k;
    return HOLD;
  }

  // Flat and this asset's one buy not yet filled: buy a third of holdings on
  // a dip of 0.6% or more from the previous close, or at the mid-window
  // fallback step. Size off total holdings, capped by spendable BTC so the
  // replay can never reject the order; below 20% it waits for a later line.
  if (!v.bought && v.pending === null) {
    const dipped = v.prevClose !== null && k * DIP_DEN <= v.prevClose * DIP_NUM;
    if (dipped || step >= FALLBACK_STEP) {
      const e = equity();
      // A third of total holdings; the double flooring of spend-then-pct
      // would shave a point off (32 instead of 33), so keep pct at 33 and
      // only recompute it when spendable BTC caps the spend.
      let spend = (e * BigInt(BUY_PCT)) / 100n;
      let pct = BUY_PCT;
      const avail = btc - waitingBuys();
      if (spend > avail) {
        spend = avail;
        pct = Number((spend * 100n) / e);
      }
      if (pct >= MIN_PCT && spend > 0n) {
        v.pending = { side: 'buy', amount: spend, t: tt };
        v.prevClose = k;
        return { action: 'buy', pct };
      }
    }
  }
  v.prevClose = k;
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
