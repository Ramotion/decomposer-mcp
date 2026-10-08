import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { attachTrackerBlocking } from "./blockTrackers";
import { analyzeLog, analyzeWarn } from "./logger";
import { applyDiscoveryDepthLimit } from "./discoveryDepthLimit";
import {
  getSiteOrigin,
  isSameOrigin,
  normalizePageUrl,
  shouldIncludeCrawlUrl,
} from "./urlUtils";

export type PageSource = "homepage" | "sitemap" | "robots" | "crawl";

export type DiscoveredPage = {
  url: string;
  source: PageSource;
};

export type DiscoveryManifest = {
  homeUrl: string;
  discoveredAt: string;
  pages: DiscoveredPage[];
};

const MAX_SITEMAP_DEPTH = 4;
const FETCH_TIMEOUT_MS = 25_000;

const CHROME_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

const DEFAULT_SITEMAP_PATHS = [
  "/sitemap.xml",
  "/sitemap_index.xml",
  "/sitemap-index.xml",
  "/sitemap/sitemap.xml",
  "/wp-sitemap.xml",
];

async function fetchText(url: string): Promise<string | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": CHROME_USER_AGENT, Accept: "*/*" },
      redirect: "follow",
    });
    if (!res.ok) {
      analyzeWarn("discover: HTTP ответ sitemap/robots", { url, status: res.status });
      return null;
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (
      ct.includes("text/html") &&
      !url.toLowerCase().includes("sitemap") &&
      !url.toLowerCase().endsWith(".xml")
    ) {
      return null;
    }
    return await res.text();
  } catch (e) {
    analyzeWarn("discover: не удалось загрузить", {
      url,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function extractLocTags(xml: string): string[] {
  const out: string[] = [];
  const re = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const loc = m[1].trim();
    if (loc) out.push(loc);
  }
  return out;
}

function isSitemapIndexXml(xml: string): boolean {
  return /<sitemapindex[\s>]/i.test(xml);
}

async function collectFromSitemap(
  sitemapUrl: string,
  origin: string,
  depth: number,
  pageUrls: Set<string>,
  visitedSitemaps: Set<string>,
): Promise<void> {
  if (depth > MAX_SITEMAP_DEPTH) return;
  const norm = normalizePageUrl(sitemapUrl);
  if (!norm || visitedSitemaps.has(norm)) return;
  visitedSitemaps.add(norm);

  analyzeLog("discover: чтение sitemap", { url: norm, depth });
  const xml = await fetchText(norm);
  if (!xml) return;

  const locs = extractLocTags(xml);
  if (isSitemapIndexXml(xml)) {
    for (const child of locs) {
      const childNorm = normalizePageUrl(child);
      if (!childNorm) continue;
      await collectFromSitemap(childNorm, origin, depth + 1, pageUrls, visitedSitemaps);
    }
    return;
  }

  for (const loc of locs) {
    const u = normalizePageUrl(loc);
    if (u && isSameOrigin(u, origin) && shouldIncludeCrawlUrl(u, origin)) {
      pageUrls.add(u);
    }
  }
}

async function discoverFromRobots(origin: string): Promise<string[]> {
  const robotsUrl = `${origin}/robots.txt`;
  analyzeLog("discover: robots.txt", { robotsUrl });
  const text = await fetchText(robotsUrl);
  if (!text) return [];

  const sitemaps: string[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*sitemap:\s*(.+)\s*$/i);
    if (m?.[1]) {
      const u = normalizePageUrl(m[1].trim());
      if (u) sitemaps.push(u);
    }
  }
  return sitemaps;
}

async function discoverFromSitemaps(origin: string, extraSitemapUrls: string[]): Promise<string[]> {
  const pageUrls = new Set<string>();
  const visitedSitemaps = new Set<string>();

  const seeds = [
    ...extraSitemapUrls,
    ...DEFAULT_SITEMAP_PATHS.map((p) => `${origin}${p}`),
  ];

  for (const seed of seeds) {
    await collectFromSitemap(seed, origin, 0, pageUrls, visitedSitemaps);
  }

  analyzeLog("discover: из sitemap", { count: pageUrls.size });
  return [...pageUrls];
}

async function crawlHomepageLinks(homeUrl: string, origin: string): Promise<string[]> {
  analyzeLog("discover: обход ссылок с главной (Playwright)", { homeUrl });
  const browser = await chromium.launch({ headless: true });
  const found = new Set<string>();

  try {
    const context = await browser.newContext({
      userAgent: CHROME_USER_AGENT,
      viewport: { width: 1440, height: 900 },
    });
    await attachTrackerBlocking(context);
    const page = await context.newPage();
    await page.goto(homeUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(1500);

    const hrefs = (await page.evaluate(`(() => {
      var out = [];
      var pageOrigin = window.location.origin;
      var links = document.querySelectorAll("a[href]");
      for (var i = 0; i < links.length; i++) {
        var a = links[i];
        var h = a.getAttribute("href");
        if (!h || h.indexOf("#") === 0) continue;
        if (h.indexOf("mailto:") === 0 || h.indexOf("tel:") === 0) continue;
        try {
          var abs = new URL(h, window.location.href).href;
          if (new URL(abs).origin !== pageOrigin) continue;
          out.push(abs);
        } catch (e) {
          if (h.indexOf("//") !== 0) out.push(h);
        }
      }
      return out;
    })()`)) as string[];

    for (const href of hrefs) {
      const u = normalizePageUrl(href, homeUrl);
      if (u && shouldIncludeCrawlUrl(u, origin)) found.add(u);
    }
    await context.close();
  } catch (e) {
    analyzeWarn("discover: crawl не удался", e instanceof Error ? e.message : String(e));
  } finally {
    await browser.close();
  }

  analyzeLog("discover: с главной (crawl)", { count: found.size });
  return [...found];
}

function mergePages(
  homeUrl: string,
  buckets: Array<{ urls: string[]; source: PageSource }>,
): DiscoveredPage[] {
  const byUrl = new Map<string, PageSource>();
  const priority: PageSource[] = ["homepage", "sitemap", "robots", "crawl"];

  for (const { urls, source } of buckets) {
    for (const raw of urls) {
      const u = normalizePageUrl(raw, homeUrl);
      if (!u) continue;
      const existing = byUrl.get(u);
      if (!existing) {
        byUrl.set(u, source);
        continue;
      }
      if (priority.indexOf(source) < priority.indexOf(existing)) {
        byUrl.set(u, source);
      }
    }
  }

  const pages = [...byUrl.entries()]
    .map(([url, source]) => ({ url, source }))
    .sort((a, b) => a.url.localeCompare(b.url));

  return pages;
}

export async function discoverPages(
  homeUrl: string,
  options?: { limitDepth?: boolean },
): Promise<DiscoveryManifest> {
  const normalizedHome = normalizePageUrl(homeUrl);
  if (!normalizedHome) {
    throw new Error("Некорректный URL главной страницы");
  }

  const origin = getSiteOrigin(normalizedHome);
  analyzeLog("discover: старт", { homeUrl: normalizedHome, origin });

  const robotsSitemaps = await discoverFromRobots(origin);
  const sitemapUrls = await discoverFromSitemaps(origin, robotsSitemaps);
  const crawlUrls = await crawlHomepageLinks(normalizedHome, origin);

  const merged = mergePages(normalizedHome, [
    { urls: [normalizedHome], source: "homepage" },
    { urls: sitemapUrls, source: "sitemap" },
    { urls: crawlUrls, source: "crawl" },
  ]);

  const pages = options?.limitDepth === false ? merged : applyDiscoveryDepthLimit(normalizedHome, merged);

  if (pages.length === 0) {
    pages.push({ url: normalizedHome, source: "homepage" });
  }

  analyzeLog("discover: готово", { total: pages.length, mergedBeforeFilter: merged.length });

  return {
    homeUrl: normalizedHome,
    discoveredAt: new Date().toISOString(),
    pages,
  };
}

export async function saveDiscovery(
  discoveryDir: string,
  manifest: DiscoveryManifest,
): Promise<string> {
  await mkdir(discoveryDir, { recursive: true });
  const filePath = path.join(discoveryDir, "discovery.json");
  await writeFile(filePath, JSON.stringify(manifest, null, 2), "utf8");
  return filePath;
}
