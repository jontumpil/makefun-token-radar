/**
 * Launch Radar — entry point.
 *
 * Reads a protocol snapshot (a directory containing snapshot.json, or a
 * direct path to one), builds the board with lib/model.ts, self-checks
 * the board's invariants, and writes the publishable artefacts into the
 * output directory: board.json (rows only), data.js (the full board for
 * the dashboard), copies of dashboard/ and screenshots/, and the make.fun
 * dossier. Any self-check failure aborts with a non-zero exit before
 * anything is written, so a broken board can never be published silently.
 *
 * The console summary at the end is the operator's receipt: counts,
 * validation metrics for the chosen model and the rejected growth
 * variant, verdict tallies, and the median / top rows by implied value
 * and by expected value.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBoard } from "./lib/model.ts";
import type { Board, BoardRow, Snapshot } from "./lib/model.ts";
import { buildDossier } from "./vendor/makefun-board.ts";

// Parse --input / --output, defaulting to the harness locations: /input
// for the snapshot and $MAKEFUN_OUTPUT_DIR (or /output) for artefacts.
function parseArgs(argv: string[]): { input: string; output: string } {
  let input = "/input";
  let output = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--input" && i + 1 < argv.length) {
      input = argv[i + 1];
      i++;
    } else if (argv[i] === "--output" && i + 1 < argv.length) {
      output = argv[i + 1];
      i++;
    }
  }
  return { input, output };
}

// Load the snapshot JSON. The input may be the snapshot file itself or a
// directory containing snapshot.json (the harness passes a directory).
function loadSnapshot(input: string): Snapshot {
  const snapshotPath = statSync(input).isDirectory() ? join(input, "snapshot.json") : input;
  return JSON.parse(readFileSync(snapshotPath, "utf8")) as Snapshot;
}

/**
 * Self-check the built board before anything is written. Returns a short
 * description of the first problem found, or null when the board is
 * sound. The checks encode the board's publishing invariants: a sane row
 * count, unique slugs that all come from the snapshot, ranks forming an
 * unbroken 1..n sequence in non-increasing implied value, every
 * watchlist slug present, farm plans of plausible length and step size,
 * positive integer implied values, and not all values identical (the
 * signature of a degenerate fit).
 */
export function boardIssue(board: Board, snap: Snapshot): string | null {
  const rows: BoardRow[] = board.rows;
  if (rows.length < 100 || rows.length > 4000) {
    return `row count ${rows.length} outside 100..4000`;
  }
  const snapSlugs = new Set(snap.protocols.map((p) => p.slug));
  const seenSlugs = new Set<string>();
  for (const row of rows) {
    if (seenSlugs.has(row.slug)) return `duplicate slug ${row.slug}`;
    seenSlugs.add(row.slug);
    if (!snapSlugs.has(row.slug)) return `slug ${row.slug} not in snapshot`;
  }
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].rank !== i + 1) return `rank sequence broken at index ${i}`;
    if (i > 0 && rows[i].implied_value_usd > rows[i - 1].implied_value_usd) {
      return `implied value rises at rank ${rows[i].rank}`;
    }
  }
  const rowSlugs = new Set(rows.map((r) => r.slug));
  for (const slug of snap.watchlist) {
    if (!rowSlugs.has(slug)) return `watchlist slug ${slug} missing from board`;
  }
  for (const row of rows) {
    const rowSteps = row.farm_steps;
    if (!Array.isArray(rowSteps) || rowSteps.length < 3 || rowSteps.length > 12) {
      return `farm_steps count off for ${row.slug}`;
    }
    for (const stepText of rowSteps) {
      const stepLength = stepText.trim().length;
      if (stepLength < 20 || stepLength > 600) return `farm step length ${stepLength} for ${row.slug}`;
    }
    const impliedValue = row.implied_value_usd;
    if (!Number.isInteger(impliedValue) || impliedValue <= 0 || impliedValue > 1e14) {
      return `implied value invalid for ${row.slug}`;
    }
  }
  if (
    rows.length > 0 &&
    rows.every((r) => r.implied_value_usd === rows[0].implied_value_usd)
  ) {
    return "all implied values are identical";
  }
  return null;
}

import type { EvalMetrics } from "./lib/model.ts";

// One validation line for the console summary, formatted to match the
// numbers the dashboard publishes.
function fmtMetric(label: string, metric: EvalMetrics): string {
  return `  ${label}: n=${metric.n} median pred/actual=${metric.medianRatio.toFixed(3)} median |log10 err|=${metric.medianAbsLog10.toFixed(3)} typical multiple=${metric.typicalMultiple.toFixed(2)}x within [0.5, 2]=${(metric.within2x * 100).toFixed(1)}%`;
}

// Median of the board's dollar values, rounded to a whole dollar
// (unlike the model's median, which stays fractional for log-space work).
function medianOf(xs: number[]): number {
  const sortedValues = xs.slice().sort((a, b) => a - b);
  const mid = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) return sortedValues[mid];
  return Math.round((sortedValues[mid - 1] + sortedValues[mid]) / 2);
}

// Build, self-check, write the artefacts, then print the operator's
// receipt. The self-check runs before any file is written: a board that
// fails it exits non-zero and leaves the output directory untouched.
function main(): void {
  const { input, output } = parseArgs(process.argv.slice(2));
  const snapshot = loadSnapshot(input);
  const board = buildBoard(snapshot);
  const selfCheckIssue = boardIssue(board, snapshot);
  if (selfCheckIssue !== null) {
    console.error(`board self-check failed: ${selfCheckIssue}`);
    process.exit(1);
  }
  mkdirSync(output, { recursive: true });
  writeFileSync(
    join(output, "board.json"),
    JSON.stringify({ rows: board.rows }, null, 2) + "\n"
  );
  writeFileSync(
    join(output, "data.js"),
    `window.RADAR = ${JSON.stringify(board, null, 2)};\n`
  );
  const moduleRoot = dirname(fileURLToPath(import.meta.url));
  for (const assetDir of ["dashboard", "screenshots"]) {
    const assetSource = join(moduleRoot, assetDir);
    if (existsSync(assetSource)) cpSync(assetSource, join(output, assetDir), { recursive: true });
  }
  const dossier = buildDossier(output, {
    text_max_bytes: 65536,
    screenshots: { max: 4, max_bytes: 524288 },
    dashboard: { max_files: 400, max_bytes: 4194304 },
  });
  writeFileSync(join(output, "dossier.json"), dossier);

  const boardCounts = board.counts;
  console.log("token-radar board built");
  console.log(`as_of=${board.as_of} floor_usd=${board.floor_usd}`);
  console.log(
    `scanned=${boardCounts.scanned} traded=${boardCounts.traded} pre-token=${boardCounts.preToken} board rows=${boardCounts.boardRows} set aside=${boardCounts.setAside}`
  );
  console.log(`watchlist covered=${boardCounts.watchlistCovered}/${boardCounts.watchlist}`);
  console.log(`model trained on=${board.model.trainedOn} protocols`);
  console.log("validation:");
  const validation = board.model.validation;
  console.log(fmtMetric("held-out A (fold 0)", validation.chosen.heldoutA));
  console.log(fmtMetric("held-out B (fold 2)", validation.chosen.heldoutB));
  console.log(fmtMetric("walk-forward (first 70% by listing date)", validation.chosen.walkForward));
  console.log(fmtMetric("leave-one-out", validation.chosen.loo));
  console.log(fmtMetric("growth variant held-out A", validation.growthVariant.heldoutA));
  console.log(fmtMetric("growth variant held-out B", validation.growthVariant.heldoutB));
  const verdictCounts = new Map<string, number>();
  for (const row of board.rows) {
    verdictCounts.set(row.verdict, (verdictCounts.get(row.verdict) ?? 0) + 1);
  }
  console.log(
    `verdicts: FARM FIRST=${verdictCounts.get("FARM FIRST") ?? 0} FARM=${verdictCounts.get("FARM") ?? 0} WATCH=${verdictCounts.get("WATCH") ?? 0} SKIP=${verdictCounts.get("SKIP") ?? 0}`
  );
  const medImplied = medianOf(board.rows.map((r) => r.implied_value_usd));
  console.log(`median implied=$${medImplied.toLocaleString("en-US")}`);
  const topRow = board.rows[0];
  console.log(
    `top row: #1 ${topRow.slug} implied=$${topRow.implied_value_usd.toLocaleString("en-US")}`
  );
  const medEv = medianOf(board.rows.map((r) => r.ev_usd));
  console.log(`median expected value=$${medEv.toLocaleString("en-US")}`);
  const topEvRow = board.rows.slice().sort((a, b) => b.ev_usd - a.ev_usd)[0];
  console.log(
    `top expected value: ${topEvRow.slug} ev=$${topEvRow.ev_usd.toLocaleString("en-US")} net=$${topEvRow.net_ev_usd.toLocaleString("en-US")} rank range ${topEvRow.rank_lo}-${topEvRow.rank_hi}`
  );
}

main();
