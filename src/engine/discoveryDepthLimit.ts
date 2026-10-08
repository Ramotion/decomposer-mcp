import { analyzeLog } from "./logger";
import type { DiscoveredPage } from "./discoverPages";
import { normalizePageUrl } from "./urlUtils";

/** 1-й уровень — без лимита; на каждого родителя (2-й и 3-й уровень) — не больше этого числа детей. */
export const MAX_CHILDREN_PER_PARENT = 10;

/** Макс. глубина pathname относительно главной (0 = главная, 1–3 = уровни). */
export const MAX_DISCOVERY_DEPTH = 3;

/** Сегменты pathname относительно главной (пустой массив = сама главная). */
export function relativePathSegments(url: string, homeUrl: string): string[] | null {
  try {
    const home = new URL(homeUrl);
    const u = new URL(url);
    if (home.origin !== u.origin) return null;

    const homeSegs = home.pathname.split("/").filter(Boolean);
    const urlSegs = u.pathname.split("/").filter(Boolean);

    if (urlSegs.length < homeSegs.length) return null;
    for (let i = 0; i < homeSegs.length; i++) {
      if (urlSegs[i] !== homeSegs[i]) return null;
    }
    return urlSegs.slice(homeSegs.length);
  } catch {
    return null;
  }
}

function urlWithRelativeSegments(homeUrl: string, segments: string[]): string | null {
  try {
    const home = new URL(homeUrl);
    const homeSegs = home.pathname.split("/").filter(Boolean);
    const pathname = "/" + [...homeSegs, ...segments].join("/");
    return normalizePageUrl(pathname, home.origin);
  } catch {
    return null;
  }
}

function parentRelativeSegments(rel: string[]): string[] | null {
  if (rel.length === 0) return null;
  return rel.slice(0, -1);
}

function capChildrenPerParent(
  childrenByParent: Map<string, DiscoveredPage[]>,
  allowedParents: Set<string>,
): { kept: DiscoveredPage[]; keptParentUrls: Set<string>; droppedNoParent: number; droppedOverCap: number } {
  const kept: DiscoveredPage[] = [];
  const keptParentUrls = new Set<string>();
  let droppedNoParent = 0;
  let droppedOverCap = 0;

  for (const [parentUrl, children] of childrenByParent) {
    if (!allowedParents.has(parentUrl)) {
      droppedNoParent += children.length;
      continue;
    }
    children.sort((a, b) => a.url.localeCompare(b.url));
    const slice = children.slice(0, MAX_CHILDREN_PER_PARENT);
    droppedOverCap += Math.max(0, children.length - slice.length);
    kept.push(...slice);
    for (const c of slice) keptParentUrls.add(c.url);
  }

  return { kept, keptParentUrls, droppedNoParent, droppedOverCap };
}

/**
 * Главная + все URL 1-го уровня + до 10 детей на родителя для 2-го и 3-го уровней.
 * Глубже 3-го уровня — отбрасываются.
 */
export function applyDiscoveryDepthLimit(
  homeUrl: string,
  pages: DiscoveredPage[],
): DiscoveredPage[] {
  const normalizedHome = normalizePageUrl(homeUrl);
  if (!normalizedHome) return pages;

  const byUrl = new Map<string, DiscoveredPage>();
  for (const p of pages) {
    const n = normalizePageUrl(p.url, normalizedHome);
    if (n) byUrl.set(n, { ...p, url: n });
  }

  const level0: DiscoveredPage[] = [];
  const level1: DiscoveredPage[] = [];
  const byDepth = new Map<number, Map<string, DiscoveredPage[]>>();

  let droppedDeep = 0;

  for (const page of byUrl.values()) {
    const rel = relativePathSegments(page.url, normalizedHome);
    if (rel === null) continue;

    const depth = rel.length;
    if (depth === 0) {
      level0.push(page);
      continue;
    }
    if (depth === 1) {
      level1.push(page);
      continue;
    }
    if (depth > MAX_DISCOVERY_DEPTH) {
      droppedDeep += 1;
      continue;
    }

    const parentRel = parentRelativeSegments(rel);
    if (!parentRel) continue;
    const parentUrl = urlWithRelativeSegments(normalizedHome, parentRel);
    if (!parentUrl) continue;

    let bucket = byDepth.get(depth);
    if (!bucket) {
      bucket = new Map();
      byDepth.set(depth, bucket);
    }
    const list = bucket.get(parentUrl) ?? [];
    list.push(page);
    bucket.set(parentUrl, list);
  }

  const result: DiscoveredPage[] = [...level0];
  level1.sort((a, b) => a.url.localeCompare(b.url));
  result.push(...level1);

  const level1Urls = new Set(level1.map((p) => p.url));
  let allowedParents = level1Urls;
  let droppedL2NoParent = 0;
  let droppedL2OverCap = 0;
  let droppedL3NoParent = 0;
  let droppedL3OverCap = 0;

  const level2Bucket = byDepth.get(2);
  if (level2Bucket) {
    const l2 = capChildrenPerParent(level2Bucket, allowedParents);
    result.push(...l2.kept);
    droppedL2NoParent = l2.droppedNoParent;
    droppedL2OverCap = l2.droppedOverCap;
    allowedParents = l2.keptParentUrls;
  } else {
    allowedParents = new Set();
  }

  const level3Bucket = byDepth.get(3);
  if (level3Bucket) {
    const l3 = capChildrenPerParent(level3Bucket, allowedParents);
    result.push(...l3.kept);
    droppedL3NoParent = l3.droppedNoParent;
    droppedL3OverCap = l3.droppedOverCap;
  }

  if (level0.length === 0) {
    result.unshift({ url: normalizedHome, source: "homepage" });
  }

  result.sort((a, b) => a.url.localeCompare(b.url));

  analyzeLog("discover: фильтр глубины", {
    kept: result.length,
    level1: level1.length,
    maxDepth: MAX_DISCOVERY_DEPTH,
    maxChildrenPerParent: MAX_CHILDREN_PER_PARENT,
    droppedDeep,
    droppedL2NoParent,
    droppedL2OverCap,
    droppedL3NoParent,
    droppedL3OverCap,
  });

  return result;
}
