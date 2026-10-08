import type { Page } from "playwright";
import { analyzeLog } from "./logger";

export type HidePageChromeResult = {
  /** Всего элементов chrome, скрытых на странице */
  hidden: number;
  /** Скрыто на этом вызове (например, nav появился снова после scroll) */
  newlyHidden: number;
};

/**
 * Скрывает sticky/fixed шапку и навигацию в верхней части viewport перед скриншотом.
 * Идемпотентно: повторные вызовы не дублируют скрытие; новые элементы после scroll — скрываются снова.
 */
const HIDE_STICKY_PAGE_CHROME_SCRIPT = `(() => {
  var vw = window.innerWidth;
  var vh = window.innerHeight;
  var maxTop = Math.min(150, Math.floor(vh * 0.2));
  var maxH = Math.min(260, Math.floor(vh * 0.32));
  var minW = Math.max(180, vw * 0.3);
  var newlyHidden = 0;

  if (!window.__aswChromeHiddenCount) window.__aswChromeHiddenCount = 0;

  function isSuppressed(el) {
    return el.getAttribute && el.getAttribute("data-asw-chrome-hidden") === "1";
  }

  function hideEl(el) {
    if (!el || el.nodeType !== 1 || isSuppressed(el)) return;
    var tag = (el.tagName || "").toLowerCase();
    if (tag === "html" || tag === "body" || tag === "main" || tag === "article") return;
    el.setAttribute("data-asw-chrome-hidden", "1");
    el.style.setProperty("visibility", "hidden", "important");
    el.style.setProperty("opacity", "0", "important");
    el.style.setProperty("pointer-events", "none", "important");
    window.__aswChromeHiddenCount++;
    newlyHidden++;
  }

  function looksLikeChrome(el, tag, r, st) {
    var role = el.getAttribute("role") || "";
    var cls = typeof el.className === "string" ? el.className : "";
    var id = el.id || "";
    var blob = (cls + " " + id).toLowerCase();
    if (tag === "header" || tag === "nav") return true;
    if (role === "banner" || role === "navigation") return true;
    if (/header|navbar|nav-bar|globalnav|site-header|top-bar|topnav|masthead/.test(blob)) return true;
    var z = parseInt(st.zIndex, 10);
    if (isNaN(z)) z = 0;
    if (r.top <= maxTop && r.width >= minW) return true;
    if (z >= 400 && r.top <= maxTop && r.height <= maxH) return true;
    return false;
  }

  function consider(el) {
    if (!el || el.nodeType !== 1 || isSuppressed(el)) return;
    var st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden") return;
    var pos = st.position;
    if (pos !== "fixed" && pos !== "sticky") return;
    var r = el.getBoundingClientRect();
    if (r.height < 6 || r.height > maxH) return;
    if (r.top > maxTop) return;
    if (r.width < minW && r.width < 160) return;
    var tag = (el.tagName || "").toLowerCase();
    if (!looksLikeChrome(el, tag, r, st)) return;
    hideEl(el);
  }

  var selectors = [
    "header",
    "nav",
    "[role='banner']",
    "[role='navigation']",
    "#globalnav",
    ".ac-globalnav",
    ".globalnav",
    "[class*='site-header']",
    "[class*='SiteHeader']",
    "[id*='site-header']",
    "[class*='navbar']",
    "[class*='nav-bar']",
  ];

  for (var s = 0; s < selectors.length; s++) {
    try {
      var list = document.querySelectorAll(selectors[s]);
      for (var i = 0; i < list.length; i++) consider(list[i]);
    } catch (e) {}
  }

  var all = document.body ? document.body.querySelectorAll("*") : [];
  var limit = Math.min(all.length, 10_000);
  for (var j = 0; j < limit; j++) {
    var n = all[j];
    var st2 = window.getComputedStyle(n);
    if (st2.position !== "fixed" && st2.position !== "sticky") continue;
    consider(n);
  }

  return { hidden: window.__aswChromeHiddenCount, newlyHidden: newlyHidden };
})()`;

export async function hideStickyPageChrome(page: Page): Promise<HidePageChromeResult> {
  const result = (await page.evaluate(HIDE_STICKY_PAGE_CHROME_SCRIPT)) as HidePageChromeResult;
  if (result.newlyHidden > 0) {
    analyzeLog("[capture] Скрыт sticky/fixed chrome для съёмки", {
      newlyHidden: result.newlyHidden,
      totalHidden: result.hidden,
    });
  }
  return result;
}
