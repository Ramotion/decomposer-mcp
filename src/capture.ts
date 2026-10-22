import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Page } from "playwright";
import sharp from "sharp";
import { attachTrackerBlocking } from "./engine/blockTrackers";
import { CHROME_USER_AGENT } from "./engine/browserContext";
import { hideStickyPageChrome } from "./engine/hidePageChrome";
import { analyzeLog, analyzeWarn } from "./engine/logger";
import { scrollPageForLazyContent } from "./engine/pageLoadReady";
import {
  forceScrollToTopVerified,
  getScrollMetrics,
  initPageScrollRoot,
  scrollPageToY,
} from "./engine/pageScroll";
import {
  type CaptureMeta,
  type TileMeta,
  freshEntryDir,
  normalizeUrl,
  writeCapture,
} from "./cache";
import { type PageSkeleton, SKELETON_SCRIPT } from "./skeleton";

const VIEWPORT_WIDTH = 1440;
const VIEWPORT_HEIGHT = 900;
/** Chromium режет очень высокие полноэкранные скриншоты; выше этого предела снимок обрезается. */
const MAX_PAGE_HEIGHT = 16_000;
const GOTO_TIMEOUT_MS = 60_000;
const NETWORK_IDLE_MS = 15_000;
const MEDIA_WAIT_MS = 20_000;
const SCROLL_OVERSHOOT_PX = 240;
const FRAME_PRE_DELAY_MS = 150;
const FRAME_SETTLE_MS = 450;
/** Плитки для модели: высота одной плитки и их максимум на страницу. */
const TILE_HEIGHT = 1000;
const MAX_TILES = 12;
const TILE_WIDTH = 1024;
const TILE_JPEG_QUALITY = 72;

/** На всей странице: остановить анимации (reveal уже сработал при прокрутке), спрятать шторки меню. */
const FREEZE_PAGE_SCRIPT = `(() => {
  function isOverlay(n) {
    var cls = typeof n.className === "string" ? n.className.toLowerCase() : "";
    var id = (n.id || "").toLowerCase();
    return /overlay|backdrop|preloader|modal|cookie|consent/.test(cls + " " + id);
  }
  var nodes = document.body ? document.body.querySelectorAll("*") : [];
  var limit = Math.min(nodes.length, 20000);
  for (var i = 0; i < limit; i++) {
    var n = nodes[i];
    if (!n || n.nodeType !== 1) continue;
    var tag = (n.tagName || "").toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript") continue;
    if (isOverlay(n)) {
      n.style.setProperty("opacity", "0", "important");
      n.style.setProperty("visibility", "hidden", "important");
      n.style.setProperty("pointer-events", "none", "important");
      continue;
    }
    n.style.setProperty("animation", "none", "important");
    n.style.setProperty("transition", "none", "important");
    var st = window.getComputedStyle(n);
    if (st.position === "fixed" || st.position === "sticky") {
      var r = n.getBoundingClientRect();
      if (r.height > 0 && r.height < 400 && r.width > window.innerWidth * 0.5) {
        n.style.setProperty("position", "absolute", "important");
      }
    }
  }
})()`;

/**
 * Headless Chromium без H.264: ролики не стартуют и оставляют пустые карточки.
 * Такие <video> подменяем на <img> с их постером.
 */
const REPLACE_STUCK_VIDEOS_SCRIPT = `(() => {
  var replaced = 0;
  var noPoster = 0;
  document.querySelectorAll("video").forEach(function (v) {
    if (v.readyState >= 2) return;
    var poster = v.getAttribute("poster");
    if (!poster) { noPoster++; return; }
    var img = document.createElement("img");
    img.src = poster;
    img.alt = "";
    img.className = v.className;
    img.setAttribute("data-asw-poster", "1");
    var cs = window.getComputedStyle(v);
    img.style.cssText = v.style.cssText;
    img.style.setProperty("object-fit", cs.objectFit && cs.objectFit !== "fill" ? cs.objectFit : "cover", "important");
    img.style.setProperty("width", cs.width, "important");
    img.style.setProperty("height", cs.height, "important");
    img.style.setProperty("display", "block", "important");
    img.style.setProperty("opacity", "1", "important");
    img.style.setProperty("visibility", "visible", "important");
    v.parentNode.insertBefore(img, v);
    v.style.setProperty("display", "none", "important");
    replaced++;
  });
  return { replaced: replaced, noPoster: noPoster };
})()`;

const PENDING_IMAGES_SCRIPT = `(() => {
  var pending = 0;
  var list = document.images;
  for (var i = 0; i < list.length; i++) {
    var img = list[i];
    var src = img.currentSrc || img.src || "";
    if (!src || img.loading === "lazy" && img.getBoundingClientRect().width === 0) continue;
    if (!img.complete) pending++;
  }
  return pending;
})()`;

async function waitForImages(page: Page, maxMs: number): Promise<void> {
  const deadline = Date.now() + maxMs;
  let last = -1;
  while (Date.now() < deadline) {
    const pending = (await page.evaluate(PENDING_IMAGES_SCRIPT)) as number;
    if (pending === 0) return;
    if (pending !== last) {
      analyzeLog("capture: ждём картинки", { pending });
      last = pending;
    }
    await delay(400);
  }
  analyzeWarn("capture: картинки не дождались, снимаем как есть");
}

export type CaptureResult = {
  meta: CaptureMeta;
  dir: string;
};

async function settlePage(page: Page): Promise<void> {
  try {
    await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_MS });
  } catch {
    analyzeWarn("capture: networkidle не наступил, продолжаем");
  }
  try {
    await page.waitForFunction(
      `() => document.fonts && document.fonts.status === "loaded"`,
      { timeout: 8_000 },
    );
  } catch {
    /* шрифты не критичны */
  }
  await initPageScrollRoot(page);
  await scrollPageForLazyContent(page, { passes: 2, stepDelayMs: 90 });
  await delay(1_000);
  const videos = await page.evaluate(REPLACE_STUCK_VIDEOS_SCRIPT);
  analyzeLog("capture: видео заменены постерами", videos as Record<string, unknown>);
  await waitForImages(page, MEDIA_WAIT_MS);
  await forceScrollToTopVerified(page);
  await delay(600);
}

async function measurePageHeight(page: Page): Promise<number> {
  return page.evaluate(`(() => {
    var root = document.scrollingElement || document.documentElement;
    return Math.max(root.scrollHeight, document.body ? document.body.scrollHeight : 0);
  })()`) as Promise<number>;
}

/**
 * Снимаем страницу экран за экраном при реальной прокрутке и склеиваем.
 * Полностраничный скриншот Chromium делается при scrollY = 0, и всё, что
 * анимируется от позиции скролла (reveal, scrub), остаётся скрытым.
 */
async function captureScrollFilm(page: Page, pageHeight: number, outPath: string): Promise<void> {
  const frames: Array<{ input: Buffer; top: number }> = [];
  let y = 0;
  while (y < pageHeight) {
    // Небольшой перелёт, чтобы сработали observer'ы у элементов на нижней кромке экрана.
    await scrollPageToY(page, Math.min(y + SCROLL_OVERSHOOT_PX, pageHeight));
    await delay(FRAME_PRE_DELAY_MS);
    await scrollPageToY(page, y);
    await delay(FRAME_SETTLE_MS);
    const metrics = await getScrollMetrics(page);
    const actualY = Math.max(0, Math.round(metrics.effectiveScrollY));

    let shot = await page.screenshot({ type: "png", animations: "disabled" });
    let top = actualY;
    if (actualY < y) {
      // Упёрлись в конец страницы: берём только ещё не снятую нижнюю часть кадра.
      const skip = y - actualY;
      if (skip >= VIEWPORT_HEIGHT) break;
      shot = await sharp(shot)
        .extract({ left: 0, top: skip, width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT - skip })
        .png()
        .toBuffer();
      top = y;
    }
    frames.push({ input: shot, top });
    analyzeLog("capture: кадр", { y, actualY, frame: frames.length });
    y += VIEWPORT_HEIGHT;
    if (actualY < y - VIEWPORT_HEIGHT) break;
  }

  const height = Math.min(pageHeight, Math.max(...frames.map((f) => f.top + VIEWPORT_HEIGHT)));
  await sharp({
    create: { width: VIEWPORT_WIDTH, height, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .composite(frames.map((frame) => ({ input: frame.input, top: frame.top, left: 0 })))
    .png()
    .toFile(outPath);
  analyzeLog("capture: склейка", { frames: frames.length, height });
}

function buildTiles(pageHeight: number): Array<{ topPx: number; bottomPx: number }> {
  const tileHeight = Math.max(TILE_HEIGHT, Math.ceil(pageHeight / MAX_TILES));
  const tiles: Array<{ topPx: number; bottomPx: number }> = [];
  for (let top = 0; top < pageHeight; top += tileHeight) {
    tiles.push({ topPx: top, bottomPx: Math.min(pageHeight, top + tileHeight) });
  }
  return tiles;
}

async function readSkeleton(page: Page): Promise<PageSkeleton | undefined> {
  try {
    const skeleton = (await page.evaluate(SKELETON_SCRIPT)) as PageSkeleton;
    return skeleton && Array.isArray(skeleton.blocks) ? skeleton : undefined;
  } catch (error) {
    analyzeWarn("capture: каркас страницы не снят", error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

type LivePage = {
  pageUrl: string;
  title: string;
  pageHeight: number;
  truncated: boolean;
  skeleton?: PageSkeleton;
};

/** Открывает страницу, готовит её к съёмке и снимает склеенный скриншот в pagePath. */
async function shootPage(url: string, pagePath: string, maxHeight: number): Promise<LivePage> {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
      deviceScaleFactor: 1,
      userAgent: CHROME_USER_AGENT,
      locale: "en-US",
    });
    await attachTrackerBlocking(context);
    const page = await context.newPage();
    page.setDefaultTimeout(GOTO_TIMEOUT_MS);

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: GOTO_TIMEOUT_MS });
    const pageUrl = page.url();
    const title = await page.title();
    analyzeLog("capture: страница открыта", { pageUrl, title });

    await settlePage(page);
    await page.evaluate(FREEZE_PAGE_SCRIPT);
    await hideStickyPageChrome(page);
    await delay(300);

    const skeleton = await readSkeleton(page);
    const measured = await measurePageHeight(page);
    const truncated = measured > MAX_PAGE_HEIGHT;
    const pageHeight = Math.min(measured, MAX_PAGE_HEIGHT, maxHeight);
    analyzeLog("capture: высота страницы", { measured, pageHeight, truncated });

    await captureScrollFilm(page, pageHeight, pagePath);
    return { pageUrl, title, pageHeight, truncated, skeleton };
  } finally {
    await browser.close();
  }
}

export type ProbeResult = LivePage & { imagePath: string };

/**
 * Свежий снимок только верха страницы для проверки актуальности кэша.
 * Пишет во временную папку и не трогает запись кэша.
 */
export async function probePage(rawUrl: string, outDir: string, maxHeight: number): Promise<ProbeResult> {
  const url = normalizeUrl(rawUrl);
  await mkdir(outDir, { recursive: true });
  const imagePath = path.join(outDir, "probe.png");
  analyzeLog("freshness: снимок для проверки", { url, maxHeight });
  const live = await shootPage(url, imagePath, maxHeight);
  return { ...live, imagePath };
}

export async function capturePage(rawUrl: string): Promise<CaptureResult> {
  const url = normalizeUrl(rawUrl);
  const dir = await freshEntryDir(url);
  analyzeLog("capture: старт", { url, dir });

  const pageImage = "page.png";
  const pagePath = path.join(dir, pageImage);
  const { pageUrl, title, pageHeight, truncated, skeleton } = await shootPage(url, pagePath, MAX_PAGE_HEIGHT);

  const info = await sharp(pagePath).metadata();
  const realHeight = info.height ?? pageHeight;
  const realWidth = info.width ?? VIEWPORT_WIDTH;

  const tiles: TileMeta[] = [];
  for (const [index, tile] of buildTiles(realHeight).entries()) {
    const file = `tiles/tile-${index}.jpg`;
    await sharp(pagePath)
      .extract({ left: 0, top: tile.topPx, width: realWidth, height: tile.bottomPx - tile.topPx })
      .resize({ width: TILE_WIDTH })
      .jpeg({ quality: TILE_JPEG_QUALITY })
      .toFile(path.join(dir, "tiles", `tile-${index}.jpg`));
    tiles.push({
      index,
      file,
      topPx: tile.topPx,
      bottomPx: tile.bottomPx,
      topPercent: Math.round((tile.topPx / realHeight) * 1000) / 10,
      bottomPercent: Math.round((tile.bottomPx / realHeight) * 1000) / 10,
    });
  }

  const meta: CaptureMeta = {
    schemaVersion: 1,
    requestedUrl: url,
    pageUrl,
    title,
    capturedAt: new Date().toISOString(),
    viewportWidth: realWidth,
    pageHeight: realHeight,
    truncated,
    pageImage,
    tiles,
    ...(skeleton ? { skeleton } : {}),
  };
  await writeFile(path.join(dir, "url.txt"), `${url}\n`, "utf8");
  await writeCapture(url, meta);
  analyzeLog("capture: готово", { tiles: tiles.length, pageHeight: realHeight, blocks: skeleton?.blocks.length ?? 0 });
  return { meta, dir };
}

export type SectionInput = {
  caption: string;
  summary?: string;
  layout?: string;
  topPercent: number;
  bottomPercent: number;
};

/** Вырезает секции из page.png по процентам высоты, которые назвала модель. */
export async function cropSections(
  dir: string,
  meta: CaptureMeta,
  sections: SectionInput[],
): Promise<Array<SectionInput & { index: number; imageFile: string }>> {
  const pagePath = path.join(dir, meta.pageImage);
  const out: Array<SectionInput & { index: number; imageFile: string }> = [];
  for (const [index, section] of sections.entries()) {
    const top = Math.max(0, Math.min(meta.pageHeight - 1, Math.round((section.topPercent / 100) * meta.pageHeight)));
    const bottom = Math.max(top + 1, Math.min(meta.pageHeight, Math.round((section.bottomPercent / 100) * meta.pageHeight)));
    const imageFile = `sections/section-${index}.png`;
    await sharp(pagePath)
      .extract({ left: 0, top, width: meta.viewportWidth, height: bottom - top })
      .png()
      .toFile(path.join(dir, "sections", `section-${index}.png`));
    out.push({ ...section, index, imageFile });
  }
  return out;
}
