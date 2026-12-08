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

function loadSnapshot(input: string): Snapshot {
  const path = statSync(input).isDirectory() ? join(input, "snapshot.json") : input;
  return JSON.parse(readFileSync(path, "utf8")) as Snapshot;
}

export function boardIssue(board: Board, snap: Snapshot): string | null {
  const rows: BoardRow[] = board.rows;
  if (rows.length < 100 || rows.length > 4000) {
    return `row count ${rows.length} outside 100..4000`;
  }
  const snapSlugs = new Set(snap.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.slug)) return `duplicate slug ${row.slug}`;
    seen.add(row.slug);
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
    const steps = row.farm_steps;
    if (!Array.isArray(steps) || steps.length < 3 || steps.length > 12) {
      return `farm_steps count off for ${row.slug}`;
    }
    for (const step of steps) {
      const len = step.trim().length;
      if (len < 20 || len > 600) return `farm step length ${len} for ${row.slug}`;
    }
    const v = row.implied_value_usd;
    if (!Number.isInteger(v) || v <= 0 || v > 1e14) {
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

function fmtMetric(label: string, m: EvalMetrics): string {
  return `  ${label}: n=${m.n} median pred/actual=${m.medianRatio.toFixed(3)} median |log10 err|=${m.medianAbsLog10.toFixed(3)} typical multiple=${m.typicalMultiple.toFixed(2)}x within [0.5, 2]=${(m.within2x * 100).toFixed(1)}%`;
}

function medianOf(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  if (s.length % 2 === 1) return s[mid];
  return Math.round((s[mid - 1] + s[mid]) / 2);
}

function main(): void {
  const { input, output } = parseArgs(process.argv.slice(2));
  const snap = loadSnapshot(input);
  const board = buildBoard(snap);
  const issue = boardIssue(board, snap);
  if (issue !== null) {
    console.error(`board self-check failed: ${issue}`);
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
  const root = dirname(fileURLToPath(import.meta.url));
  for (const dir of ["dashboard", "screenshots"]) {
    const src = join(root, dir);
    if (existsSync(src)) cpSync(src, join(output, dir), { recursive: true });
  }
  const dossier = buildDossier(output, {
    text_max_bytes: 65536,
    screenshots: { max: 4, max_bytes: 524288 },
    dashboard: { max_files: 400, max_bytes: 4194304 },
  });
  writeFileSync(join(output, "dossier.json"), dossier);

  const c = board.counts;
  console.log("token-radar board built");
  console.log(`as_of=${board.as_of} floor_usd=${board.floor_usd}`);
  console.log(
    `scanned=${c.scanned} traded=${c.traded} pre-token=${c.preToken} board rows=${c.boardRows} set aside=${c.setAside}`
  );
  console.log(`watchlist covered=${c.watchlistCovered}/${c.watchlist}`);
  console.log(`model trained on=${board.model.trainedOn} protocols`);
  console.log("validation:");
  const v = board.model.validation;
  console.log(fmtMetric("held-out A (fold 0)", v.chosen.heldoutA));
  console.log(fmtMetric("held-out B (fold 2)", v.chosen.heldoutB));
  console.log(fmtMetric("walk-forward (first 70% by listing date)", v.chosen.walkForward));
  console.log(fmtMetric("leave-one-out", v.chosen.loo));
  console.log(fmtMetric("growth variant held-out A", v.growthVariant.heldoutA));
  console.log(fmtMetric("growth variant held-out B", v.growthVariant.heldoutB));
  const counts = new Map<string, number>();
  for (const row of board.rows) {
    counts.set(row.verdict, (counts.get(row.verdict) ?? 0) + 1);
  }
  console.log(
    `verdicts: FARM FIRST=${counts.get("FARM FIRST") ?? 0} FARM=${counts.get("FARM") ?? 0} WATCH=${counts.get("WATCH") ?? 0} SKIP=${counts.get("SKIP") ?? 0}`
  );
  const medImplied = medianOf(board.rows.map((r) => r.implied_value_usd));
  console.log(`median implied=$${medImplied.toLocaleString("en-US")}`);
  const top = board.rows[0];
  console.log(
    `top row: #1 ${top.slug} implied=$${top.implied_value_usd.toLocaleString("en-US")}`
  );
  const medEv = medianOf(board.rows.map((r) => r.ev_usd));
  console.log(`median expected value=$${medEv.toLocaleString("en-US")}`);
  const topEv = board.rows.slice().sort((a, b) => b.ev_usd - a.ev_usd)[0];
  console.log(
    `top expected value: ${topEv.slug} ev=$${topEv.ev_usd.toLocaleString("en-US")} net=$${topEv.net_ev_usd.toLocaleString("en-US")} rank range ${topEv.rank_lo}-${topEv.rank_hi}`
  );
}

main();
