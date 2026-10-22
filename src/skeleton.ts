/**
 * Каркас страницы для проверки актуальности кэша: крупные блоки сверху вниз и их устройство.
 * Без текста и имён классов: они меняются при каждой сборке сайта и при смене контента.
 */

export type SkeletonBlock = {
  top: number;
  height: number;
  /** Сколько элементов стоит в одном ряду у контента блока. */
  cols: number;
  rows: number;
  images: number;
  videos: number;
  buttons: number;
  headings: number;
  inputs: number;
  theme: "light" | "dark" | "image";
};

export type PageSkeleton = {
  version: 1;
  viewportWidth: number;
  blocks: SkeletonBlock[];
};

/** Выполняется в странице после заморозки анимаций, координаты — от верха документа. */
export const SKELETON_SCRIPT = `(() => {
  var vw = window.innerWidth || 1440;
  var vh = window.innerHeight || 900;
  var root = document.scrollingElement || document.documentElement;
  var sy = window.scrollY || root.scrollTop || 0;
  var MAX_BLOCKS = 80;
  var SKIP = { script: 1, style: 1, noscript: 1, template: 1, link: 1, meta: 1 };

  function rect(el) {
    var r = el.getBoundingClientRect();
    return { top: r.top + sy, bottom: r.bottom + sy, width: r.width, height: r.height };
  }
  function shown(el) {
    if (!el || el.nodeType !== 1 || SKIP[el.tagName.toLowerCase()]) return false;
    var st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
    if (st.position === "fixed") return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function kids(el) {
    var out = [];
    for (var i = 0; i < el.children.length; i++) if (shown(el.children[i])) out.push(el.children[i]);
    return out;
  }
  function wide(el) {
    var r = rect(el);
    return r.width >= vw * 0.5 && r.height >= 40;
  }
  function stacked(list) {
    if (list.length < 2) return false;
    var ok = 0;
    for (var i = 1; i < list.length; i++) {
      if (rect(list[i]).top >= rect(list[i - 1]).bottom - 8) ok++;
    }
    return ok >= (list.length - 1) * 0.7;
  }

  var blocks = [];
  function split(el, depth) {
    if (blocks.length >= MAX_BLOCKS) return;
    var list = kids(el).filter(wide);
    var own = rect(el);
    if (depth < 10 && list.length === 1 && rect(list[0]).height >= own.height * 0.8) {
      split(list[0], depth + 1);
      return;
    }
    if (depth < 10 && list.length >= 2 && stacked(list)) {
      for (var i = 0; i < list.length && blocks.length < MAX_BLOCKS; i++) {
        if (rect(list[i]).height > vh * 1.6 && depth < 9) split(list[i], depth + 1);
        else blocks.push(list[i]);
      }
      return;
    }
    blocks.push(el);
  }

  function layout(el) {
    var cur = el;
    for (var guard = 0; guard < 6; guard++) {
      var only = kids(cur).filter(function (c) { var r = rect(c); return r.width > 20 && r.height > 10; });
      if (only.length !== 1) break;
      cur = only[0];
    }
    var items = kids(cur).filter(function (c) { var r = rect(c); return r.width > 20 && r.height > 10; });
    var rows = [];
    for (var i = 0; i < items.length; i++) {
      var r = rect(items[i]);
      var placed = false;
      for (var j = 0; j < rows.length; j++) {
        if (r.top < rows[j].bottom - 4 && r.bottom > rows[j].top + 4) {
          rows[j].n++;
          rows[j].top = Math.min(rows[j].top, r.top);
          rows[j].bottom = Math.max(rows[j].bottom, r.bottom);
          placed = true;
          break;
        }
      }
      if (!placed) rows.push({ top: r.top, bottom: r.bottom, n: 1 });
    }
    var cols = 1;
    for (var k = 0; k < rows.length; k++) if (rows[k].n > cols) cols = rows[k].n;
    return { cols: Math.min(cols, 12), rows: Math.max(1, Math.min(rows.length, 30)) };
  }
  function count(el, selector, minWidth) {
    var list = el.querySelectorAll(selector);
    var n = 0;
    for (var i = 0; i < list.length && i < 400; i++) {
      var r = list[i].getBoundingClientRect();
      if (r.width >= minWidth && r.height > 0) n++;
    }
    return n;
  }
  function theme(el) {
    for (var cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      var st = window.getComputedStyle(cur);
      if (st.backgroundImage && st.backgroundImage !== "none" && cur === el) return "image";
      var m = (st.backgroundColor || "").match(/rgba?\\(([^)]+)\\)/);
      if (m) {
        var p = m[1].split(",").map(parseFloat);
        if (p.length < 4 || p[3] > 0.5) {
          var l = 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];
          return l < 100 ? "dark" : "light";
        }
      }
    }
    return "light";
  }

  if (document.body) split(document.body, 0);
  var out = [];
  for (var b = 0; b < blocks.length; b++) {
    var el = blocks[b];
    var r = rect(el);
    var l = layout(el);
    out.push({
      top: Math.round(r.top),
      height: Math.round(r.height),
      cols: l.cols,
      rows: l.rows,
      images: count(el, "img", 40),
      videos: count(el, "video, iframe", 80),
      buttons: count(el, "button, [role=button], input[type=submit], a[class*=btn], a[class*=button]", 1),
      headings: count(el, "h1, h2, h3", 1),
      inputs: count(el, "input:not([type=hidden]), textarea, select", 1),
      theme: theme(el)
    });
  }
  out.sort(function (a, b) { return a.top - b.top; });
  return { version: 1, viewportWidth: vw, blocks: out };
})()`;

function ratio(a: number, b: number): number {
  const high = Math.max(a, b);
  return high <= 0 ? 1 : Math.min(a, b) / high;
}

/** Счётчики сравниваем мягко: карточкой больше или меньше — почти не изменение. */
function soft(a: number, b: number): number {
  return ratio(a + 1, b + 1);
}

function blockSimilarity(a: SkeletonBlock, b: SkeletonBlock): number {
  const cols = a.cols === b.cols ? 1 : 0.5 * ratio(a.cols, b.cols);
  const counts =
    (soft(a.images, b.images) +
      soft(a.videos, b.videos) +
      soft(a.buttons, b.buttons) +
      soft(a.headings, b.headings) +
      soft(a.inputs, b.inputs) +
      soft(a.rows, b.rows)) /
    6;
  return 0.25 * cols + 0.15 * ratio(a.height, b.height) + 0.1 * (a.theme === b.theme ? 1 : 0) + 0.5 * counts;
}

function blocksIn(skeleton: PageSkeleton, top: number, bottom: number): SkeletonBlock[] {
  const span = Math.max(1, bottom - top);
  return skeleton.blocks.filter((block) => {
    const overlap = Math.min(block.top + block.height, bottom) - Math.max(block.top, top);
    return overlap > 0 && overlap >= Math.min(block.height, span) * 0.5;
  });
}

/** Похожесть устройства блоков в полосе страницы, 0..1. null — в полосе нет блоков ни там, ни там. */
export function compareSkeletonRange(
  before: PageSkeleton,
  after: PageSkeleton,
  top: number,
  bottom: number,
): number | null {
  const a = blocksIn(before, top, bottom);
  const b = blocksIn(after, top, bottom);
  if (a.length === 0 && b.length === 0) return null;
  if (a.length === 0 || b.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) sum += blockSimilarity(a[i], b[i]);
  return sum / Math.max(a.length, b.length);
}
