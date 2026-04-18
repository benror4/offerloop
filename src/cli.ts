#!/usr/bin/env node
/**
 * offerloop — agentic job-apply pipeline CLI.
 *
 * Usage:
 *   offerloop prep <url>                     Prep one application.
 *   offerloop prep <url1> <url2> <url3> ...  Batch prep.
 *   offerloop prep --from urls.txt           Batch prep from a newline-delimited file.
 *
 * Flags:
 *   --company <name>       Company hint (single-URL only; ignored in batch)
 *   --role <title>         Role hint   (single-URL only; ignored in batch)
 *   --extra <text>         Extra context for the cover letter
 *   --force                Regenerate even if this URL was already prepped
 *   --concurrency <n>      Parallel workers in batch mode (default 2)
 *   --from <file>          Read URLs from a newline-delimited file
 */
import { readFileSync } from "node:fs";
import { runPrep, runPrepBatch } from "./prep.js";

function usage(): never {
  console.error(`offerloop — agentic job-apply pipeline

Single:
  offerloop prep <url>                   Scrape, tailor, write a pack under ./applications/<slug>/
    --company <name>                     Company hint (single-URL only)
    --role <title>                       Role hint (single-URL only)
    --extra <text>                       Extra context for the cover letter
    --force                              Regenerate even if this URL was prepped before

Batch:
  offerloop prep <url1> <url2> ...       Multiple URLs in one invocation
  offerloop prep --from urls.txt         Read newline-delimited URLs from a file
    --concurrency <n>                    Parallel workers (default 2)
    --force                              Applies to every URL in the batch

Environment:
  OPENAI_API_KEY               Required. API key for the tailoring model.
  OFFERLOOP_PROFILE            Override profile dir (default ./profile/)
  OFFERLOOP_OUT                Override output dir (default ./applications/)
  OFFERLOOP_MODEL              Override tailoring model (default gpt-4o-mini)
`);
  process.exit(1);
}

function parseArgs(rest: string[]): { urls: string[]; flags: Record<string, string | boolean> } {
  const urls: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      urls.push(a);
    }
  }
  return { urls, flags };
}

function loadUrlsFromFile(path: string): string[] {
  const raw = readFileSync(path, "utf8");
  return raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith("#"));
}

function fmtSingle(label: string, result: Awaited<ReturnType<typeof runPrep>>) {
  const lines = [
    "",
    label,
    `  company: ${result.company}`,
    `  role:    ${result.role}`,
    result.location ? `  location: ${result.location}` : "",
    result.fitScore !== null ? `  fit:     ${result.fitScore}/100 — ${result.fitReasoning ?? ""}` : "",
    result.atsHint && result.atsHint !== "unknown" ? `  ats:     ${result.atsHint}` : "",
    result.redFlags.length > 0 ? `  flags:   ${result.redFlags.join("; ")}` : "",
    result.skipReason ? `  skip:    ${result.skipReason}` : "",
    "",
    `  dir:     ${result.artifacts.dir}`,
    `  resume:  ${result.artifacts.resume}${result.artifacts.resumePdf ? " (+ pdf)" : ""}`,
    `  cover:   ${result.artifacts.cover}${result.artifacts.coverPdf ? " (+ pdf)" : ""}`,
    `  answers: ${result.artifacts.answers}`,
    "",
  ].filter(Boolean);
  console.log(lines.join("\n"));
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  if (cmd !== "prep") usage();

  const { urls: urlArgs, flags } = parseArgs(rest);
  const urls = [...urlArgs];
  if (typeof flags.from === "string") urls.push(...loadUrlsFromFile(flags.from));
  const validUrls = urls.filter(u => /^https?:\/\//.test(u));
  const invalid = urls.filter(u => !/^https?:\/\//.test(u));
  if (invalid.length > 0) {
    console.error(`✗ skipping non-http(s) inputs: ${invalid.join(", ")}`);
  }
  if (validUrls.length === 0) {
    console.error("prep requires at least one http(s) URL\n");
    usage();
  }

  const commonOpts = {
    company: typeof flags.company === "string" ? flags.company : undefined,
    role: typeof flags.role === "string" ? flags.role : undefined,
    extra: typeof flags.extra === "string" ? flags.extra : undefined,
    force: flags.force === true,
  };

  // Single-URL path keeps the concise per-app output and respects company/role hints.
  if (validUrls.length === 1) {
    try {
      const result = await runPrep({ url: validUrls[0], ...commonOpts });
      fmtSingle(result.deduped ? `✓ already prepped (${result.status})` : `✓ prepped (${result.status})`, result);
    } catch (err) {
      console.error(`✗ ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
    return;
  }

  // Batch path: bounded concurrency, live progress, keep going on errors.
  const concurrency = Number.parseInt(String(flags.concurrency ?? ""), 10) || 2;
  if (commonOpts.company || commonOpts.role) {
    console.error("note: --company and --role are ignored in batch mode (per-URL hints don't fan out cleanly)");
  }
  console.log(`queued ${validUrls.length} URLs · concurrency=${concurrency}`);

  const outcomes = await runPrepBatch(validUrls, {
    extra: commonOpts.extra,
    force: commonOpts.force,
    concurrency,
    onProgress: (ev) => {
      const tag = `[${ev.index + 1}/${ev.total}]`;
      if (ev.type === "start") console.log(`${tag} → ${ev.url}`);
      else if (ev.type === "done") {
        const r = ev.result;
        const fit = r.fitScore !== null ? ` · fit ${r.fitScore}` : "";
        const status = r.deduped ? "deduped" : r.status;
        console.log(`${tag} ✓ ${r.company} — ${r.role} (${status}${fit})`);
      } else {
        console.log(`${tag} ✗ ${ev.error}`);
      }
    },
  });

  const ok = outcomes.filter(o => o.ok).length;
  const failed = outcomes.length - ok;
  console.log("");
  console.log(`done · ${ok} ok · ${failed} failed`);
  if (failed > 0) {
    console.log("");
    console.log("failures:");
    for (const o of outcomes) {
      if (!o.ok) console.log(`  ${o.url}\n    ${o.error}`);
    }
    process.exit(failed === outcomes.length ? 1 : 0);
  }
}

main().catch(err => {
  console.error(`✗ ${err instanceof Error ? err.stack || err.message : err}`);
  process.exit(1);
});
