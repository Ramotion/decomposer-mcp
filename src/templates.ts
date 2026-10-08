import { discoverPages } from "./engine/discoverPages";
import { normalizePageUrl } from "./engine/urlUtils";

const PAGINATION = /^(page|p|paged)$/i;
const LOCALES = new Set([
  "en", "de", "fr", "es", "it", "pt", "pt-br", "nl", "pl", "ru", "uk",
  "ja", "zh", "ko", "sv", "da", "fi", "no", "nb", "tr", "ar", "cs", "hu", "ro",
]);

export type PageTemplate = {
  pattern: string;
  pageCount: number;
  exampleUrl: string;
  examples: string[];
};

export type TemplateReport = {
  siteUrl: string;
  pageCount: number;
  templateCount: number;
  templates: PageTemplate[];
};

type PagePath = {
  url: string;
  urls: string[];
  segments: string[];
};

/** Убирает /page/2 и языковой префикс, если на сайте несколько языков. */
export function groupingSegments(url: string, locales: Set<string>): string[] | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  for (const key of ["page", "p", "paged"]) parsed.searchParams.delete(key);
  const segments = parsed.pathname.split("/").filter(Boolean);
  while (
    segments.length >= 2 &&
    PAGINATION.test(segments[segments.length - 2]) &&
    /^\d+$/.test(segments[segments.length - 1])
  ) {
    segments.splice(-2, 2);
  }
  if (segments.length > 0 && locales.has(segments[0].toLowerCase())) segments.shift();
  return segments;
}

function localesInUse(urls: string[]): Set<string> {
  const found = new Set<string>();
  for (const url of urls) {
    try {
      const first = new URL(url).pathname.split("/").filter(Boolean)[0];
      if (first && LOCALES.has(first.toLowerCase())) found.add(first.toLowerCase());
    } catch {
      /* пропускаем битый адрес */
    }
  }
  return found.size >= 2 ? found : new Set();
}

function isPrefix(segments: string[], others: PagePath[]): boolean {
  return others.some(
    (other) =>
      other.segments.length > segments.length &&
      segments.every((segment, index) => other.segments[index] === segment),
  );
}

function patternOf(segments: string[]): string {
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

type Group = {
  segments: string[];
  urls: string[];
};

/**
 * Страницы одного сайта → шаблоны по форме пути.
 * Верхний уровень остаётся как есть (/about и /contact — разные шаблоны).
 * Два и больше соседних адреса глубже (/work/firefox, /work/turo) схлопываются в /work/:slug.
 * Одинаковая форма глубже (/blog/news/a, /blog/tech/b) схлопывается в /blog/:slug/:slug.
 */
export function groupPageTemplates(urls: string[]): PageTemplate[] {
  const locales = localesInUse(urls);
  const unique = new Map<string, PagePath>();
  for (const raw of urls) {
    const segments = groupingSegments(raw, locales);
    if (!segments) continue;
    const key = segments.join("/");
    const entry = unique.get(key) ?? { url: raw, urls: [], segments };
    entry.urls.push(raw);
    unique.set(key, entry);
  }
  const pages = [...unique.values()];

  const groups: Group[] = [];
  const leaves = pages.filter((page) => !isPrefix(page.segments, pages));
  const byParent = new Map<string, PagePath[]>();
  for (const leaf of leaves) {
    const parent = leaf.segments.slice(0, -1).join("/");
    const list = byParent.get(parent) ?? [];
    list.push(leaf);
    byParent.set(parent, list);
  }
  for (const [parent, list] of byParent) {
    const parentSegments = parent ? parent.split("/") : [];
    if (parentSegments.length >= 1 && list.length >= 2) {
      groups.push({ segments: [...parentSegments, ":slug"], urls: list.flatMap((page) => page.urls) });
    } else {
      for (const page of list) groups.push({ segments: page.segments, urls: page.urls });
    }
  }
  for (const page of pages) {
    if (isPrefix(page.segments, pages)) groups.push({ segments: page.segments, urls: page.urls });
  }

  return toTemplates(collapseSameShape(groups));
}

/** /blog/news/:slug и /blog/tech/post — одна форма, шаблон /blog/:slug/:slug. Первый сегмент не трогаем. */
function collapseSameShape(groups: Group[]): Group[] {
  let current = groups;
  for (let guard = 0; guard < 6; guard++) {
    const consumed = new Set<Group>();
    const additions: Group[] = [];
    const buckets = new Map<string, Group[]>();
    for (const group of current) {
      if (group.segments.length < 2 || group.segments[0] === ":slug") continue;
      const key = `${group.segments[0]}\n${group.segments.length}`;
      const list = buckets.get(key) ?? [];
      list.push(group);
      buckets.set(key, list);
    }
    for (const list of buckets.values()) {
      if (list.length < 2) continue;
      for (const group of list) consumed.add(group);
      additions.push({
        segments: list[0].segments.map((_, index) => {
          const values = new Set(list.map((group) => group.segments[index]));
          return values.size === 1 ? [...values][0] : ":slug";
        }),
        urls: list.flatMap((group) => group.urls),
      });
    }
    if (additions.length === 0) break;
    current = [...current.filter((group) => !consumed.has(group)), ...additions];
  }
  return current;
}

function toTemplates(groups: Group[]): PageTemplate[] {
  const byPattern = new Map<string, string[]>();
  for (const group of groups) {
    const pattern = patternOf(group.segments);
    const list = byPattern.get(pattern) ?? [];
    for (const url of group.urls) if (!list.includes(url)) list.push(url);
    byPattern.set(pattern, list);
  }
  const templates = [...byPattern.entries()].map(([pattern, urls]) => {
    const sorted = [...urls].sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
    return { pattern, pageCount: sorted.length, exampleUrl: sorted[0], examples: sorted.slice(0, 3) };
  });
  templates.sort((a, b) => {
    if (a.pattern === "/") return -1;
    if (b.pattern === "/") return 1;
    return b.pageCount - a.pageCount || (a.pattern < b.pattern ? -1 : 1);
  });
  return templates;
}

export async function discoverTemplates(rawUrl: string): Promise<TemplateReport> {
  const siteUrl = normalizePageUrl(rawUrl);
  if (!siteUrl) throw new Error(`invalid url: ${rawUrl}`);
  const manifest = await discoverPages(siteUrl, { limitDepth: false });
  const templates = groupPageTemplates(manifest.pages.map((page) => page.url));
  return {
    siteUrl: manifest.homeUrl,
    pageCount: manifest.pages.length,
    templateCount: templates.length,
    templates,
  };
}
