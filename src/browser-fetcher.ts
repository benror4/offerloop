/**
 * Browser fetcher — renders JS-heavy career pages that a plain HTTP client
 * can't read.
 *
 * Workday, Greenhouse, Lever, and Ashby serve near-empty HTML shells that
 * hydrate into the actual posting client-side. Playwright Chromium renders
 * them the same way any browser would.
 *
 * Shared by the scrape step in prep.ts and by the PDF renderer in
 * md-to-pdf.ts (same Chromium instance, one process).
 */

import type { Browser, BrowserContext } from "playwright";
import { resolve4, resolve6 } from "node:dns/promises";

// ── Browser pool ──

let _browser: Browser | null = null;
let _context: BrowserContext | null = null;
let _launching = false;
const _launchQueue: Array<{ resolve: (ctx: BrowserContext) => void; reject: (err: Error) => void }> = [];

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const VIEWPORT = { width: 1440, height: 900 };

/** Check whether an IPv4 or IPv6 address falls in a private/reserved range. */
function isPrivateIP(ip: string): boolean {
  if (/^127\./.test(ip)) return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  if (ip === "0.0.0.0") return true;
  const lower = ip.toLowerCase();
  if (lower === "::1") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (lower.startsWith("fe80:")) return true;
  if (lower === "::") return true;
  const v4mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4mapped && isPrivateIP(v4mapped[1])) return true;
  return false;
}

/** Validate that a URL does not target localhost or private networks. */
async function assertSafeUrl(raw: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only http and https URLs are allowed.");
  }

  const host = url.hostname.toLowerCase();
  if (
    host === "localhost"
    || host.endsWith(".local")
    || host === "0.0.0.0"
    || host === "127.0.0.1"
    || host === "::1"
    || /^127\./.test(host)
    || /^10\./.test(host)
    || /^192\.168\./.test(host)
    || /^169\.254\./.test(host)
    || /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    || /^fc/i.test(host)
    || /^fd/i.test(host)
    || /^fe80:/i.test(host)
  ) {
    throw new Error("Refusing to fetch local or private-network URLs.");
  }

  // Resolve hostname and check all returned IPs (prevents DNS rebinding)
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host) && !host.includes(":")) {
    const ips: string[] = [];
    try { ips.push(...await resolve4(host)); } catch { /* no A records */ }
    try { ips.push(...await resolve6(host)); } catch { /* no AAAA records */ }
    if (ips.length === 0) {
      throw new Error(`DNS resolution failed for ${host}`);
    }
    for (const ip of ips) {
      if (isPrivateIP(ip)) {
        throw new Error("Refusing to fetch URL: hostname resolves to a private/reserved IP.");
      }
    }
  } else if (isPrivateIP(host)) {
    throw new Error("Refusing to fetch local or private-network URLs.");
  }
}

export async function getBrowserContext(): Promise<BrowserContext> {
  if (_context && _browser?.isConnected()) return _context;

  if (_launching) {
    return new Promise((resolve, reject) => {
      _launchQueue.push({ resolve, reject });
    });
  }

  _launching = true;
  try {
    const { chromium } = await import("playwright");

    _browser = await chromium.launch({
      headless: true,
      args: [
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      ],
    });

    _context = await _browser.newContext({
      userAgent: USER_AGENT,
      viewport: VIEWPORT,
      locale: "en-US",
      timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
      javaScriptEnabled: true,
      ignoreHTTPSErrors: true,
    });

    for (const waiter of _launchQueue) {
      waiter.resolve(_context);
    }
    _launchQueue.length = 0;

    return _context;
  } catch (err) {
    for (const waiter of _launchQueue) {
      waiter.reject(err instanceof Error ? err : new Error(String(err)));
    }
    _launchQueue.length = 0;
    throw err;
  } finally {
    _launching = false;
  }
}

// ── Public API ──

export interface FetchPageResult {
  title: string;
  content: string;
  contentType: string;
  truncated: boolean;
}

/**
 * Render a URL in a headless Chromium and return the extracted text content.
 */
export async function fetchPage(
  url: string,
  maxChars: number = 8000,
  waitMs: number = 3000,
): Promise<FetchPageResult> {
  await assertSafeUrl(url);

  const context = await getBrowserContext();
  const page = await context.newPage();

  try {
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });

    // Re-check after redirects to prevent redirect-to-localhost.
    const finalUrl = page.url();
    if (finalUrl && finalUrl !== url) {
      await assertSafeUrl(finalUrl);
    }

    // Wait for hydration — SPAs load the real content after DOMContentLoaded.
    await page.waitForTimeout(waitMs);

    try {
      await page.waitForSelector("article, main, [role='main'], .content, #content", {
        timeout: 5000,
      });
    } catch {
      // No main content selector found — page may use different structure.
    }

    const title = await page.title();

    const content = await page.evaluate(() => {
      const selectors = [
        "article", "main", "[role='main']",
        ".content", "#content", ".post-content",
        ".entry-content", ".article-body",
      ];

      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && el.textContent && el.textContent.trim().length > 100) {
          return el.textContent.trim();
        }
      }

      const body = document.body;
      if (!body) return "";

      const noise = body.querySelectorAll(
        "script, style, noscript, nav, header, footer, " +
        "[role='navigation'], [role='banner'], [role='contentinfo'], " +
        ".sidebar, .nav, .menu, .footer, .header, .ad, .advertisement"
      );
      for (const el of noise) el.remove();

      return body.innerText || body.textContent || "";
    });

    const cleaned = content
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]{2,}/g, " ")
      .trim();

    const truncated = cleaned.length > maxChars;
    const finalContent = truncated ? cleaned.slice(0, maxChars) : cleaned;

    return {
      title,
      content: finalContent,
      contentType: "text/plain",
      truncated,
    };
  } finally {
    await page.close();
  }
}

/** Shut down the browser pool. */
export async function closeBrowser(): Promise<void> {
  if (_context) {
    await _context.close().catch(() => {});
    _context = null;
  }
  if (_browser) {
    await _browser.close().catch(() => {});
    _browser = null;
  }
}
