/**
 * Launch Radar — pricing model for pre-token protocols.
 *
 * What this module does
 * ---------------------
 * Given a snapshot of protocols (TVL, chains, age, category, 7d change)
 * it learns, from the protocols that already trade, how those observable
 * features map to market capitalisation, then applies the learned mapping
 * to protocols that have not launched yet. The output is a ranked board:
 * an implied value per candidate, an expected value weighted by how often
 * similar protocols actually launch, a bootstrap rank range, a verdict,
 * and a costed farm plan. main.ts renders that board; everything numeric
 * is decided here.
 *
 * Model shape
 * -----------
 * Ordinary least squares on log10 features (see feats): intercept,
 * log10 TVL, a quadratic size-curve term, log10 age, log10 chain count,
 * plus a per-category offset fitted on the first pass's residuals (see
 * fit). Two choices deserve a note:
 *
 *  - The size-curve term (log10(TVL) - 7.5)^2 exists because the
 *    TVL-to-market-cap relationship bends: mid-sized protocols price
 *    differently from both tails, and a purely linear log-TVL term
 *    cannot express that. It was the only added feature that improved
 *    both held-out folds; cubic terms, 7d-growth features and several
 *    robust-loss variants were tried and rejected by the same gate.
 *  - Category offsets are shrunk by n/(n+12). An earlier +4 shrinkage
 *    let thin categories keep most of their (noisy) mean residual and
 *    held-out fold B exposed the overfit; +12 pulls small categories
 *    toward the shared surface unless they bring real evidence.
 *
 * Validation gates
 * ----------------
 * runValidation reports two hash held-out folds, a walk-forward split by
 * listing date, and leave-one-out. During development a change was only
 * kept if it did not degrade either held-out fold — local improvements on
 * a single fold were treated as hypotheses, not evidence. The growth
 * variant (7d change as a feature) is still fitted and reported on every
 * run precisely so its rejection stays visible in the numbers.
 *
 * Determinism
 * -----------
 * Same snapshot in, byte-identical board out. There is no wall-clock,
 * locale or unseeded randomness anywhere in the pipeline: folds come from
 * an md5 of the slug, the bootstrap uses a fixed-seed PRNG, formatting is
 * hand-rolled instead of locale-dependent, and every sort has a total
 * tie-break. This matters because the board is published — its numbers
 * must be reproducible by anyone who reruns the program.
 */
import { createHash } from "node:crypto";

// ---- Tunable model constants ----------------------------------------------
// Each constant names a number that carries a modelling decision; the doc
// comment on the function that uses it explains the reasoning.
const SIZE_CURVE_CENTRE = 7.5; // log10 TVL at the bend of the size curve
const RIDGE_EPSILON = 1e-8; // diagonal jitter keeping ols() non-singular
const PIVOT_FLOOR = 1e-12; // smallest pivot magnitude ols() will divide by
const OFFSET_SHRINKAGE = 12; // n/(n+12) shrinkage on category offsets
const FOLD_COUNT = 5; // number of hash folds used for held-out splits
const BIG_CATEGORY_MIN = 6; // training rows a category needs for an offset
const PEER_FALLBACK_MIN = 8; // snapshot rows before a category record is trusted
const WALK_FORWARD_CUT = 0.7; // share of dated rows trained on in walk-forward
const BOOTSTRAP_SEED = 20261114; // fixed PRNG seed for the rank-range bootstrap
const FARM_FIRST_MIN_USD = 25000000; // implied value needed for FARM FIRST
const FARM_MIN_USD = 15000000; // implied value needed for FARM
const WATCH_MIN_USD = 6000000; // implied value needed for WATCH
const FARM_FIRST_PEER_GATE = 0.4; // peer launch share FARM FIRST also needs
const EV_SMOOTH_NUM = 1; // Laplace smoothing added to the launched-peer count
const EV_SMOOTH_DEN = 2; // Laplace smoothing added to the total-peer count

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

/**
 * Whole days between a protocol's listing date and the snapshot date, or
 * null when the protocol has no listing date. Dates are compared as UTC
 * calendar days so the result does not depend on the host timezone.
 */
export function ageDays(p: Proto, asOf: string): number | null {
  if (p.listed_at === null) return null;
  return Math.round((utcDay(asOf) - utcDay(p.listed_at)) / DAY_MS);
}

/**
 * Median of a numeric list (0 for an empty list). Works on a sorted copy
 * so callers' arrays are never mutated — several callers reuse their
 * arrays after asking for a median.
 */
export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const sorted = xs.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The training pool: protocols that already trade with both a market cap
 * and a TVL. Both numbers must be present and positive — the model learns
 * log10(mcap) from log10(TVL), and a missing or zero value on either side
 * would make the target or the main feature undefined.
 */
export function trainingPool(snap: Snapshot): Proto[] {
  return snap.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd !== null && p.tvl_usd > 0
  );
}

/**
 * Shared context derived from the training pool: the snapshot date, the
 * median age and median 7d change (used to impute missing values in
 * feats), and the set of "big" categories — those with at least 6
 * training protocols — which are the only ones allowed a fitted offset
 * in fit(). Below that count a category's mean residual is too noisy to
 * trust even after shrinkage.
 */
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
  for (const [cat, catCount] of counts) {
    if (catCount >= BIG_CATEGORY_MIN) bigcats.add(cat);
  }
  return { asOf: snap.as_of, medAge: median(ages), medChg: median(chgs), bigcats };
}

function clip(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

/**
 * Feature vector for one protocol, in log10 space.
 *
 * The terms are: intercept, log10 TVL, a quadratic size-curve term,
 * log10 age in days, and log10 chain count. The size-curve term is
 * (log10(TVL) - 7.5)^2: the relationship between TVL and eventual market
 * cap is not monotone in log space — mid-sized protocols (near the 7.5
 * centre, roughly $30M TVL) systematically price differently from both
 * the long tail and the giants, and a single linear TVL term cannot bend
 * to capture that. The quadratic was the one added feature that improved
 * BOTH held-out folds; a cubic term and 7d-growth features did not.
 *
 * Missing age is imputed with the training median rather than dropped:
 * unlisted protocols often lack a listing date, and dropping them would
 * bias the board toward older, already-documented projects. When the
 * growth variant is enabled, the raw 7d change (clipped to [-60, 120] so
 * one manipulated week cannot dominate) is inserted ahead of the age and
 * chain terms — the variant exists only so validation can show it loses.
 */
export function feats(p: Proto, ctx: Ctx, growth: boolean): number[] {
  const age = ageDays(p, ctx.asOf);
  const ageImputed = age === null ? ctx.medAge : age;
  const logTvl = Math.log10(p.tvl_usd as number);
  const sizeDeviation = logTvl - SIZE_CURVE_CENTRE;
  const sizeCurve = sizeDeviation * sizeDeviation;
  const base = [
    1,
    logTvl,
    sizeCurve,
    Math.log10(Math.max(ageImputed, 1)),
    Math.log10(p.chains.length),
  ];
  if (!growth) return base;
  const growthTerm = clip(p.change_7d === null ? ctx.medChg : p.change_7d, -60, 120);
  return [base[0], base[1], base[2], growthTerm, base[3], base[4]];
}

/**
 * Solve the normal equations (X^T X) w = X^T y by Gauss-Jordan elimination
 * with partial pivoting, returning the weight vector directly.
 *
 * Why Gauss-Jordan rather than back-substitution: the feature count is
 * tiny (5-6), so the full reduction costs nothing, and reading the
 * solution off the diagonal keeps the code branch-free. Partial pivoting
 * (swapping the largest-magnitude candidate into the pivot row) guards
 * against a near-zero pivot when two features are almost collinear — e.g.
 * log TVL and its quadratic size term move together for most protocols.
 *
 * A 1e-8 ridge is added to the diagonal before accumulation. The design
 * matrix is well scaled (log features), so the ridge is far too small to
 * move the fit, but it guarantees the system stays non-singular even if a
 * training fold happens to contain a degenerate feature combination. If a
 * pivot still lands below 1e-12 in magnitude it is clamped to 1e-12 so
 * the elimination divides by a finite, non-zero number instead of
 * producing NaN weights.
 */
export function ols(design: number[][], targets: number[]): number[] {
  const featureCount = design[0].length;
  const normal: number[][] = [];
  for (let i = 0; i < featureCount; i++) normal.push(new Array<number>(featureCount + 1).fill(0));
  for (let i = 0; i < featureCount; i++) normal[i][i] += RIDGE_EPSILON;
  for (let r = 0; r < design.length; r++) {
    const sampleRow = design[r];
    for (let i = 0; i < featureCount; i++) {
      for (let j = 0; j < featureCount; j++) normal[i][j] += sampleRow[i] * sampleRow[j];
      normal[i][featureCount] += sampleRow[i] * targets[r];
    }
  }
  for (let col = 0; col < featureCount; col++) {
    let pivotRow = col;
    let bestPivotAbs = Math.abs(normal[col][col]);
    for (let r = col + 1; r < featureCount; r++) {
      const candidateAbs = Math.abs(normal[r][col]);
      if (candidateAbs > bestPivotAbs) {
        bestPivotAbs = candidateAbs;
        pivotRow = r;
      }
    }
    if (pivotRow !== col) {
      const swapRow = normal[pivotRow];
      normal[pivotRow] = normal[col];
      normal[col] = swapRow;
    }
    if (Math.abs(normal[col][col]) < PIVOT_FLOOR) normal[col][col] = PIVOT_FLOOR;
    const pivotValue = normal[col][col];
    for (let r = 0; r < featureCount; r++) {
      if (r === col) continue;
      const factor = normal[r][col] / pivotValue;
      if (factor === 0) continue;
      for (let j = col; j <= featureCount; j++) normal[r][j] -= factor * normal[col][j];
    }
  }
  const weights: number[] = [];
  for (let i = 0; i < featureCount; i++) weights.push(normal[i][featureCount] / normal[i][i]);
  return weights;
}

/**
 * Fit the pricing model in two stages.
 *
 * Stage one fits the shared weights on all training rows. Stage two looks
 * at the residuals grouped by category: some categories (e.g. lending vs.
 * DEXs) sit systematically above or below the shared surface, and a
 * per-category offset captures that level shift. Offsets are fitted on
 * residuals — not jointly with the weights — so the shared surface is
 * estimated first and the offsets only explain what is left over; a joint
 * fit would let big categories drag the shared weights toward themselves.
 *
 * Each offset is the category's mean residual shrunk by n/(n+12): with
 * few protocols in a category the mean residual is mostly noise, so the
 * shrinkage pulls small categories toward zero offset. The +12 constant
 * was strengthened from an earlier +4 after held-out fold B showed the
 * weaker shrinkage overfitting thin categories. Only categories with at
 * least 6 training protocols (ctx.bigcats) earn an offset at all.
 *
 * Finally the weights are refitted against targets with the offsets
 * subtracted, so predictions add the offset back exactly once.
 */
export function fit(train: Proto[], ctx: Ctx, growth: boolean): Fitted {
  const design = train.map((p) => feats(p, ctx, growth));
  const targets = train.map((p) => Math.log10(p.mcap_usd as number));
  const firstPassWeights = ols(design, targets);
  const residByCat = new Map<string, number[]>();
  for (let i = 0; i < train.length; i++) {
    let predLog = 0;
    for (let j = 0; j < firstPassWeights.length; j++) predLog += firstPassWeights[j] * design[i][j];
    const cat = train[i].category;
    let catResids = residByCat.get(cat);
    if (catResids === undefined) {
      catResids = [];
      residByCat.set(cat, catResids);
    }
    catResids.push(targets[i] - predLog);
  }
  const offsets: Record<string, number> = {};
  for (const cat of [...residByCat.keys()].sort()) {
    if (!ctx.bigcats.has(cat)) continue;
    const catResiduals = residByCat.get(cat) as number[];
    const n = catResiduals.length;
    let residSum = 0;
    for (const residValue of catResiduals) residSum += residValue;
    offsets[cat] = (residSum / n) * (n / (n + OFFSET_SHRINKAGE));
  }
  const adjustedTargets = train.map((p, i) => targets[i] - (offsets[p.category] ?? 0));
  const weights = ols(design, adjustedTargets);
  return { weights, offsets, growth };
}

/**
 * Predict a protocol's eventual market cap: evaluate the feature vector
 * against the fitted weights, add the category offset (zero for categories
 * that never earned one), and map back out of log10 space.
 */
export function predict(p: Proto, model: Fitted, ctx: Ctx): number {
  const featureVec = feats(p, ctx, model.growth);
  let logPrediction = model.offsets[p.category] ?? 0;
  for (let j = 0; j < model.weights.length; j++) logPrediction += model.weights[j] * featureVec[j];
  return Math.pow(10, logPrediction);
}

/**
 * Deterministic held-out fold for a slug: md5 of the slug, folded base-16
 * into one of 5 buckets.
 *
 * A hash-based split is used instead of a random shuffle so the folds are
 * stable across runs, machines and Node versions — the same protocol
 * lands in the same fold forever, which makes validation numbers
 * comparable between revisions of the model. md5 is used purely as a
 * well-distributed string hash here, not for any security purpose. The
 * accumulator reduces mod 5 digit by digit, so the result is the hash
 * value mod 5 without ever materialising a big integer.
 */
export function foldOf(slug: string): number {
  const hex = createHash("md5").update(slug, "utf8").digest("hex");
  let foldAcc = 0;
  for (const hexChar of hex) foldAcc = (foldAcc * 16 + parseInt(hexChar, 16)) % FOLD_COUNT;
  return foldAcc;
}

interface Pair {
  pred: number;
  actual: number;
}

// Aggregate prediction quality over (predicted, actual) pairs. The
// headline number is the median absolute log10 error: it is robust to the
// handful of protocols whose outcomes are extreme multiples, and
// 10^median is the "typical multiple" a reader can intuit (2.9x means the
// typical prediction lands within a factor of about three).
function metrics(pairs: Pair[]): EvalMetrics {
  const ratios = pairs.map((pair) => pair.pred / pair.actual);
  const absLogs = ratios.map((ratio) => Math.abs(Math.log10(ratio)));
  const medAbs = median(absLogs);
  let withinCount = 0;
  for (const ratio of ratios) {
    if (ratio >= 0.5 && ratio <= 2) withinCount++;
  }
  return {
    n: pairs.length,
    medianRatio: median(ratios),
    medianAbsLog10: medAbs,
    typicalMultiple: Math.pow(10, medAbs),
    within2x: pairs.length === 0 ? 0 : withinCount / pairs.length,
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

/**
 * Run the full validation battery for the chosen feature set, plus the
 * growth variant on the two held-out folds.
 *
 * Four views of generalisation, because each catches a different failure:
 *  - held-out A (fold 0) and held-out B (fold 2): two independent hash
 *    folds; a modelling choice is only accepted if it does not degrade
 *    either fold (the dual-fold gate that rejected ridge regression,
 *    Huber losses and the growth features during development).
 *  - walk-forward: train on the first 70% of protocols by listing date,
 *    test on the newest 30% — checks the model is not just memorising
 *    one era of the market.
 *  - leave-one-out: the most expensive and least forgiving view.
 *
 * The growth variant is evaluated alongside so the board can report, with
 * numbers, why the 7d-change feature was rejected rather than assert it.
 */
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
  const walkCutIndex = Math.floor(WALK_FORWARD_CUT * dated.length);
  const walkForward = evaluate(fit(dated.slice(0, walkCutIndex), ctx, false), dated.slice(walkCutIndex), ctx);
  const pairs: Pair[] = [];
  for (let i = 0; i < train.length; i++) {
    const restTrain = train.filter((_, j) => j !== i);
    const looModel = fit(restTrain, ctx, false);
    pairs.push({ pred: predict(train[i], looModel, ctx), actual: train[i].mcap_usd as number });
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

/**
 * Count, per category and globally, how many snapshot protocols already
 * trade (have a Gecko id or an exchange symbol) out of the total. This is
 * the empirical launch record the board shows next to every row: of the
 * protocols like this one, how many ever made it to market.
 */
export function peerTable(snap: Snapshot): PeerTable {
  const byCat = new Map<string, { traded: number; total: number }>();
  let globalTraded = 0;
  for (const p of snap.protocols) {
    const isTraded = p.gecko_id !== null || p.symbol !== null;
    if (isTraded) globalTraded++;
    let catRecord = byCat.get(p.category);
    if (catRecord === undefined) {
      catRecord = { traded: 0, total: 0 };
      byCat.set(p.category, catRecord);
    }
    catRecord.total += 1;
    if (isTraded) catRecord.traded += 1;
  }
  return { byCat, global: { traded: globalTraded, total: snap.protocols.length } };
}

/**
 * The peer record to quote for one category. Categories with fewer than
 * 8 protocols in the snapshot fall back to the global record: a share
 * like "1 of 3 launched" is noise dressed as a statistic, and gating a
 * FARM FIRST verdict on it would let tiny categories manufacture
 * confidence. The global record is the honest prior when the local one
 * is too thin to mean anything.
 */
export function peerFor(category: string, table: PeerTable): PeerRec {
  const catRecord = table.byCat.get(category);
  const chosenRecord = catRecord !== undefined && catRecord.total >= PEER_FALLBACK_MIN ? catRecord : table.global;
  return { traded: chosenRecord.traded, total: chosenRecord.total, share: chosenRecord.traded / chosenRecord.total };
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

/**
 * Why a pre-token protocol is set aside instead of ranked, or null if it
 * belongs on the board. Each exclusion protects the board from a class of
 * false candidate:
 *  - bridge / staking / restaking / CEX categories are infrastructure or
 *    custodial wrappers whose "launch" is not an investable token event;
 *  - versioned names (a trailing "V2" or "1.5") are usually the next
 *    deployment of a protocol that already has a token;
 *  - wrapped/staked names are derivatives of an asset that already
 *    trades;
 *  - exchange-branded names are venue products, not independent
 *    launches.
 * The reason strings are part of the published output and are shown to
 * readers verbatim, so they stay short and factual.
 */
export function asideReason(p: Proto): string | null {
  if (EXCLUDED_CATS.has(p.category)) return `excluded category: ${p.category}`;
  if (VERSION_RE.test(p.name)) return "versioned product name";
  if (DERIV_WORD_RE.test(p.name)) return "wrapped or staked derivative name";
  for (const pre of EXCHANGE_PREFIXES) {
    if (p.name.startsWith(pre)) return "exchange-branded product";
  }
  return null;
}

/**
 * A protocol belongs on the board when it has not launched yet (no Gecko
 * id, no exchange symbol) and no set-aside reason applies.
 */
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

/**
 * Estimated cost of farming one protocol until launch, from a
 * per-category archetype: wallet setup, monthly running cost, programme
 * length in weeks, and suggested working capital. These are planning
 * estimates, not quotes — they exist so the board can rank by value net
 * of the cost of pursuing it. Each extra chain beyond the first adds $8
 * of setup (extra bridging and approvals), capped at five extra chains
 * so a 20-chain protocol is not priced as twenty setups. Total cost is
 * setup plus the monthly cost over the programme length rounded up to
 * whole months.
 */
export function costsFor(p: Proto): Costs {
  const archetype = ARCHETYPES[p.category] ?? DEFAULT_ARCH;
  const setup = archetype.setup + 8 * Math.min(Math.max(p.chains.length - 1, 0), 5);
  const months = Math.ceil(archetype.weeks / 4);
  return {
    setup,
    monthly: archetype.monthly,
    weeks: archetype.weeks,
    capital: archetype.capital,
    total: setup + archetype.monthly * months,
  };
}

/**
 * Format a USD amount with thousands separators, rounding to whole
 * dollars. Implemented by hand (instead of toLocaleString) so the output
 * is byte-identical on every machine regardless of the runtime's ICU /
 * locale data — the board's numbers must not change with the host.
 */
export function fmtUsd(n: number): string {
  const digits = String(Math.round(Math.abs(n)));
  let grouped = "";
  for (let i = 0; i < digits.length; i++) {
    grouped += digits[i];
    const remaining = digits.length - i - 1;
    if (remaining > 0 && remaining % 3 === 0) grouped += ",";
  }
  return (n < 0 ? "-$" : "$") + grouped;
}

/**
 * Turn an implied value and the category's launch record into an action
 * verdict. The bands are absolute dollar thresholds so a verdict means
 * the same thing on every snapshot: FARM FIRST ($25M+) additionally
 * requires that at least 40% of the category's peers actually launched —
 * a huge implied value in a category where nothing ever launches is a
 * modelling artefact, not an opportunity. FARM starts at $15M, WATCH at
 * $6M, and everything below is SKIP.
 */
export function verdictFor(implied: number, peerShare: number): string {
  if (implied >= FARM_FIRST_MIN_USD && peerShare >= FARM_FIRST_PEER_GATE) return "FARM FIRST";
  if (implied >= FARM_MIN_USD) return "FARM";
  if (implied >= WATCH_MIN_USD) return "WATCH";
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

/**
 * The five-step farm plan shown for every board row. The steps are
 * generated from the row's own numbers (main chain, TVL, 7d change, cost
 * archetype, peer record, implied value and verdict) so the plan a reader
 * sees is specific to that protocol rather than boilerplate; the wording
 * itself is part of the published output.
 */
export function farmSteps(
  p: Proto,
  peer: PeerRec,
  implied: number,
  verdict: string,
  costs: Costs
): string[] {
  const mainChain = p.chains[0] ?? "its main chain";
  const activity = ACTIVITY[p.category] ?? DEFAULT_ACTIVITY;
  const tvlText = fmtUsd(p.tvl_usd ?? 0);
  const chgText =
    p.change_7d === null
      ? "no 7d change reading"
      : `a 7d change of ${p.change_7d.toFixed(1)}%`;
  const months = Math.ceil(costs.weeks / 4);
  return [
    `Prepare a dedicated wallet and bridge funds to ${mainChain}, the main chain of ${p.name} (${p.chains.length} chain${p.chains.length === 1 ? "" : "s"} total, TVL ${tvlText}). Budget the one-off setup cost of ${fmtUsd(costs.setup)} and allow 2 days for bridging, approvals and test transactions.`,
    `Start the core activity on ${p.name}: ${activity}, with ${fmtUsd(costs.capital)} of working capital on ${mainChain}. With TVL at ${tvlText} and ${chgText}, keep size small and reversible; allow the first 7 days to learn fees, slippage and the points rules.`,
    `Repeat the activity on a fixed weekly rhythm for ${costs.weeks} weeks (about ${months} months). The recurring budget is ${fmtUsd(costs.monthly)} per month, ${fmtUsd(costs.monthly * months)} of running costs on top of setup, and steady consistency is what most points systems reward.`,
    `Expand to a second chain where ${p.name} is live, or into its governance and points layer, and log progress weekly. The peer record for ${p.category} is ${peer.traded} of ${peer.total} protocols already trading, which frames the launch odds; setup takes about 1 week and stays inside the ${fmtUsd(costs.monthly)} monthly budget.`,
    `Watch for launch signals from ${p.name} (snapshot announcements, claim pages, exchange listings) against an implied value of ${fmtUsd(implied)} and a ${verdict} verdict. Keep records of every step so a claim can be filed within days; monitoring costs $0 extra and runs until launch.`,
  ];
}

// mulberry32: a tiny deterministic PRNG. A fixed seed makes the
// bootstrap below reproducible byte-for-byte — rank ranges must not
// drift between runs of the same snapshot, or the published board would
// change without any input changing.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let scrambled = state;
    scrambled = Math.imul(scrambled ^ (scrambled >>> 15), scrambled | 1);
    scrambled ^= scrambled + Math.imul(scrambled ^ (scrambled >>> 7), scrambled | 61);
    return ((scrambled ^ (scrambled >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Bootstrap rank ranges for the board rows. The model is refitted on
 * `rounds` resamples (with replacement) of the training pool, every
 * target is re-predicted and re-ranked under each refit, and each target
 * keeps the 10th–90th percentile band of the ranks it landed in.
 *
 * A point rank pretends the fit is exact; the band shows how much of a
 * row's position is signal and how much is fitting noise. Resampling
 * uses the fixed-seed mulberry32 above so the bands are deterministic:
 * same snapshot in, same ranges out. Ties in a refit's ranking are
 * broken by slug so the ordering is total and stable.
 */
export function bootstrapRankRanges(
  train: Proto[],
  ctx: Ctx,
  targets: Proto[],
  rounds: number
): { lo: number; hi: number }[] {
  const nextRandom = mulberry32(BOOTSTRAP_SEED);
  const rankLists: number[][] = targets.map(() => []);
  for (let b = 0; b < rounds; b++) {
    const sample: Proto[] = [];
    for (let i = 0; i < train.length; i++) {
      sample.push(train[Math.floor(nextRandom() * train.length)]);
    }
    const bootModel = fit(sample, ctx, false);
    const bootPreds = targets.map((p) => predict(p, bootModel, ctx));
    const order = targets.map((_, i) => i);
    order.sort(
      (x, y) => bootPreds[y] - bootPreds[x] || (targets[x].slug < targets[y].slug ? -1 : 1)
    );
    for (let pos = 0; pos < order.length; pos++) {
      rankLists[order[pos]].push(pos + 1);
    }
  }
  return rankLists.map((ranks) => {
    const sortedRanks = ranks.slice().sort((a, b) => a - b);
    const loRank = sortedRanks[Math.min(sortedRanks.length - 1, Math.floor(0.1 * sortedRanks.length))];
    const hiRank = sortedRanks[Math.min(sortedRanks.length - 1, Math.floor(0.9 * sortedRanks.length))];
    return { lo: loRank, hi: hiRank };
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

/**
 * Assemble the full board from a snapshot: fit the model on the training
 * pool, validate it, build the peer table, then score every eligible
 * pre-token protocol.
 *
 * Each row carries the model's implied value, an expected value (implied
 * value weighted by the category's Laplace-smoothed launch share,
 * (traded + 1) / (total + 2) — the smoothing keeps a category with zero
 * launches from zeroing a row's EV, and a category with two launches
 * from claiming certainty), the EV net of farm-plan cost, the bootstrap
 * rank range, and the verdict. Rows are ranked by implied value with
 * slug as the tie-break so the ordering is total and deterministic.
 * Protocols that already trade are listed separately as the live
 * reference set, and ineligible pre-token protocols are listed with
 * their set-aside reason, so every scanned protocol is accounted for
 * exactly once.
 */
export function buildBoard(snap: Snapshot): Board {
  const train = trainingPool(snap);
  const ctx = buildCtx(snap, train);
  const model = fit(train, ctx, false);
  const validation = runValidation(train, ctx);
  const table = peerTable(snap);
  const watch = new Set(snap.watchlist);
  const eligible = snap.protocols.filter(isEligible);
  const ranges = bootstrapRankRanges(train, ctx, eligible, 120);
  const rows: BoardRow[] = eligible.map((p, rowIndex) => {
    const peerRecord = peerFor(p.category, table);
    const implied = Math.max(1, Math.round(predict(p, model, ctx)));
    const verdict = verdictFor(implied, peerRecord.share);
    const costs = costsFor(p);
    const age = ageDays(p, snap.as_of);
    const featureVec = feats(p, ctx, false);
    const evShare = (peerRecord.traded + EV_SMOOTH_NUM) / (peerRecord.total + EV_SMOOTH_DEN);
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
      peer: peerRecord,
      terms: {
        intercept: model.weights[0],
        tvlTerm: model.weights[1] * featureVec[1],
        quadTerm: model.weights[2] * featureVec[2],
        ageTerm: model.weights[3] * featureVec[3],
        chainsTerm: model.weights[4] * featureVec[4],
        catOffset: model.offsets[p.category] ?? 0,
      },
      implied_value_usd: implied,
      ev_usd: ev,
      net_ev_usd: ev - costs.total,
      rank_lo: ranges[rowIndex].lo,
      rank_hi: ranges[rowIndex].hi,
      verdict,
      costs,
      farm_steps: farmSteps(p, peerRecord, implied, verdict, costs),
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
