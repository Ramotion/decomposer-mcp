import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright";
import { analyzeLog, analyzeWarn } from "./logger";

export type ScrollMetrics = {
  scrollHeight: number;
  clientHeight: number;
  maxScroll: number;
  effectiveScrollY: number;
  windowScrollY: number;
  rootScrollTop: number;
  rootTag: string;
  rootId: string;
  rootClass: string;
  scrollMode: string;
};

/** Один раз находим реальный скролл-контейнер (не всегда window). */
const INIT_SCROLL_ROOT_SCRIPT = `(() => {
  if (window.__aswScroll && window.__aswScroll.root) return window.__aswScroll.info;

  function delta(el) {
    return Math.max(0, (el.scrollHeight || 0) - (el.clientHeight || 0));
  }

  function overflowScrollable(el) {
    var s = getComputedStyle(el);
    var oy = s.overflowY;
    return oy === "auto" || oy === "scroll" || oy === "overlay";
  }

  var root = document.scrollingElement || document.documentElement;
  var bestD = delta(root);
  var mode = "document";

  var all = document.querySelectorAll("body, body *");
  for (var i = 0; i < all.length; i++) {
    var el = all[i];
    if (!(el instanceof HTMLElement)) continue;
    if (el === document.body || el === document.documentElement) continue;
    var d = delta(el);
    if (d < 80) continue;
    if (overflowScrollable(el) && d > bestD) {
      bestD = d;
      root = el;
      mode = "overflow-element";
    }
  }

  if (bestD < 80) {
    var bodyD = document.body ? delta(document.body) : 0;
    if (bodyD > bestD) {
      root = document.body;
      bestD = bodyD;
      mode = "body";
    }
  }

  window.__aswScroll = {
    root: root,
    mode: mode,
    maxScroll: bestD,
  };

  var info = {
    scrollMode: mode,
    rootTag: root.tagName || "",
    rootId: root.id || "",
    rootClass:
      typeof root.className === "string" ? root.className.slice(0, 120) : "",
    scrollHeight: root.scrollHeight || 0,
    clientHeight: root.clientHeight || window.innerHeight,
    maxScroll: bestD,
  };
  window.__aswScroll.info = info;
  return info;
})()`;

const LENIS_READ_SCROLL = `function aswLenisScrollY() {
  try {
    var l = window.lenis;
    if (!l) return 0;
    if (typeof l.scroll === "number" && !isNaN(l.scroll)) return l.scroll;
    if (typeof l.animatedScroll === "number" && !isNaN(l.animatedScroll)) return l.animatedScroll;
    if (l.targetScroll != null && !isNaN(Number(l.targetScroll))) return Number(l.targetScroll);
  } catch (e) {}
  return 0;
}`;

const SCROLL_TO_Y_SCRIPT = `(targetY) => {
  ${LENIS_READ_SCROLL}
  var y = Math.max(0, Math.floor(targetY));
  var pack = window.__aswScroll;
  var root = (pack && pack.root) || document.scrollingElement || document.documentElement;

  function tryLibs(dest) {
    try {
      var lenis = window.lenis;
      if (lenis && typeof lenis.scrollTo === "function") {
        lenis.scrollTo(dest, { immediate: true, force: true });
      }
    } catch (e1) {}
    try {
      var sm = window.ScrollSmoother && window.ScrollSmoother.get && window.ScrollSmoother.get();
      if (sm && typeof sm.scrollTo === "function") sm.scrollTo(dest, true);
    } catch (e3) {}
  }

  window.scrollTo(0, y);
  document.documentElement.scrollTop = y;
  if (document.body) document.body.scrollTop = y;
  if (root && root.scrollTop !== undefined) root.scrollTop = y;
  tryLibs(y);

  var eff = Math.max(
    window.scrollY || 0,
    root && root.scrollTop !== undefined ? root.scrollTop : 0,
    document.documentElement.scrollTop || 0,
    document.body ? document.body.scrollTop || 0 : 0,
    aswLenisScrollY()
  );

  return {
    requestedY: y,
    effectiveScrollY: eff,
    windowScrollY: window.scrollY || 0,
    rootScrollTop: root && root.scrollTop !== undefined ? root.scrollTop : 0,
    lenisScrollY: aswLenisScrollY(),
    rootTag: root ? root.tagName : "",
    scrollMode: pack ? pack.mode : "unknown",
  };
}`;

const SCROLL_TOP_SCRIPT = `() => {
  var pack = window.__aswScroll;
  var root = (pack && pack.root) || document.scrollingElement || document.documentElement;
  window.scrollTo(0, 0);
  document.documentElement.scrollTop = 0;
  if (document.body) document.body.scrollTop = 0;
  if (root && root.scrollTop !== undefined) root.scrollTop = 0;
  try {
    if (window.lenis && typeof window.lenis.scrollTo === "function") {
      window.lenis.scrollTo(0, { immediate: true, force: true });
    }
  } catch (e1) {}
  try {
    var sm = window.ScrollSmoother && window.ScrollSmoother.get && window.ScrollSmoother.get();
    if (sm && typeof sm.scrollTo === "function") sm.scrollTo(0, true);
  } catch (e2) {}
}`;

const GET_METRICS_SCRIPT = `(() => {
  ${LENIS_READ_SCROLL}
  var pack = window.__aswScroll;
  var root = (pack && pack.root) || document.scrollingElement || document.documentElement;
  var sh = Math.max(
    root ? root.scrollHeight : 0,
    document.documentElement.scrollHeight,
    document.body ? document.body.scrollHeight : 0
  );
  var ch = root ? root.clientHeight : window.innerHeight;
  var maxScroll = Math.max(0, sh - ch);
  var rootTop = root && root.scrollTop !== undefined ? root.scrollTop : 0;
  var winY = window.scrollY || 0;
  var lenisY = aswLenisScrollY();
  var eff = Math.max(winY, rootTop, document.documentElement.scrollTop || 0, lenisY);
  return {
    scrollHeight: sh,
    clientHeight: ch,
    maxScroll: maxScroll,
    effectiveScrollY: eff,
    windowScrollY: winY,
    rootScrollTop: rootTop,
    rootTag: root ? root.tagName : "",
    rootId: root && root.id ? root.id : "",
    rootClass:
      root && typeof root.className === "string" ? root.className.slice(0, 120) : "",
    scrollMode: pack ? pack.mode : "unknown",
  };
})()`;

export async function initPageScrollRoot(page: Page): Promise<ScrollMetrics> {
  const info = (await page.evaluate(INIT_SCROLL_ROOT_SCRIPT)) as ScrollMetrics;
  analyzeLog("[Scroll] Контейнер прокрутки", {
    mode: info.scrollMode,
    tag: info.rootTag,
    id: info.rootId || "(нет)",
    class: info.rootClass?.slice(0, 60) || "(нет)",
    scrollHeight: info.scrollHeight,
    clientHeight: info.clientHeight,
    maxScroll: info.maxScroll,
  });
  return info;
}

export async function getScrollMetrics(page: Page): Promise<ScrollMetrics> {
  return page.evaluate(GET_METRICS_SCRIPT) as Promise<ScrollMetrics>;
}

export async function scrollPageToY(page: Page, y: number): Promise<{
  requestedY: number;
  effectiveScrollY: number;
}> {
  // Строка вида "(arg) => {...}" в evaluate только вычисляется; вызываем явно.
  return page.evaluate(`(${SCROLL_TO_Y_SCRIPT})(${JSON.stringify(y)})`) as Promise<{
    requestedY: number;
    effectiveScrollY: number;
  }>;
}

export async function scrollPageToTop(page: Page): Promise<void> {
  await page.evaluate(SCROLL_TOP_SCRIPT);
}

/** Сброс в начало страницы (после wheel lazy-scroll часто застревает внизу). */
export async function forceScrollToTopVerified(page: Page): Promise<ScrollMetrics> {
  for (let attempt = 0; attempt < 6; attempt++) {
    await scrollPageToTop(page);
    try {
      await page.keyboard.press("Home");
    } catch {
      /* ignore */
    }
    await delay(attempt === 0 ? 250 : 400);
    const m = await getScrollMetrics(page);
    if (m.effectiveScrollY < 80) {
      analyzeLog("[Scroll] В начало страницы", { effectiveScrollY: m.effectiveScrollY, attempt });
      return m;
    }
  }
  const tail = await getScrollMetrics(page);
  analyzeWarn("[Scroll] Не удалось вернуться наверх", {
    effectiveScrollY: tail.effectiveScrollY,
    windowScrollY: tail.windowScrollY,
  });
  return tail;
}

/** Прокрутка к DOM-секции по offsetTop (надёжнее scrollIntoView на Lenis-сайтах). */
export async function scrollToDomSectionIndex(
  page: Page,
  domIndex: number,
  attr = "data-asw-section",
): Promise<number> {
  const attrJson = JSON.stringify(attr);
  const y = (await page.evaluate(
    `(idx) => {
      var a = ${attrJson};
      var el = document.querySelector("[" + a + '="' + idx + '"]');
      if (!el) return 0;
      var top = 0;
      var node = el;
      while (node) {
        top += node.offsetTop || 0;
        node = node.offsetParent;
      }
      return Math.max(0, top - 100);
    }`,
    domIndex,
  )) as number;

  await scrollPageToYVerified(page, y, `DOM section #${domIndex}`);
  return y;
}

const DISPATCH_WHEEL_SCRIPT = `(delta) => {
  var d = Math.max(1, Math.floor(delta));
  var ev = new WheelEvent("wheel", { deltaY: d, bubbles: true, cancelable: true });
  document.documentElement.dispatchEvent(ev);
  if (document.body) document.body.dispatchEvent(ev);
  window.dispatchEvent(ev);
}`;

/** Колёсико / клавиатура, если scrollTop / Lenis.scrollTo не сдвинули контент. */
export async function scrollPageToYWithWheel(page: Page, targetY: number): Promise<void> {
  const vp = page.viewportSize();
  const cx = Math.floor((vp?.width ?? 1440) / 2);
  const cy = Math.floor((vp?.height ?? 694) / 2);

  try {
    await page.mouse.move(cx, cy);
  } catch (e) {
    analyzeWarn("[Scroll] mouse.move недоступен — только wheel в DOM", String(e));
  }

  let safety = 0;
  while (safety < 80) {
    const m = await getScrollMetrics(page);
    if (m.effectiveScrollY >= targetY - 30) return;
    const step = Math.min(700, targetY - m.effectiveScrollY);
    if (step <= 0) break;

    try {
      await page.mouse.wheel(0, step);
    } catch {
      /* вкладка могла закрыться */
    }
    try {
      await page.evaluate(`(${DISPATCH_WHEEL_SCRIPT})(${JSON.stringify(step)})`);
    } catch {
      /* ignore */
    }

    await delay(60);
    const m2 = await getScrollMetrics(page);
    if (m2.effectiveScrollY <= m.effectiveScrollY + 2) {
      try {
        await page.keyboard.press("PageDown");
        await delay(80);
      } catch {
        safety += 3;
      }
    }
    safety++;
  }
}

/**
 * Прокрутка до targetY с проверкой; при провале — wheel.
 */
export async function scrollPageToYVerified(
  page: Page,
  targetY: number,
  context: string,
): Promise<ScrollMetrics> {
  await scrollPageToY(page, targetY);
  await delay(120);
  let metrics = await getScrollMetrics(page);

  const tol = targetY <= 0 ? 5 : Math.max(60, targetY * 0.08);

  if (targetY < 80 && metrics.effectiveScrollY > 120) {
    analyzeWarn(`[Scroll] ${context}: нужен верх страницы, сейчас ${metrics.effectiveScrollY}`);
    return forceScrollToTopVerified(page);
  }

  if (targetY > 40 && metrics.effectiveScrollY < targetY - tol) {
    analyzeWarn(`[Scroll] ${context}: scrollTop не дошёл до ${targetY}`, {
      got: metrics.effectiveScrollY,
      windowScrollY: metrics.windowScrollY,
      rootScrollTop: metrics.rootScrollTop,
      mode: metrics.scrollMode,
    });
    try {
      await scrollPageToYWithWheel(page, targetY);
    } catch (e) {
      analyzeWarn(
        `[Scroll] ${context}: wheel/keyboard fallback`,
        e instanceof Error ? e.message : String(e),
      );
    }
    await delay(150);
    metrics = await getScrollMetrics(page);
    analyzeLog(`[Scroll] ${context}: после wheel`, {
      wanted: targetY,
      effectiveScrollY: metrics.effectiveScrollY,
    });
  }

  return metrics;
}

/** Y-позиции для lazy-load (по реальной высоте скролла). */
export async function getLazyScrollPositions(page: Page): Promise<number[]> {
  const m = await getScrollMetrics(page);
  const vh = m.clientHeight || 694;
  const step = Math.max(320, Math.floor(vh * 0.85));
  const ys: number[] = [];
  for (let y = 0; y <= m.maxScroll; y += step) ys.push(y);
  if (ys.length === 0 || ys[ys.length - 1] < m.maxScroll) ys.push(m.maxScroll);
  return ys;
}
