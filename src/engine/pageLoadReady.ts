import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright";
import { analyzeLog, analyzeWarn } from "./logger";
import {
  forceScrollToTopVerified,
  getLazyScrollPositions,
  initPageScrollRoot,
  scrollPageToY,
} from "./pageScroll";

/** Viewport для Vision и анализа секций (десктоп). */
export const VISION_VIEWPORT_WIDTH = 1440;
export const VISION_VIEWPORT_HEIGHT = 694;

const VISION_SCROLL_PASSES = 4;
const VISION_SCROLL_STEP_DELAY_MS = 150;
const VISION_MEDIA_WAIT_MS = 90_000;
const VISION_MEDIA_POLL_MS = 300;
const VISION_STRIP_MEDIA_WAIT_MS = 20_000;

export async function ensureVisionViewport(page: Page): Promise<void> {
  const cur = page.viewportSize();
  if (cur?.width === VISION_VIEWPORT_WIDTH && cur?.height === VISION_VIEWPORT_HEIGHT) {
    analyzeLog("visionPrepare: viewport уже 1440×694", cur);
    return;
  }
  await page.setViewportSize({
    width: VISION_VIEWPORT_WIDTH,
    height: VISION_VIEWPORT_HEIGHT,
  });
  analyzeLog("visionPrepare: viewport установлен", {
    width: VISION_VIEWPORT_WIDTH,
    height: VISION_VIEWPORT_HEIGHT,
  });
  await delay(400);
}

/** Прокрутка документа — подгружает lazy images / video в DOM. */
export async function scrollPageForLazyContent(
  page: Page,
  options?: { passes?: number; stepDelayMs?: number },
): Promise<void> {
  const passes = options?.passes ?? 3;
  const stepDelayMs = options?.stepDelayMs ?? 70;

  for (let pass = 0; pass < passes; pass++) {
    const scrollYs = await getLazyScrollPositions(page);
    for (const y of scrollYs) {
      await scrollPageToY(page, y);
      await delay(stepDelayMs);
    }
    await forceScrollToTopVerified(page);
    await delay(120 + pass * 100);
  }
}

type MediaWaitResult = { ok: boolean; pending: number; images: number; videos: number };

/** Строка для evaluate — без колбэков из Node (tsx вставляет __name). */
function buildMediaPendingScript(viewportOnly: boolean): string {
  return `(function () {
    var onlyViewport = ${viewportOnly ? "true" : "false"};
    var pending = 0;
    var images = 0;
    var videos = 0;
    var vh = window.innerHeight;
    var vw = window.innerWidth;

    function inViewport(el) {
      var r = el.getBoundingClientRect();
      return r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
    }

    var imgList = document.images;
    for (var i = 0; i < imgList.length; i++) {
      var img = imgList[i];
      if (onlyViewport && !inViewport(img)) continue;
      images++;
      var src = img.currentSrc || img.src || img.getAttribute("data-src") || "";
      if (!src) continue;
      if (!img.complete || img.naturalWidth === 0) pending++;
    }

    var videoList = document.querySelectorAll("video");
    for (var vi = 0; vi < videoList.length; vi++) {
      var v = videoList[vi];
      if (onlyViewport && !inViewport(v)) continue;
      videos++;
      if (v.readyState < 2) pending++;
    }

    return { ok: pending === 0, pending: pending, images: images, videos: videos };
  })()`;
}

async function evaluateMediaPending(
  page: Page,
  viewportOnly: boolean,
): Promise<MediaWaitResult> {
  return page.evaluate(buildMediaPendingScript(viewportOnly));
}

/** Ждём загрузки img/video (после прокрутки по всей странице). */
export async function waitForPageMediaLoaded(
  page: Page,
  maxMs: number = VISION_MEDIA_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + maxMs;
  let lastPending = -1;

  while (Date.now() < deadline) {
    const st = await evaluateMediaPending(page, false);
    if (st.ok) {
      analyzeLog("visionPrepare: медиа загружены", {
        images: st.images,
        videos: st.videos,
      });
      return;
    }
    if (st.pending !== lastPending) {
      analyzeLog("visionPrepare: ожидание медиа", {
        pending: st.pending,
        images: st.images,
        videos: st.videos,
      });
      lastPending = st.pending;
    }
    await delay(VISION_MEDIA_POLL_MS);
  }

  const tail = await evaluateMediaPending(page, false);
  analyzeWarn("visionPrepare: таймаут ожидания медиа — продолжаем", tail);
}

export async function waitForViewportMediaLoaded(
  page: Page,
  maxMs: number = VISION_STRIP_MEDIA_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const st = await evaluateMediaPending(page, true);
    if (st.ok) return;
    await delay(200);
  }
}

/**
 * Перед Vision: 1440×694, load, полная прокрутка, ожидание img/video, возврат наверх.
 */
export async function preparePageForVisionCapture(page: Page): Promise<void> {
  await ensureVisionViewport(page);
  await initPageScrollRoot(page);

  analyzeLog("visionPrepare: ожидание события load");
  try {
    await page.waitForLoadState("load", { timeout: 90_000 });
    analyzeLog("visionPrepare: load достигнут");
  } catch (e) {
    analyzeWarn("visionPrepare: load не достигнут за 90с", String(e));
  }

  try {
    await page.waitForFunction(
      `() => document.fonts && document.fonts.status === "loaded"`,
      { timeout: 15_000 },
    );
  } catch {
    /* не у всех сайтов критично */
  }

  analyzeLog("visionPrepare: прокрутка для lazy-контента (vision)");
  await scrollPageForLazyContent(page, {
    passes: VISION_SCROLL_PASSES,
    stepDelayMs: VISION_SCROLL_STEP_DELAY_MS,
  });

  await waitForPageMediaLoaded(page);

  analyzeLog("visionPrepare: повторная прокрутка после медиа");
  await scrollPageForLazyContent(page, { passes: 2, stepDelayMs: VISION_SCROLL_STEP_DELAY_MS });
  await waitForPageMediaLoaded(page, 30_000);

  await forceScrollToTopVerified(page);
  await delay(800);
  analyzeLog("visionPrepare: страница готова к снимкам Vision");
}
