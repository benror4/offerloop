/**
 * md_to_pdf — Render markdown to a resume-styled PDF using Playwright's
 * page.pdf() (Chromium PDF engine).
 *
 * Why Chromium: we already depend on Playwright for the apply flow, so this
 * adds zero new deps. pandoc would need a LaTeX engine (not installed), and
 * weasyprint is a Python side-install. Chromium gives us single-binary,
 * perfect-font, print-CSS-aware PDFs with ~0 friction.
 *
 * The markdown → HTML conversion is intentionally minimal — resumes only
 * use headings, paragraphs, lists, emphasis, and horizontal rules. We do
 * not need a full CommonMark parser here; 50 lines of regex cover it.
 *
 * Shared by job_apply_prep (so every tailored resume lands as both .md and
 * .pdf) and exposed as a standalone tool for one-off conversions.
 */
import { getBrowserContext } from "./browser-fetcher.js";

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export type PdfStyle = "resume" | "doc";

/**
 * Convert a markdown string to HTML styled for either a resume (ATS-safe,
 * dense, 1-page) or a general document (briefs, summaries, notes). The
 * markdown parser is the same in both cases; only the CSS differs.
 */
export function markdownToResumeHtml(md: string, title: string = "Document", style: PdfStyle = "doc"): string {
  // Strip HTML comments — we use them for instructions that shouldn't render.
  let src = md.replace(/<!--[\s\S]*?-->/g, "");

  const lines = src.split("\n");
  const out: string[] = [];
  let inList = false;
  const closeList = () => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };

  const inlineFormat = (s: string): string => {
    let t = escapeHtml(s);
    // Bold
    t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    // Italic (single asterisk, not already inside strong)
    t = t.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    // Links [text](url)
    t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
    // Raw URLs (bare)
    t = t.replace(/(^|[\s])(https?:\/\/[^\s<]+)/g, '$1<a href="$2">$2</a>');
    // · and — used as separators — keep literal
    return t;
  };

  for (const raw of lines) {
    const line = raw.trimEnd();

    // Horizontal rule
    if (/^---+\s*$/.test(line)) {
      closeList();
      out.push("<hr/>");
      continue;
    }
    // Headings. H3s in resumes are role/project titles shaped like
    // "Role — Employer | Date range" — split on the last " | " so the date
    // portion can render as italic muted metadata instead of bold title text.
    const h = line.match(/^(#{1,6})\s+(.+)$/);
    if (h) {
      closeList();
      const level = h[1].length;
      const content = h[2];
      if (level === 3) {
        const pipeIdx = content.lastIndexOf(" | ");
        if (pipeIdx > 0) {
          const titlePart = inlineFormat(content.slice(0, pipeIdx));
          const metaPart = inlineFormat(content.slice(pipeIdx + 3));
          out.push(`<h3>${titlePart}<span class="h3-meta"> — ${metaPart}</span></h3>`);
          continue;
        }
      }
      out.push(`<h${level}>${inlineFormat(content)}</h${level}>`);
      continue;
    }
    // Bullet list item
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    if (bullet) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push(`<li>${inlineFormat(bullet[1])}</li>`);
      continue;
    }
    // Blank line
    if (line.trim() === "") {
      closeList();
      continue;
    }
    // Plain paragraph
    closeList();
    out.push(`<p>${inlineFormat(line)}</p>`);
  }
  closeList();

  const resumeCss = `
    @page { size: Letter; margin: 0.5in 0.6in; }
    * { box-sizing: border-box; }
    :root {
      --ink: #111418;
      --muted: #4a5560;
      --accent: #2a4d55;
      --rule: #c8cdd2;
    }
    body {
      font-family: "Inter", -apple-system, "Helvetica Neue", Helvetica, Arial, sans-serif;
      font-size: 10.25pt;
      line-height: 1.42;
      color: var(--ink);
      margin: 0;
      -webkit-font-smoothing: antialiased;
    }
    h1 {
      font-family: "Newsreader", "Playfair Display", Georgia, "Times New Roman", serif;
      font-weight: 500;
      font-size: 24pt;
      letter-spacing: 0.015em;
      margin: 0 0 2pt 0;
      text-transform: none;
      color: var(--ink);
    }
    h2 {
      font-size: 9pt;
      font-weight: 700;
      letter-spacing: 0.18em;
      text-transform: uppercase;
      margin: 14pt 0 5pt 0;
      padding-left: 8pt;
      border-left: 2.5pt solid var(--accent);
      color: var(--accent);
    }
    h3 {
      font-family: "Inter", -apple-system, sans-serif;
      font-size: 10.5pt;
      font-weight: 600;
      margin: 8pt 0 1pt 0;
      color: var(--ink);
    }
    /* Treat " | " inside an h3 as a role / date separator — the text after
       it should look like metadata, not part of the title. Handled inline
       in the formatter below, so we just style the wrapper here. */
    h3 .h3-meta {
      font-weight: 400;
      font-style: italic;
      color: var(--muted);
      font-size: 9.5pt;
    }
    p { margin: 2pt 0 3pt 0; }
    ul { margin: 3pt 0 5pt 13pt; padding: 0; }
    li {
      margin: 1.5pt 0;
      padding-left: 2pt;
    }
    li::marker { color: var(--accent); }
    a { color: var(--accent); text-decoration: none; }
    hr { border: none; border-top: 0.4pt solid var(--rule); margin: 6pt 0; }
    strong { font-weight: 600; color: var(--ink); }
    em { font-style: italic; }
    /* Contact line directly under the name — small, spaced, muted. */
    h1 + p {
      font-size: 9.25pt;
      color: var(--muted);
      margin: 0 0 2pt 0;
      letter-spacing: 0.01em;
    }
    /* Skills section paragraph gets a slightly tighter feel. */
    h2 + p { font-size: 9.75pt; line-height: 1.5; }
  `;

  // General-purpose document style: briefs, summaries, notes, reports.
  // Bigger body type with a breathable line-height — this is meant to be
  // read top-to-bottom, not scanned by an ATS. Title sits on a short
  // accent bar so a 5-bullet summary still has visual presence instead
  // of floating on a sea of white.
  const docCss = `
    @page { size: Letter; margin: 0.75in 0.85in; }
    * { box-sizing: border-box; }
    :root {
      --ink: #16202a;
      --muted: #5a6775;
      --accent: #2a4d55;
      --accent-soft: #e8eef0;
      --rule: #d6dbe0;
    }
    body {
      font-family: "Inter", -apple-system, "Helvetica Neue", Helvetica, Arial, sans-serif;
      font-size: 11.25pt;
      line-height: 1.58;
      color: var(--ink);
      margin: 0;
      -webkit-font-smoothing: antialiased;
    }
    h1 {
      font-family: "Newsreader", "Playfair Display", Georgia, "Times New Roman", serif;
      font-weight: 500;
      font-size: 22pt;
      line-height: 1.2;
      letter-spacing: 0.005em;
      margin: 0 0 14pt 0;
      padding-bottom: 8pt;
      border-bottom: 2pt solid var(--accent);
      color: var(--ink);
    }
    h2 {
      font-family: "Inter", -apple-system, sans-serif;
      font-size: 13pt;
      font-weight: 600;
      letter-spacing: 0.01em;
      margin: 18pt 0 6pt 0;
      color: var(--accent);
    }
    h3 {
      font-family: "Inter", -apple-system, sans-serif;
      font-size: 11.5pt;
      font-weight: 600;
      margin: 12pt 0 3pt 0;
      color: var(--ink);
    }
    h3 .h3-meta {
      font-weight: 400;
      font-style: italic;
      color: var(--muted);
      font-size: 10.5pt;
    }
    p { margin: 6pt 0; }
    ul { margin: 6pt 0 10pt 18pt; padding: 0; }
    li {
      margin: 5pt 0;
      padding-left: 4pt;
    }
    li::marker { color: var(--accent); }
    a { color: var(--accent); text-decoration: none; border-bottom: 0.5pt solid var(--rule); }
    hr { border: none; border-top: 0.5pt solid var(--rule); margin: 14pt 0; }
    strong { font-weight: 600; color: var(--ink); }
    em { font-style: italic; }
    /* Lede paragraph directly under the title gets a slightly larger feel. */
    h1 + p {
      font-size: 12pt;
      color: var(--muted);
      margin: -4pt 0 10pt 0;
      line-height: 1.5;
    }
  `;

  const css = style === "doc" ? docCss : resumeCss;

  return `<!doctype html>
<html><head>
<meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>${css}</style>
</head><body>
${out.join("\n")}
</body></html>`;
}

/** Render markdown text to PDF bytes at the given output path. */
export async function renderMarkdownPdf(md: string, outPath: string, title: string = "Document", style: PdfStyle = "doc"): Promise<void> {
  const html = markdownToResumeHtml(md, title, style);
  const context = await getBrowserContext();
  const page = await context.newPage();
  try {
    await page.setContent(html, { waitUntil: "domcontentloaded" });
    await page.pdf({
      path: outPath,
      format: "Letter",
      printBackground: true,
      margin: { top: "0.55in", bottom: "0.55in", left: "0.6in", right: "0.6in" },
      preferCSSPageSize: true,
    });
  } finally {
    await page.close().catch(() => {});
  }
}

