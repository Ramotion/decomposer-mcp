import type { Page } from "playwright";

/** События scroll — триггер Intersection Observer / AOS / GSAP ScrollTrigger. */
const DISPATCH_SCROLL_EVENTS_SCRIPT = `(() => {
  try {
    window.dispatchEvent(new Event("scroll", { bubbles: true }));
    document.dispatchEvent(new Event("scroll", { bubbles: true }));
    document.documentElement.dispatchEvent(new Event("scroll", { bubbles: true }));
    if (document.body) document.body.dispatchEvent(new Event("scroll", { bubbles: true }));
  } catch (e) {}
})()`;

/** Не поднимать opacity у полноэкранных шторок меню: иначе они закрывают страницу. */
const SKIP_OVERLAY_GUARD = `function aswSkipOverlay(n) {
  var cls = typeof n.className === "string" ? n.className.toLowerCase() : "";
  var id = (n.id || "").toLowerCase();
  return /overlay|backdrop|preloader|modal|cookie/.test(cls + " " + id);
}`;

/** В viewport: отключить анимации и показать контент (fade-in / opacity). */
const FREEZE_VIEWPORT_VISUALS_SCRIPT = `(() => {
  ${SKIP_OVERLAY_GUARD}
  var vh = window.innerHeight;
  var vw = window.innerWidth;
  var nodes = document.body ? document.body.querySelectorAll("*") : [];
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n || n.nodeType !== 1) continue;
    if (aswSkipOverlay(n)) {
      n.style.setProperty("opacity", "0", "important");
      n.style.setProperty("visibility", "hidden", "important");
      continue;
    }
    var r = n.getBoundingClientRect();
    if (r.bottom < -20 || r.top > vh + 20 || r.right < -20 || r.left > vw + 20) continue;
    n.style.setProperty("animation", "none", "important");
    n.style.setProperty("transition", "none", "important");
    n.style.setProperty("opacity", "1", "important");
    n.style.setProperty("visibility", "visible", "important");
    n.style.setProperty("filter", "none", "important");
    n.style.setProperty("backdrop-filter", "none", "important");
    n.style.setProperty("-webkit-backdrop-filter", "none", "important");
  }
})()`;

/** То же для одного DOM-узла секции (перед PNG/MP4). */
export const FREEZE_ELEMENT_VISUALS_SCRIPT = `(el) => {
  function aswSkipOverlay(n) {
    var cls = typeof n.className === "string" ? n.className.toLowerCase() : "";
    var id = (n.id || "").toLowerCase();
    return /overlay|backdrop|preloader|modal|cookie/.test(cls + " " + id);
  }
  var list = [el];
  var all = el.querySelectorAll("*");
  for (var i = 0; i < all.length; i++) list.push(all[i]);
  for (var j = 0; j < list.length; j++) {
    var n = list[j];
    if (!n || n.nodeType !== 1 || aswSkipOverlay(n)) continue;
    n.style.setProperty("animation", "none", "important");
    n.style.setProperty("transition", "none", "important");
    n.style.setProperty("opacity", "1", "important");
    n.style.setProperty("visibility", "visible", "important");
    n.style.setProperty("filter", "none", "important");
    n.style.setProperty("backdrop-filter", "none", "important");
    n.style.setProperty("-webkit-backdrop-filter", "none", "important");
  }
}`;

export async function dispatchScrollRevealEvents(page: Page): Promise<void> {
  await page.evaluate(DISPATCH_SCROLL_EVENTS_SCRIPT);
}

export async function freezeViewportVisuals(page: Page): Promise<void> {
  await page.evaluate(FREEZE_VIEWPORT_VISUALS_SCRIPT);
}
