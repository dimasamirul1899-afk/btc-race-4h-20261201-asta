// Asta Band-Step Scalper — BTC scalp race (btc-race-4h-20261201-1000)
//
// Volatility-adaptive dip-buying scalper with an armed trailing take-profit,
// plus minimum-notional micro-rebalances that keep the 20-trades-per-block
// guardrail. Long only, no leverage, fully deterministic: no wall clock, no
// Math.random, no network. All money math in integer micro-USDC (BigInt);
// indicator math in plain numbers, which is deterministic on one engine.
//
// Protocol: agent-fun/bars-replay/v1 — newline-delimited JSON on stdin and
// stdout. The harness sends one `hello`, then one `batch` per minute, then
// `done`. Every batch gets exactly one `reply` echoing its `seq`. Orders
// decided on a batch fill at the next bar's open. This file speaks the
// protocol directly, with no SDK import: the message shapes below are the
// ones in the kit's protocol.schema.json.
//
// Strategy sketch (see README.md for the full description):
//   - an anchor drifts toward the 36-bar slow EMA while flat; a buy fires
//     when the close dips max(25 bps, 5.5x realized vol) below the anchor
//     (or below the last lot's price), sized 24% of equity and growing
//     +24% per open lot up to 96%, capped at 98% deployed;
//   - a lot arms once its gain clears max(round-trip cost + 6 bps,
//     sell-step x decay); once armed it sells on a trailing drop of
//     max(22 bps, 4x realized vol) from its peak;
//   - per 240-bar block the bot targets 20 trades; when behind pace it
//     buys a ~$105 micro lot and sells it at +16 bps, on a small uptick,
//     or urgently near the block end.

// ---------------------------------------------------------------------------
// Message shapes (agent-fun/bars-replay/v1, per protocol.schema.json)
// ---------------------------------------------------------------------------

type Bar = {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
};

type Fill = {
  client_id: string;
  symbol: string;
  side: "buy" | "sell";
  status: "filled" | "rejected";
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
};

type Position = {
  symbol: string;
  qty: string;
  cost_quote_units: string;
};

type Account = {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
};

type Hello = {
  type: "hello";
  protocol: string;
  seed: string;
  symbols: { symbol: string; mint: string; price_scale: number; qty_scale: number }[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
};

type Batch = {
  type: "batch";
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
};

type Done = {
  type: "done";
  seq: number;
  reason: string;
  account: Account;
};

type BuyOrder = {
  side: "buy";
  client_id: string;
  symbol: string;
  notional_quote_units: string;
  max_slippage_bps: number;
};

type SellOrder = {
  side: "sell";
  client_id: string;
  symbol: string;
  qty: string;
  max_slippage_bps: number;
};

type Order = BuyOrder | SellOrder;

// ---------------------------------------------------------------------------
// Integer helpers. Quote amounts are integer strings in micro-USDC
// (quote_scale 6). Prices are integer strings at price_scale; quantities
// at qty_scale. BigInt keeps every conversion exact.
// ---------------------------------------------------------------------------

const ZERO = 0n;

function toBig(s: string | number | bigint): bigint {
  return typeof s === "bigint" ? s : BigInt(s);
}

// Value of `qty` base units at `price` price units, in quote units.
// notional = qty * price * 10^(quoteScale - qtyScale - priceScale).
function valueQuoteUnits(
  qty: bigint,
  price: bigint,
  qtyScale: number,
  priceScale: number,
  quoteScale: number,
): bigint {
  const exp = quoteScale - qtyScale - priceScale;
  const product = qty * price;
  if (exp >= 0) return product * 10n ** BigInt(exp);
  return product / 10n ** BigInt(-exp);
}

// Basis points of `part` relative to `whole`, as a plain number.
function bpsOf(part: bigint, whole: bigint): number {
  if (whole === ZERO) return 0;
  return Number((part * 10000n) / whole);
}

// ---------------------------------------------------------------------------
// Bot state
// ---------------------------------------------------------------------------

type LotKind = "alpha" | "micro";

type Lot = {
  id: string;
  kind: LotKind;
  qty: bigint; // base units still held
  entry: number; // fill price, in USDC per base (plain number)
  peak: number; // highest close seen since entry, USDC per base
  armed: boolean;
  bornBar: number; // bar index when the buy filled
};

type State = {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  quoteScale: number;
  minNotional: bigint;
  maxOrdersPerBar: number;
  warmupBars: number;
  cash: bigint;
  equity: bigint;
  barIndex: number; // batches seen (0-based)
  closes: number[]; // close prices in USDC, oldest first
  ema36: number; // slow EMA of closes, USDC
  anchor: number; // dip reference, USDC
  lots: Lot[];
  orderCounter: number;
  lastAlphaBuyBar: number;
  fillsThisBlock: number;
  blockNumber: number;
};

function freshState(): State {
  return {
    symbol: "",
    priceScale: 6,
    qtyScale: 8,
    quoteScale: 6,
    minNotional: 100_000_000n,
    maxOrdersPerBar: 16,
    warmupBars: 0,
    cash: ZERO,
    equity: ZERO,
    barIndex: -1,
    closes: [],
    ema36: 0,
    anchor: 0,
    lots: [],
    orderCounter: 0,
    lastAlphaBuyBar: -100,
    fillsThisBlock: 0,
    blockNumber: 0,
  };
}

const S: State = freshState();

// Sell orders carry fresh client_ids (the harness rejects any reuse of a
// buy's client_id as duplicate_client_id); this maps each sell's id back
// to the lot it closes, so fills shrink the right lot.
const pendingSells = new Map<string, string>();

// ---------------------------------------------------------------------------
// Line I/O: read newline-delimited JSON from stdin, write replies to stdout.
// ---------------------------------------------------------------------------

let inBuffer = "";

function handleLine(line: string): void {
  if (line.trim() === "") return;
  const msg = JSON.parse(line) as Hello | Batch | Done;
  if (msg.type === "hello") {
    onHello(msg);
  } else if (msg.type === "batch") {
    onBatch(msg);
  } else if (msg.type === "done") {
    process.exit(0);
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  inBuffer += chunk;
  let idx = inBuffer.indexOf("\n");
  while (idx >= 0) {
    const line = inBuffer.slice(0, idx);
    inBuffer = inBuffer.slice(idx + 1);
    handleLine(line);
    idx = inBuffer.indexOf("\n");
  }
});

function sendReply(seq: number, orders: Order[]): void {
  const capped = orders.slice(0, S.maxOrdersPerBar);
  process.stdout.write(JSON.stringify({ type: "reply", seq, orders: capped }) + "\n");
}

function onHello(hello: Hello): void {
  const sym = hello.symbols[0];
  S.symbol = sym.symbol;
  S.priceScale = sym.price_scale;
  S.qtyScale = sym.qty_scale;
  S.quoteScale = hello.capital.quote_scale;
  S.minNotional = toBig(hello.fees.min_notional_quote_units);
  S.maxOrdersPerBar = hello.caps.max_orders_per_bar;
  S.warmupBars = hello.warmup_bars ?? 0;
  S.cash = toBig(hello.capital.quote_units);
  S.equity = toBig(hello.capital.quote_units);
}

// Price of one base unit in USDC, as a plain number, from integer units.
function priceToUsd(priceUnits: bigint): number {
  return Number(priceUnits) / 10 ** S.priceScale;
}

// ---------------------------------------------------------------------------
// Indicators: 36-bar slow EMA and realized volatility (per-minute, in bps)
// ---------------------------------------------------------------------------

const EMA_LEN = 36;
const EMA_ALPHA = 2 / (EMA_LEN + 1);
const VOL_WINDOW = 20;

function pushClose(closeUsd: number): void {
  S.closes.push(closeUsd);
  if (S.closes.length === 1) {
    S.ema36 = closeUsd;
    S.anchor = closeUsd;
    return;
  }
  S.ema36 = S.ema36 + EMA_ALPHA * (closeUsd - S.ema36);
  // While flat the anchor drifts toward the slow EMA, so the dip reference
  // follows the trend instead of going stale after a rally.
  if (S.lots.length === 0) {
    S.anchor = S.anchor + 0.1 * (S.ema36 - S.anchor);
  }
}

// Standard deviation of log returns over the last VOL_WINDOW bars, in bps.
// Falls back to 10 bps while there is not enough history.
function realizedVolBps(): number {
  const n = S.closes.length;
  if (n < 6) return 10;
  const start = Math.max(1, n - VOL_WINDOW);
  const rets: number[] = [];
  for (let i = start; i < n; i++) {
    rets.push(Math.log(S.closes[i] / S.closes[i - 1]));
  }
  if (rets.length < 2) return 10;
  let mean = 0;
  for (const r of rets) mean += r;
  mean /= rets.length;
  let sq = 0;
  for (const r of rets) sq += (r - mean) * (r - mean);
  const sd = Math.sqrt(sq / (rets.length - 1));
  const bps = sd * 10000;
  if (!isFinite(bps) || bps <= 0) return 10;
  return bps;
}

// ---------------------------------------------------------------------------
// Lot bookkeeping: lots are created only from reported fills, so a rejected
// order never opens a phantom lot. Sells shrink the lot they name.
// ---------------------------------------------------------------------------

function nextClientId(prefix: string): string {
  S.orderCounter += 1;
  return prefix + S.orderCounter;
}

function openLots(kind: LotKind): Lot[] {
  return S.lots.filter((l) => l.kind === kind && l.qty > ZERO);
}

function reconcileFills(fills: Fill[], account: Account): void {
  for (const f of fills) {
    if (f.status !== "filled") {
      pendingSells.delete(f.client_id);
      continue;
    }
    S.fillsThisBlock += 1;
    if (f.side === "buy") {
      const kind: LotKind = f.client_id.startsWith("m") ? "micro" : "alpha";
      const entry = priceToUsd(toBig(f.price));
      S.lots.push({
        id: f.client_id,
        kind,
        qty: toBig(f.qty),
        entry,
        peak: entry,
        armed: false,
        bornBar: S.barIndex,
      });
      if (kind === "alpha") S.lastAlphaBuyBar = S.barIndex;
    } else {
      const lotId = pendingSells.get(f.client_id) ?? f.client_id;
      pendingSells.delete(f.client_id);
      const lot = S.lots.find((l) => l.id === lotId);
      if (lot) {
        const sold = toBig(f.qty);
        lot.qty = lot.qty > sold ? lot.qty - sold : ZERO;
      }
    }
  }
  S.lots = S.lots.filter((l) => l.qty > ZERO);
  // Safety net: if the tracked lots ever drift from the reported position
  // (a partial fill, a flatten), trim the newest lots down to the real
  // total so later sells never name more than the position holds.
  let reported = ZERO;
  for (const p of account.positions) {
    if (p.symbol === S.symbol) reported += toBig(p.qty);
  }
  let tracked = ZERO;
  for (const l of S.lots) tracked += l.qty;
  for (let i = S.lots.length - 1; i >= 0 && tracked > reported; i--) {
    const excess = tracked - reported;
    const cut = S.lots[i].qty > excess ? excess : S.lots[i].qty;
    S.lots[i].qty -= cut;
    tracked -= cut;
  }
  S.lots = S.lots.filter((l) => l.qty > ZERO);
}

// Total position value at the latest close, in quote units.
function positionValue(closeUnits: bigint): bigint {
  let total = ZERO;
  for (const lot of S.lots) total += lot.qty;
  return valueQuoteUnits(total, closeUnits, S.qtyScale, S.priceScale, S.quoteScale);
}

// ---------------------------------------------------------------------------
// Alpha lots: dip buys below the anchor, armed trailing exits.
// ---------------------------------------------------------------------------

const BUY_STEP_BPS = 25;
const BUY_STEP_VOL_MULT = 5.5;
const BASE_LOT_BPS = 2400; // 24% of equity per lot step
const MAX_LOT_BPS = 9600; // 96% of equity for the largest lot
const MAX_DEPLOYED_BPS = 9800; // 98% of equity deployed, at most
const MIN_BARS_BETWEEN_ALPHA_BUYS = 2;
const TRAIL_BPS = 22;
const TRAIL_VOL_MULT = 4.0;
const ROUND_TRIP_BPS = 26; // fees + slippage + impact of a full-size round trip
const ARM_EDGE_BPS = 6;
const SELL_STEP_BPS = 40;

function alphaBuyStepBps(volBps: number): number {
  return Math.max(BUY_STEP_BPS, BUY_STEP_VOL_MULT * volBps);
}

function alphaTrailBps(volBps: number): number {
  return Math.max(TRAIL_BPS, TRAIL_VOL_MULT * volBps);
}

// The arm threshold for a lot: it must clear the round-trip cost plus a
// small edge, or the sell-step decayed by how long the lot has been held.
// The decay lets an old, flat lot arm sooner rather than sit forever.
function armThresholdBps(lot: Lot): number {
  const held = S.barIndex - lot.bornBar;
  const decay = Math.max(0.5, 1 - held / 200);
  return Math.max(ROUND_TRIP_BPS + ARM_EDGE_BPS, SELL_STEP_BPS * decay);
}

function maybeAlphaBuy(closeUsd: number, closeUnits: bigint, orders: Order[]): void {
  if (S.barIndex - S.lastAlphaBuyBar < MIN_BARS_BETWEEN_ALPHA_BUYS) return;
  const volBps = realizedVolBps();
  const stepBps = alphaBuyStepBps(volBps);
  const alphaLots = openLots("alpha");
  let ref = S.anchor;
  if (alphaLots.length > 0) {
    const lastEntry = alphaLots[alphaLots.length - 1].entry;
    ref = Math.min(ref, lastEntry);
  }
  const trigger = ref * (1 - stepBps / 10000);
  if (closeUsd > trigger) return;
  // Size: 24% of equity, +24% per open lot, up to 96%; never past 98% deployed.
  const lotBps = Math.min(BASE_LOT_BPS * (alphaLots.length + 1), MAX_LOT_BPS);
  let notional = (S.equity * BigInt(lotBps)) / 10000n;
  const deployedCap = (S.equity * BigInt(MAX_DEPLOYED_BPS)) / 10000n;
  const room = deployedCap - positionValue(closeUnits);
  if (room < notional) notional = room;
  if (notional > S.cash) notional = S.cash;
  if (notional < S.minNotional) return;
  orders.push({
    side: "buy",
    client_id: nextClientId("a"),
    symbol: S.symbol,
    notional_quote_units: notional.toString(),
    max_slippage_bps: 250,
  });
}

function maybeAlphaExits(closeUsd: number, orders: Order[]): void {
  const volBps = realizedVolBps();
  const trailBps = alphaTrailBps(volBps);
  for (const lot of openLots("alpha")) {
    if (closeUsd > lot.peak) lot.peak = closeUsd;
    const gainBps = ((closeUsd - lot.entry) / lot.entry) * 10000;
    if (!lot.armed && gainBps >= armThresholdBps(lot)) lot.armed = true;
    if (!lot.armed) continue;
    const trailLine = lot.peak * (1 - trailBps / 10000);
    if (closeUsd > trailLine) continue;
    const sellId = nextClientId("s");
    pendingSells.set(sellId, lot.id);
    orders.push({
      side: "sell",
      client_id: sellId,
      symbol: S.symbol,
      qty: lot.qty.toString(),
      max_slippage_bps: 250,
    });
  }
}

// ---------------------------------------------------------------------------
// Micro lots: keep the 20-trades-per-block guardrail. Per 240-bar block the
// bot targets 20 filled trades; when behind pace it buys one ~$105 micro
// lot and sells it at +16 bps, on a small uptick, or urgently near the
// block end. Micro lots never stack: at most one is open at a time.
// ---------------------------------------------------------------------------

const BLOCK_BARS = 240;
const BLOCK_TRADE_TARGET = 20;
const MICRO_NOTIONAL_USDC = 105;
const MICRO_TARGET_BPS = 16;
const MICRO_UPTICK_BPS = 5;
const MICRO_URGENT_BARS_LEFT = 10;

function microNotionalUnits(): bigint {
  return BigInt(MICRO_NOTIONAL_USDC) * 10n ** BigInt(S.quoteScale);
}

function barsIntoBlock(): number {
  return ((S.barIndex % BLOCK_BARS) + BLOCK_BARS) % BLOCK_BARS;
}

function tradesBehindPace(): boolean {
  const elapsed = barsIntoBlock();
  const expected = (BLOCK_TRADE_TARGET * elapsed) / BLOCK_BARS;
  return S.fillsThisBlock < expected - 0.5;
}

function maybeMicroBuy(closeUsd: number, orders: Order[]): void {
  if (openLots("micro").length > 0) return;
  if (!tradesBehindPace()) return;
  if (barsIntoBlock() >= BLOCK_BARS - MICRO_URGENT_BARS_LEFT) return;
  // One buy per reply: never stack a micro buy onto an alpha buy.
  if (orders.some((o) => o.side === "buy")) return;
  const notional = microNotionalUnits();
  if (notional > S.cash) return;
  if (notional < S.minNotional) return;
  orders.push({
    side: "buy",
    client_id: nextClientId("m"),
    symbol: S.symbol,
    notional_quote_units: notional.toString(),
    max_slippage_bps: 250,
  });
}

function maybeMicroExits(closeUsd: number, closeUnits: bigint, orders: Order[]): void {
  const prev = S.closes.length >= 2 ? S.closes[S.closes.length - 2] : closeUsd;
  const urgent = barsIntoBlock() >= BLOCK_BARS - MICRO_URGENT_BARS_LEFT;
  for (const lot of openLots("micro")) {
    const gainBps = ((closeUsd - lot.entry) / lot.entry) * 10000;
    const uptick = closeUsd >= prev * (1 + MICRO_UPTICK_BPS / 10000);
    const atTarget = gainBps >= MICRO_TARGET_BPS;
    const sellNow = atTarget || (uptick && gainBps >= 0) || urgent;
    if (!sellNow) continue;
    // A sell must be worth at least the minimum notional unless it empties
    // the whole position; a micro lot alone is the whole position.
    const worth = valueQuoteUnits(lot.qty, closeUnits, S.qtyScale, S.priceScale, S.quoteScale);
    const emptiesAll = S.lots.length === 1;
    if (worth < S.minNotional && !emptiesAll) continue;
    const sellId = nextClientId("s");
    pendingSells.set(sellId, lot.id);
    orders.push({
      side: "sell",
      client_id: sellId,
      symbol: S.symbol,
      qty: lot.qty.toString(),
      max_slippage_bps: 250,
    });
  }
}

// ---------------------------------------------------------------------------
// Per-batch decision
// ---------------------------------------------------------------------------

function onBatch(batch: Batch): void {
  S.barIndex += 1;
  const bar = batch.bars.find((b) => b.symbol === S.symbol) ?? batch.bars[0];
  if (!bar) {
    sendReply(batch.seq, []);
    return;
  }
  const closeUnits = toBig(bar.c);
  const closeUsd = priceToUsd(closeUnits);

  // New 240-bar block: reset the trade counter.
  const block = Math.floor(S.barIndex / BLOCK_BARS);
  if (block !== S.blockNumber) {
    S.blockNumber = block;
    S.fillsThisBlock = 0;
  }

  S.cash = toBig(batch.account.cash_quote_units);
  S.equity = toBig(batch.account.equity_quote_units);
  pushClose(closeUsd);
  reconcileFills(batch.fills, batch.account);

  const orders: Order[] = [];
  // Warmup: answer every batch, but place no orders until the indicators
  // have history (36-bar EMA plus a volatility window).
  if (S.barIndex >= S.warmupBars && S.closes.length >= 40) {
    maybeAlphaExits(closeUsd, orders);
    maybeMicroExits(closeUsd, closeUnits, orders);
    maybeAlphaBuy(closeUsd, closeUnits, orders);
    maybeMicroBuy(closeUsd, orders);
  }
  sendReply(batch.seq, orders);
}
