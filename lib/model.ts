import { createHash } from "node:crypto";

export interface Proto {
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvl_usd: number | null;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  floor_usd: number;
  protocols: Proto[];
  watchlist: string[];
}

export interface EvalMetrics {
  n: number;
  medianRatio: number;
  medianAbsLog10: number;
  typicalMultiple: number;
  within2x: number;
}

export interface Fitted {
  weights: number[];
  offsets: Record<string, number>;
  growth: boolean;
}

export interface Ctx {
  asOf: string;
  medAge: number;
  medChg: number;
  bigcats: Set<string>;
}

const DAY_MS = 86400000;

function utcDay(s: string): number {
  const parts = s.split("-");
  return Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
}

export function ageDays(p: Proto, asOf: string): number | null {
  if (p.listed_at === null) return null;
  return Math.round((utcDay(asOf) - utcDay(p.listed_at)) / DAY_MS);
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  if (s.length % 2 === 1) return s[mid];
  return (s[mid - 1] + s[mid]) / 2;
}

export function trainingPool(snap: Snapshot): Proto[] {
  return snap.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd !== null && p.tvl_usd > 0
  );
}

export function buildCtx(snap: Snapshot, train: Proto[]): Ctx {
  const ages: number[] = [];
  const chgs: number[] = [];
  const counts = new Map<string, number>();
  for (const p of train) {
    const age = ageDays(p, snap.as_of);
    if (age !== null) ages.push(age);
    if (p.change_7d !== null) chgs.push(p.change_7d);
    counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
  }
  const bigcats = new Set<string>();
  for (const [cat, n] of counts) {
    if (n >= 6) bigcats.add(cat);
  }
  return { asOf: snap.as_of, medAge: median(ages), medChg: median(chgs), bigcats };
}

function clip(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

export function feats(p: Proto, ctx: Ctx, growth: boolean): number[] {
  const age = ageDays(p, ctx.asOf);
  const ageImp = age === null ? ctx.medAge : age;
  const logTvl = Math.log10(p.tvl_usd as number);
  const d = logTvl - 7.5;
  const sizeCurve = d * d;
  const base = [
    1,
    logTvl,
    sizeCurve,
    Math.log10(Math.max(ageImp, 1)),
    Math.log10(p.chains.length),
  ];
  if (!growth) return base;
  const g = clip(p.change_7d === null ? ctx.medChg : p.change_7d, -60, 120);
  return [base[0], base[1], base[2], g, base[3], base[4]];
}

export function ols(X: number[][], y: number[]): number[] {
  const k = X[0].length;
  const a: number[][] = [];
  for (let i = 0; i < k; i++) a.push(new Array<number>(k + 1).fill(0));
  for (let i = 0; i < k; i++) a[i][i] += 1e-8;
  for (let r = 0; r < X.length; r++) {
    const row = X[r];
    for (let i = 0; i < k; i++) {
      for (let j = 0; j < k; j++) a[i][j] += row[i] * row[j];
      a[i][k] += row[i] * y[r];
    }
  }
  for (let col = 0; col < k; col++) {
    let piv = col;
    let best = Math.abs(a[col][col]);
    for (let r = col + 1; r < k; r++) {
      const v = Math.abs(a[r][col]);
      if (v > best) {
        best = v;
        piv = r;
      }
    }
    if (piv !== col) {
      const tmp = a[piv];
      a[piv] = a[col];
      a[col] = tmp;
    }
    if (Math.abs(a[col][col]) < 1e-12) a[col][col] = 1e-12;
    const pv = a[col][col];
    for (let r = 0; r < k; r++) {
      if (r === col) continue;
      const f = a[r][col] / pv;
      if (f === 0) continue;
      for (let j = col; j <= k; j++) a[r][j] -= f * a[col][j];
    }
  }
  const w: number[] = [];
  for (let i = 0; i < k; i++) w.push(a[i][k] / a[i][i]);
  return w;
}

export function fit(train: Proto[], ctx: Ctx, growth: boolean): Fitted {
  const X = train.map((p) => feats(p, ctx, growth));
  const y = train.map((p) => Math.log10(p.mcap_usd as number));
  const w1 = ols(X, y);
  const residByCat = new Map<string, number[]>();
  for (let i = 0; i < train.length; i++) {
    let pred = 0;
    for (let j = 0; j < w1.length; j++) pred += w1[j] * X[i][j];
    const cat = train[i].category;
    let arr = residByCat.get(cat);
    if (arr === undefined) {
      arr = [];
      residByCat.set(cat, arr);
    }
    arr.push(y[i] - pred);
  }
  const offsets: Record<string, number> = {};
  for (const cat of [...residByCat.keys()].sort()) {
    if (!ctx.bigcats.has(cat)) continue;
    const res = residByCat.get(cat) as number[];
    const n = res.length;
    let sum = 0;
    for (const v of res) sum += v;
    offsets[cat] = (sum / n) * (n / (n + 12));
  }
  const y2 = train.map((p, i) => y[i] - (offsets[p.category] ?? 0));
  const weights = ols(X, y2);
  return { weights, offsets, growth };
}

export function predict(p: Proto, model: Fitted, ctx: Ctx): number {
  const f = feats(p, ctx, model.growth);
  let s = model.offsets[p.category] ?? 0;
  for (let j = 0; j < model.weights.length; j++) s += model.weights[j] * f[j];
  return Math.pow(10, s);
}

export function foldOf(slug: string): number {
  const hex = createHash("md5").update(slug, "utf8").digest("hex");
  let acc = 0;
  for (const ch of hex) acc = (acc * 16 + parseInt(ch, 16)) % 5;
  return acc;
}

interface Pair {
  pred: number;
  actual: number;
}

function metrics(pairs: Pair[]): EvalMetrics {
  const ratios = pairs.map((q) => q.pred / q.actual);
  const absLogs = ratios.map((r) => Math.abs(Math.log10(r)));
  const medAbs = median(absLogs);
  let inside = 0;
  for (const r of ratios) {
    if (r >= 0.5 && r <= 2) inside++;
  }
  return {
    n: pairs.length,
    medianRatio: median(ratios),
    medianAbsLog10: medAbs,
    typicalMultiple: Math.pow(10, medAbs),
    within2x: pairs.length === 0 ? 0 : inside / pairs.length,
  };
}

function evaluate(model: Fitted, test: Proto[], ctx: Ctx): EvalMetrics {
  return metrics(
    test.map((p) => ({ pred: predict(p, model, ctx), actual: p.mcap_usd as number }))
  );
}

export interface Validation {
  chosen: {
    heldoutA: EvalMetrics;
    heldoutB: EvalMetrics;
    walkForward: EvalMetrics;
    loo: EvalMetrics;
  };
  growthVariant: {
    heldoutA: EvalMetrics;
    heldoutB: EvalMetrics;
  };
}

export function runValidation(train: Proto[], ctx: Ctx): Validation {
  const testA = train.filter((p) => foldOf(p.slug) === 0);
  const trainA = train.filter((p) => foldOf(p.slug) !== 0);
  const testB = train.filter((p) => foldOf(p.slug) === 2);
  const trainB = train.filter((p) => foldOf(p.slug) !== 2);
  const heldoutA = evaluate(fit(trainA, ctx, false), testA, ctx);
  const heldoutB = evaluate(fit(trainB, ctx, false), testB, ctx);
  const dated = train
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => {
      const la = a.listed_at as string;
      const lb = b.listed_at as string;
      if (la < lb) return -1;
      if (la > lb) return 1;
      if (a.slug < b.slug) return -1;
      if (a.slug > b.slug) return 1;
      return 0;
    });
  const cut = Math.floor(0.7 * dated.length);
  const walkForward = evaluate(fit(dated.slice(0, cut), ctx, false), dated.slice(cut), ctx);
  const pairs: Pair[] = [];
  for (let i = 0; i < train.length; i++) {
    const rest = train.filter((_, j) => j !== i);
    const m = fit(rest, ctx, false);
    pairs.push({ pred: predict(train[i], m, ctx), actual: train[i].mcap_usd as number });
  }
  const loo = metrics(pairs);
  const growthA = evaluate(fit(trainA, ctx, true), testA, ctx);
  const growthB = evaluate(fit(trainB, ctx, true), testB, ctx);
  return {
    chosen: { heldoutA, heldoutB, walkForward, loo },
    growthVariant: { heldoutA: growthA, heldoutB: growthB },
  };
}

export interface PeerRec {
  traded: number;
  total: number;
  share: number;
}

export interface PeerTable {
  byCat: Map<string, { traded: number; total: number }>;
  global: { traded: number; total: number };
}

export function peerTable(snap: Snapshot): PeerTable {
  const byCat = new Map<string, { traded: number; total: number }>();
  let gTraded = 0;
  for (const p of snap.protocols) {
    const traded = p.gecko_id !== null || p.symbol !== null;
    if (traded) gTraded++;
    let rec = byCat.get(p.category);
    if (rec === undefined) {
      rec = { traded: 0, total: 0 };
      byCat.set(p.category, rec);
    }
    rec.total += 1;
    if (traded) rec.traded += 1;
  }
  return { byCat, global: { traded: gTraded, total: snap.protocols.length } };
}

export function peerFor(category: string, table: PeerTable): PeerRec {
  const rec = table.byCat.get(category);
  const use = rec !== undefined && rec.total >= 8 ? rec : table.global;
  return { traded: use.traded, total: use.total, share: use.traded / use.total };
}

const EXCLUDED_CATS = new Set([
  "Bridge",
  "Canonical Bridge",
  "Liquid Staking",
  "Liquid Restaking",
  "Restaked BTC",
  "CEX",
]);
const VERSION_RE = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const DERIV_WORD_RE = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIXES = [
  "Binance",
  "Coinbase",
  "Bybit",
  "Kraken",
  "Bitget",
  "OKX",
  "Bitfinex",
  "Gemini",
];

export function asideReason(p: Proto): string | null {
  if (EXCLUDED_CATS.has(p.category)) return `excluded category: ${p.category}`;
  if (VERSION_RE.test(p.name)) return "versioned product name";
  if (DERIV_WORD_RE.test(p.name)) return "wrapped or staked derivative name";
  for (const pre of EXCHANGE_PREFIXES) {
    if (p.name.startsWith(pre)) return "exchange-branded product";
  }
  return null;
}

export function isEligible(p: Proto): boolean {
  return p.gecko_id === null && p.symbol === null && asideReason(p) === null;
}

export interface Costs {
  setup: number;
  monthly: number;
  weeks: number;
  capital: number;
  total: number;
}

interface Arch {
  setup: number;
  monthly: number;
  weeks: number;
  capital: number;
}

const ARCHETYPES: Record<string, Arch> = {
  Dexs: { setup: 40, monthly: 25, weeks: 6, capital: 500 },
  Lending: { setup: 35, monthly: 15, weeks: 8, capital: 1000 },
  Yield: { setup: 25, monthly: 10, weeks: 8, capital: 500 },
  Derivatives: { setup: 50, monthly: 60, weeks: 6, capital: 1000 },
  "Risk Curators": { setup: 30, monthly: 12, weeks: 8, capital: 750 },
  "Onchain Capital Allocator": { setup: 30, monthly: 12, weeks: 8, capital: 750 },
  CDP: { setup: 35, monthly: 15, weeks: 8, capital: 1000 },
  "Basis Trading": { setup: 45, monthly: 40, weeks: 6, capital: 1500 },
};
const DEFAULT_ARCH: Arch = { setup: 20, monthly: 10, weeks: 6, capital: 250 };

export function costsFor(p: Proto): Costs {
  const a = ARCHETYPES[p.category] ?? DEFAULT_ARCH;
  const setup = a.setup + 8 * Math.min(Math.max(p.chains.length - 1, 0), 5);
  const months = Math.ceil(a.weeks / 4);
  return {
    setup,
    monthly: a.monthly,
    weeks: a.weeks,
    capital: a.capital,
    total: setup + a.monthly * months,
  };
}

export function fmtUsd(n: number): string {
  const s = String(Math.round(Math.abs(n)));
  let out = "";
  for (let i = 0; i < s.length; i++) {
    out += s[i];
    const remaining = s.length - i - 1;
    if (remaining > 0 && remaining % 3 === 0) out += ",";
  }
  return (n < 0 ? "-$" : "$") + out;
}

export function verdictFor(implied: number, peerShare: number): string {
  if (implied >= 25000000 && peerShare >= 0.4) return "FARM FIRST";
  if (implied >= 15000000) return "FARM";
  if (implied >= 6000000) return "WATCH";
  return "SKIP";
}

const ACTIVITY: Record<string, string> = {
  Dexs: "swap between the main pairs and add two-sided liquidity",
  Lending: "supply collateral and run a conservative borrow loop",
  Yield: "deposit into the flagship vaults and compound the yield",
  Derivatives: "trade the main perpetual markets with small, hedged size",
  "Risk Curators": "allocate into the curated vaults and track curator risk scores",
  "Onchain Capital Allocator":
    "allocate into the managed strategies and follow the allocation reports",
  CDP: "open a collateral position and mint against it within safe ratios",
  "Basis Trading": "run delta-neutral basis positions across spot and perpetuals",
};
const DEFAULT_ACTIVITY = "use the core protocol flows end to end";

export function farmSteps(
  p: Proto,
  peer: PeerRec,
  implied: number,
  verdict: string,
  costs: Costs
): string[] {
  const main = p.chains[0] ?? "its main chain";
  const act = ACTIVITY[p.category] ?? DEFAULT_ACTIVITY;
  const tvl = fmtUsd(p.tvl_usd ?? 0);
  const chg =
    p.change_7d === null
      ? "no 7d change reading"
      : `a 7d change of ${p.change_7d.toFixed(1)}%`;
  const months = Math.ceil(costs.weeks / 4);
  return [
    `Prepare a dedicated wallet and bridge funds to ${main}, the main chain of ${p.name} (${p.chains.length} chain${p.chains.length === 1 ? "" : "s"} total, TVL ${tvl}). Budget the one-off setup cost of ${fmtUsd(costs.setup)} and allow 2 days for bridging, approvals and test transactions.`,
    `Start the core activity on ${p.name}: ${act}, with ${fmtUsd(costs.capital)} of working capital on ${main}. With TVL at ${tvl} and ${chg}, keep size small and reversible; allow the first 7 days to learn fees, slippage and the points rules.`,
    `Repeat the activity on a fixed weekly rhythm for ${costs.weeks} weeks (about ${months} months). The recurring budget is ${fmtUsd(costs.monthly)} per month, ${fmtUsd(costs.monthly * months)} of running costs on top of setup, and steady consistency is what most points systems reward.`,
    `Expand to a second chain where ${p.name} is live, or into its governance and points layer, and log progress weekly. The peer record for ${p.category} is ${peer.traded} of ${peer.total} protocols already trading, which frames the launch odds; setup takes about 1 week and stays inside the ${fmtUsd(costs.monthly)} monthly budget.`,
    `Watch for launch signals from ${p.name} (snapshot announcements, claim pages, exchange listings) against an implied value of ${fmtUsd(implied)} and a ${verdict} verdict. Keep records of every step so a claim can be filed within days; monitoring costs $0 extra and runs until launch.`,
  ];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function bootstrapRankRanges(
  train: Proto[],
  ctx: Ctx,
  targets: Proto[],
  rounds: number
): { lo: number; hi: number }[] {
  const rand = mulberry32(20261114);
  const rankLists: number[][] = targets.map(() => []);
  for (let b = 0; b < rounds; b++) {
    const sample: Proto[] = [];
    for (let i = 0; i < train.length; i++) {
      sample.push(train[Math.floor(rand() * train.length)]);
    }
    const m = fit(sample, ctx, false);
    const preds = targets.map((p) => predict(p, m, ctx));
    const order = targets.map((_, i) => i);
    order.sort(
      (x, y) => preds[y] - preds[x] || (targets[x].slug < targets[y].slug ? -1 : 1)
    );
    for (let pos = 0; pos < order.length; pos++) {
      rankLists[order[pos]].push(pos + 1);
    }
  }
  return rankLists.map((list) => {
    const s = list.slice().sort((a, b) => a - b);
    const lo = s[Math.min(s.length - 1, Math.floor(0.1 * s.length))];
    const hi = s[Math.min(s.length - 1, Math.floor(0.9 * s.length))];
    return { lo, hi };
  });
}

export interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  category: string;
  chains: string[];
  tvl_usd: number | null;
  change_7d: number | null;
  ageDays: number | null;
  watchlist: boolean;
  peer: PeerRec;
  terms: {
    intercept: number;
    tvlTerm: number;
    quadTerm: number;
    ageTerm: number;
    chainsTerm: number;
    catOffset: number;
  };
  implied_value_usd: number;
  ev_usd: number;
  net_ev_usd: number;
  rank_lo: number;
  rank_hi: number;
  verdict: string;
  costs: Costs;
  farm_steps: string[];
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string;
  tvl_usd: number | null;
  mcap_usd: number | null;
}

export interface AsideRow {
  slug: string;
  name: string;
  reason: string | null;
}

export interface Board {
  as_of: string;
  floor_usd: number;
  counts: {
    scanned: number;
    traded: number;
    preToken: number;
    boardRows: number;
    setAside: number;
    watchlist: number;
    watchlistCovered: number;
  };
  model: {
    trainedOn: number;
    weights: number[];
    offsets: Record<string, number>;
    medAge: number;
    medChg: number;
    validation: Validation;
  };
  rows: BoardRow[];
  live: LiveRow[];
  setAside: AsideRow[];
}

export function buildBoard(snap: Snapshot): Board {
  const train = trainingPool(snap);
  const ctx = buildCtx(snap, train);
  const model = fit(train, ctx, false);
  const validation = runValidation(train, ctx);
  const table = peerTable(snap);
  const watch = new Set(snap.watchlist);
  const eligible = snap.protocols.filter(isEligible);
  const ranges = bootstrapRankRanges(train, ctx, eligible, 120);
  const rows: BoardRow[] = eligible.map((p, idx) => {
    const peer = peerFor(p.category, table);
    const implied = Math.max(1, Math.round(predict(p, model, ctx)));
    const verdict = verdictFor(implied, peer.share);
    const costs = costsFor(p);
    const age = ageDays(p, snap.as_of);
    const f = feats(p, ctx, false);
    const evShare = (peer.traded + 1) / (peer.total + 2);
    const ev = Math.max(1, Math.round(implied * evShare));
    return {
      slug: p.slug,
      name: p.name,
      rank: 0,
      category: p.category,
      chains: [...p.chains],
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      ageDays: age,
      watchlist: watch.has(p.slug),
      peer,
      terms: {
        intercept: model.weights[0],
        tvlTerm: model.weights[1] * f[1],
        quadTerm: model.weights[2] * f[2],
        ageTerm: model.weights[3] * f[3],
        chainsTerm: model.weights[4] * f[4],
        catOffset: model.offsets[p.category] ?? 0,
      },
      implied_value_usd: implied,
      ev_usd: ev,
      net_ev_usd: ev - costs.total,
      rank_lo: ranges[idx].lo,
      rank_hi: ranges[idx].hi,
      verdict,
      costs,
      farm_steps: farmSteps(p, peer, implied, verdict, costs),
    };
  });
  rows.sort(
    (a, b) =>
      b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : 1)
  );
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });
  const bySlug = (a: { slug: string }, b: { slug: string }): number =>
    a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
  const live: LiveRow[] = snap.protocols
    .filter((p) => p.gecko_id !== null || p.symbol !== null)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
    }))
    .sort(bySlug);
  const setAside: AsideRow[] = snap.protocols
    .filter((p) => p.gecko_id === null && p.symbol === null && !isEligible(p))
    .map((p) => ({ slug: p.slug, name: p.name, reason: asideReason(p) }))
    .sort(bySlug);
  const covered = rows.filter((r) => r.watchlist).length;
  return {
    as_of: snap.as_of,
    floor_usd: snap.floor_usd,
    counts: {
      scanned: snap.protocols.length,
      traded: live.length,
      preToken: snap.protocols.length - live.length,
      boardRows: rows.length,
      setAside: setAside.length,
      watchlist: snap.watchlist.length,
      watchlistCovered: covered,
    },
    model: {
      trainedOn: train.length,
      weights: model.weights,
      offsets: model.offsets,
      medAge: ctx.medAge,
      medChg: ctx.medChg,
      validation,
    },
    rows,
    live,
    setAside,
  };
}
