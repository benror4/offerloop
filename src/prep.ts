/**
 * offerloop — prep the artifacts for a single job application.
 *
 * Given a posting URL, this module:
 *   1. Scrapes the posting (Jina reader, Playwright fallback for SPAs).
 *   2. Loads the operator's master profile from ./profile/.
 *   3. Calls OpenAI to produce a tailored resume, cover letter, and a
 *      stock-answer pack for the common ATS fields.
 *   4. Writes every artifact under ./applications/<slug>/.
 *
 * Output is a PrepResult with the application id, artifact paths, and
 * short previews. The operator opens the PDFs, reads the cover, pastes
 * the answers into the form, and submits.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { nanoid } from "nanoid";
import { performWebFetch } from "./web-common.js";
import { renderMarkdownPdf } from "./md-to-pdf.js";
import { createChatClient, isOAuthToken, type ChatClient } from "./codex-provider.js";

const DEFAULT_MODEL = "gpt-4o-mini";
const DEFAULT_CODEX_MODEL = "gpt-5.3-codex";
const DRAFT_TIMEOUT_MS = 60_000;

// Prompts live in ./prompts/ at the repo root. When compiled, src/ → dist/,
// so we walk up one level from the module's own directory.
const PROMPTS_DIR = (() => {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "prompts");
})();

function loadPromptBody(filename: string): string {
  const raw = readFileSync(join(PROMPTS_DIR, filename), "utf8");
  const fm = raw.match(/^---\n[\s\S]*?\n---\n([\s\S]*)$/);
  return (fm ? fm[1] : raw).trim();
}

export interface PrepOptions {
  url: string;
  company?: string;
  role?: string;
  extra?: string;
  force?: boolean;
  profileDir?: string;
  outDir?: string;
  model?: string;
  apiKey?: string;
}

export interface PrepResult {
  applicationId: string;
  slug: string;
  status: "draft" | "skipped";
  deduped?: boolean;
  company: string;
  role: string;
  location: string | null;
  salary: string | null;
  fitScore: number | null;
  fitReasoning: string | null;
  summary: string | null;
  atsHint: string;
  redFlags: string[];
  skipReason: string | null;
  keywordsDetected: string[];
  keywordsWoven: string[];
  keywordsMissing: string[];
  artifacts: {
    dir: string;
    resume: string;
    resumePdf: string | null;
    cover: string;
    coverPdf: string | null;
    answers: string;
    meta: string;
  };
  coverPreview: string;
}

interface ProfileBundle {
  about: string;
  resume: string;
  preferences: string;
  missing: string[];
}

function resolveProfileDir(opts: PrepOptions): string {
  return opts.profileDir || process.env.OFFERLOOP_PROFILE || join(process.cwd(), "profile");
}

function resolveOutDir(opts: PrepOptions): string {
  return opts.outDir || process.env.OFFERLOOP_OUT || join(process.cwd(), "applications");
}

function loadProfile(profileDir: string): ProfileBundle {
  const paths = {
    about: join(profileDir, "about.md"),
    resume: join(profileDir, "resume.md"),
    preferences: join(profileDir, "preferences.md"),
  };
  const missing: string[] = [];
  const read = (p: string, key: string): string => {
    if (!existsSync(p)) { missing.push(key); return ""; }
    try { return readFileSync(p, "utf8"); } catch { missing.push(key); return ""; }
  };
  return {
    about: read(paths.about, "about.md"),
    resume: read(paths.resume, "resume.md"),
    preferences: read(paths.preferences, "preferences.md"),
    missing,
  };
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

// FS-based dedup: scan meta.json files under outDir and match on source_url.
function findExistingApp(outDir: string, url: string): { id: string; dir: string; slug: string } | null {
  if (!existsSync(outDir)) return null;
  for (const entry of readdirSync(outDir)) {
    const dir = join(outDir, entry);
    try {
      if (!statSync(dir).isDirectory()) continue;
      const metaPath = join(dir, "meta.json");
      if (!existsSync(metaPath)) continue;
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      if (meta.source_url === url && typeof meta.application_id === "string") {
        return { id: meta.application_id, dir, slug: entry };
      }
    } catch { /* skip malformed */ }
  }
  return null;
}

async function fetchJobPosting(url: string): Promise<{ title: string; content: string }> {
  try {
    const raw = await performWebFetch({
      url,
      maxChars: 12_000,
      backend: "jina",
      extractMode: "markdown",
    });
    const parsed = JSON.parse(raw);
    return { title: String(parsed.title || ""), content: String(parsed.content || "") };
  } catch { /* fall through */ }
  const raw = await performWebFetch({
    url,
    maxChars: 12_000,
    backend: "browser",
    extractMode: "text",
  });
  const parsed = JSON.parse(raw);
  return { title: String(parsed.title || ""), content: String(parsed.content || "") };
}

const SYSTEM_PROMPT = loadPromptBody("tailor.md");

async function callPrepModel(client: ChatClient, model: string, userPrompt: string): Promise<string> {
  const completion = await Promise.race([
    client.chat.completions.create({
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
      response_format: { type: "json_object" },
    }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("prep_timeout")), DRAFT_TIMEOUT_MS)),
  ]);
  return completion.choices[0]?.message?.content?.trim() ?? "";
}

function tryParseJson(raw: string): Record<string, unknown> | null {
  let s = raw.trim();
  const fence = s.match(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/);
  if (fence) s = fence[1].trim();
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    const first = s.indexOf("{");
    const last = s.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try { return JSON.parse(s.slice(first, last + 1)) as Record<string, unknown>; } catch { /* fallthrough */ }
    }
    return null;
  }
}

export async function runPrep(opts: PrepOptions): Promise<PrepResult> {
  const url = opts.url.trim();
  if (!/^https?:\/\//i.test(url)) throw new Error("url must start with http(s)://");

  const apiKey = opts.apiKey || process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is required (pass apiKey or set env)");

  const usingOAuth = isOAuthToken(apiKey);
  const model = opts.model
    || process.env.OFFERLOOP_MODEL
    || (usingOAuth ? DEFAULT_CODEX_MODEL : DEFAULT_MODEL);
  const profileDir = resolveProfileDir(opts);
  const outDir = resolveOutDir(opts);
  const client = createChatClient(apiKey);

  const profile = loadProfile(profileDir);
  if (profile.missing.length > 0) {
    throw new Error(
      `Profile incomplete — missing: ${profile.missing.join(", ")}. ` +
      `Edit ${profileDir} before running prep.`,
    );
  }
  if (profile.resume.trim().length < 400) {
    throw new Error(
      `${join(profileDir, "resume.md")} looks like a skeleton (${profile.resume.trim().length} chars). ` +
      `Fill it in before prepping applications — tailored bullets need source material.`,
    );
  }

  const force = opts.force === true;
  const existing = findExistingApp(outDir, url);
  if (existing && !force) {
    const metaPath = join(existing.dir, "meta.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    return {
      applicationId: existing.id,
      slug: existing.slug,
      status: meta.skip_reason ? "skipped" : "draft",
      deduped: true,
      company: meta.company ?? "unknown",
      role: meta.role ?? "unknown",
      location: meta.location ?? null,
      salary: meta.salary ?? null,
      fitScore: meta.fit_score ?? null,
      fitReasoning: meta.fit_reasoning ?? null,
      summary: meta.summary ?? null,
      atsHint: meta.ats_hint ?? "unknown",
      redFlags: meta.red_flags ?? [],
      skipReason: meta.skip_reason ?? null,
      keywordsDetected: meta.keywords_detected ?? [],
      keywordsWoven: meta.keywords_woven ?? [],
      keywordsMissing: meta.keywords_missing ?? [],
      artifacts: {
        dir: existing.dir,
        resume: join(existing.dir, "resume.md"),
        resumePdf: existsSync(join(existing.dir, "resume.pdf")) ? join(existing.dir, "resume.pdf") : null,
        cover: join(existing.dir, "cover.md"),
        coverPdf: existsSync(join(existing.dir, "cover.pdf")) ? join(existing.dir, "cover.pdf") : null,
        answers: join(existing.dir, "answers.json"),
        meta: metaPath,
      },
      coverPreview: "",
    };
  }

  let posting: { title: string; content: string };
  try {
    posting = await fetchJobPosting(url);
  } catch (err) {
    throw new Error(`Failed to scrape ${url}: ${err instanceof Error ? err.message : err}`);
  }
  if (posting.content.trim().length < 200) {
    throw new Error(`Scraped posting is too short (${posting.content.length} chars) — likely blocked or behind a login.`);
  }

  const companyHint = (opts.company || "").trim();
  const roleHint = (opts.role || "").trim();
  const extra = (opts.extra || "").trim();

  const userPrompt = [
    `# Job URL\n${url}`,
    posting.title ? `# Posting title\n${posting.title}` : "",
    companyHint ? `# Company hint\n${companyHint}` : "",
    roleHint ? `# Role hint\n${roleHint}` : "",
    extra ? `# Extra context\n${extra}` : "",
    `# Posting body (scraped)\n${posting.content.slice(0, 10_000)}`,
    `# Operator profile: about.md\n${profile.about}`,
    `# Operator profile: resume.md\n${profile.resume}`,
    `# Operator profile: preferences.md\n${profile.preferences}`,
    `# Task\nProduce the JSON object per the system instructions. Output JSON only.`,
  ].filter(Boolean).join("\n\n");

  const rawOut = await callPrepModel(client, model, userPrompt);
  const parsed = tryParseJson(rawOut);
  if (!parsed) {
    throw new Error(`Model output was not parseable JSON. First 400 chars:\n${rawOut.slice(0, 400)}`);
  }

  const skipReason = typeof parsed.skip_reason === "string" && parsed.skip_reason.trim()
    ? parsed.skip_reason.trim()
    : null;

  const id = force && existing ? existing.id : nanoid();
  const company = String(parsed.company || companyHint || "unknown").trim();
  const role = String(parsed.role || roleHint || "unknown").trim();
  const location = parsed.location ? String(parsed.location) : null;
  const salary = parsed.salary ? String(parsed.salary) : null;
  const atsHint = typeof parsed.ats_hint === "string" ? parsed.ats_hint : "unknown";

  const slug = force && existing
    ? existing.slug
    : `${slugify(company)}-${slugify(role)}-${id.slice(0, 6)}`;
  const appDir = join(outDir, slug);
  mkdirSync(appDir, { recursive: true });

  const tailoredResumeMd = String(parsed.tailored_resume_md || "").trim();
  if (!tailoredResumeMd || tailoredResumeMd.length < 300) {
    throw new Error(`Model didn't produce a usable tailored_resume_md (got ${tailoredResumeMd.length} chars).`);
  }
  const resumePath = join(appDir, "resume.md");
  writeFileSync(resumePath, tailoredResumeMd, "utf8");

  const metaPath = join(appDir, "meta.json");
  const writeMeta = (extra: Record<string, unknown> = {}) => writeFileSync(metaPath, JSON.stringify({
    application_id: id,
    source_url: url,
    company, role, location, salary,
    fit_score: parsed.fit_score ?? null,
    fit_reasoning: parsed.fit_reasoning ?? null,
    summary: parsed.summary ?? null,
    keywords_detected: parsed.keywords_detected ?? [],
    keywords_woven: parsed.keywords_woven ?? [],
    keywords_missing: parsed.keywords_missing ?? [],
    ats_hint: atsHint,
    red_flags: parsed.red_flags ?? [],
    skip_reason: skipReason,
    prepped_at: new Date().toISOString(),
    prep_model: model,
    ...extra,
  }, null, 2), "utf8");
  writeMeta();

  const resumePdfPath = join(appDir, "resume.pdf");
  try {
    await renderMarkdownPdf(tailoredResumeMd, resumePdfPath, `${company} — ${role} resume`, "resume");
  } catch (err) {
    writeMeta({ pdf_error: err instanceof Error ? err.message : String(err) });
  }

  const cover = String(parsed.cover_letter || "").trim();
  const coverPath = join(appDir, "cover.md");
  writeFileSync(coverPath, [`# Cover letter — ${company}`, ``, cover].join("\n"), "utf8");

  const coverPdfPath = join(appDir, "cover.pdf");
  try {
    await renderMarkdownPdf(
      [`# Cover letter — ${company}`, ``, cover].join("\n"),
      coverPdfPath,
      `${company} — cover letter`,
      "resume",
    );
  } catch { /* tolerate — md is still usable */ }

  const stockAnswers = (typeof parsed.stock_answers === "object" && parsed.stock_answers)
    ? parsed.stock_answers
    : {};
  const stockAnswersPath = join(appDir, "answers.json");
  writeFileSync(stockAnswersPath, JSON.stringify(stockAnswers, null, 2), "utf8");

  writeFileSync(join(appDir, "posting.md"), posting.content, "utf8");
  writeFileSync(join(appDir, "prep.raw.json"), rawOut, "utf8");

  return {
    applicationId: id,
    slug,
    status: skipReason ? "skipped" : "draft",
    company,
    role,
    location,
    salary,
    fitScore: typeof parsed.fit_score === "number" ? parsed.fit_score : null,
    fitReasoning: typeof parsed.fit_reasoning === "string" ? parsed.fit_reasoning : null,
    summary: typeof parsed.summary === "string" ? parsed.summary : null,
    atsHint,
    redFlags: Array.isArray(parsed.red_flags) ? parsed.red_flags as string[] : [],
    skipReason,
    keywordsDetected: Array.isArray(parsed.keywords_detected) ? parsed.keywords_detected as string[] : [],
    keywordsWoven: Array.isArray(parsed.keywords_woven) ? parsed.keywords_woven as string[] : [],
    keywordsMissing: Array.isArray(parsed.keywords_missing) ? parsed.keywords_missing as string[] : [],
    artifacts: {
      dir: appDir,
      resume: resumePath,
      resumePdf: existsSync(resumePdfPath) ? resumePdfPath : null,
      cover: coverPath,
      coverPdf: existsSync(coverPdfPath) ? coverPdfPath : null,
      answers: stockAnswersPath,
      meta: metaPath,
    },
    coverPreview: cover.slice(0, 400),
  };
}

export interface BatchPrepOptions extends Omit<PrepOptions, "url"> {
  concurrency?: number;
  onProgress?: (event:
    | { type: "start"; url: string; index: number; total: number }
    | { type: "done"; url: string; index: number; total: number; result: PrepResult }
    | { type: "error"; url: string; index: number; total: number; error: string }
  ) => void;
}

export interface BatchPrepOutcome {
  url: string;
  ok: boolean;
  result?: PrepResult;
  error?: string;
}

// Run prep across many URLs with bounded concurrency. Each URL is isolated —
// one failure does not kill the batch. Concurrency defaults to 2 because
// Playwright/Chromium is heavy and we don't want to OOM the host.
export async function runPrepBatch(
  urls: string[],
  opts: BatchPrepOptions = {},
): Promise<BatchPrepOutcome[]> {
  const concurrency = Math.max(1, opts.concurrency ?? 2);
  const total = urls.length;
  const results = new Array<BatchPrepOutcome>(total);
  let cursor = 0;

  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= total) return;
      const url = urls[i];
      opts.onProgress?.({ type: "start", url, index: i, total });
      try {
        const result = await runPrep({ ...opts, url });
        results[i] = { url, ok: true, result };
        opts.onProgress?.({ type: "done", url, index: i, total, result });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        results[i] = { url, ok: false, error: message };
        opts.onProgress?.({ type: "error", url, index: i, total, error: message });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));
  return results;
}

