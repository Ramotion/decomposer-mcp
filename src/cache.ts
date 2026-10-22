import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { normalizePageUrl } from "./engine/urlUtils";
import type { PageSkeleton } from "./skeleton";
import {
  diskPath,
  joinKey,
  listChildNames,
  publishTree,
  readCacheText,
  removeStage,
  writeCacheText,
  writeLocalText,
} from "./store";

export type TileMeta = {
  index: number;
  file: string;
  topPx: number;
  bottomPx: number;
  topPercent: number;
  bottomPercent: number;
};

export type CaptureMeta = {
  schemaVersion: 1;
  requestedUrl: string;
  pageUrl: string;
  title: string;
  capturedAt: string;
  viewportWidth: number;
  pageHeight: number;
  truncated: boolean;
  pageImage: string;
  tiles: TileMeta[];
  /** Каркас страницы для проверки актуальности; у старых снимков его нет. */
  skeleton?: PageSkeleton;
};

export type SavedSection = {
  /** Стабильный id секции для каталога; меняется при пересохранении разбора страницы. */
  id?: string;
  index: number;
  caption: string;
  summary?: string;
  /** Только разметка: сетка, колонки, порядок элементов. Без текста и содержимого картинок. */
  layout?: string;
  topPercent: number;
  bottomPercent: number;
  imageFile: string;
};

export type Analysis = {
  schemaVersion: 1;
  pageUrl: string;
  savedAt: string;
  model: string | null;
  sectionCount: number;
  sections: SavedSection[];
};

export function normalizeUrl(raw: string): string {
  const normalized = normalizePageUrl(raw);
  if (!normalized) throw new Error(`invalid url: ${raw}`);
  return normalized;
}

const MAX_SLUG_LENGTH = 80;

/** Хвост из хэша URL: отличает страницы, у которых после очистки совпал slug (регистр, query, спецсимволы). */
export function cacheKey(url: string): string {
  return createHash("sha256").update(normalizeUrl(url)).digest("hex").slice(0, 8);
}

function toDirSafe(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._]+|[._]+$/g, "");
}

/** Папка сайта: хост с портом, например `www.example.com` или `localhost_3000`. */
export function siteDirName(url: string): string {
  const u = new URL(normalizeUrl(url));
  return toDirSafe(u.host) || "site";
}

/** Папка страницы: путь и query читаемым slug плюс короткий хэш, например `case-studies_alomere-3f182e7d`. */
export function pageDirName(url: string): string {
  const u = new URL(normalizeUrl(url));
  let raw = `${u.pathname}${u.search}`.replace(/^\/+/, "");
  try {
    raw = decodeURIComponent(raw);
  } catch {
    /* битые %-последовательности оставляем как есть */
  }
  const slug = toDirSafe(raw.replace(/\//g, "_")).slice(0, MAX_SLUG_LENGTH) || "home";
  return `${slug}-${cacheKey(url)}`;
}

/** Сайт из URL или голого хоста (`advectus.net`): ключ папки, не путь на диске. */
export function siteKeyFromInput(site: string): string {
  const trimmed = site.trim();
  const url = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return siteDirName(url);
}

/**
 * id секции: страница + момент сохранения разбора + позиция.
 * Пересохранение страницы даёт новые id, и старые ссылки каталога становятся устаревшими.
 */
export function sectionIdFor(pageDir: string, savedAt: string, index: number): string {
  const hash = createHash("sha256").update(`${pageDir}|${savedAt}|${index}`).digest("hex").slice(0, 10);
  return `s_${hash}`;
}

/** Ключ объекта страницы, опционально с файлом внутри (`tiles/tile-0.jpg`). */
export function entryObjectKey(url: string, relativePath = ""): string {
  const base = joinKey(siteDirName(url), pageDirName(url));
  if (!relativePath) return base;
  return joinKey(base, relativePath);
}

/** Локальная папка страницы: кэш на диске или временная копия бакета. */
export function entryDir(url: string): string {
  return diskPath(entryObjectKey(url));
}

export async function ensureEntryDir(url: string): Promise<string> {
  const dir = entryDir(url);
  await mkdir(path.join(dir, "tiles"), { recursive: true });
  await mkdir(path.join(dir, "sections"), { recursive: true });
  return dir;
}

/** Новая съёмка: на бакете очищает только временную копию, уже залитые объекты не удаляет. */
export async function freshEntryDir(url: string): Promise<string> {
  await removeStage(entryObjectKey(url));
  return ensureEntryDir(url);
}

export async function readCacheJson<T>(key: string): Promise<T | null> {
  const text = await readCacheText(key);
  if (text == null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function readCapture(url: string): Promise<CaptureMeta | null> {
  return readCacheJson<CaptureMeta>(entryObjectKey(url, "capture.json"));
}

export function readAnalysis(url: string): Promise<Analysis | null> {
  return readCacheJson<Analysis>(entryObjectKey(url, "analysis.json"));
}

export async function writeCapture(url: string, meta: CaptureMeta): Promise<void> {
  await ensureEntryDir(url);
  await writeLocalText(entryObjectKey(url, "capture.json"), JSON.stringify(meta, null, 2));
  await publishTree(entryObjectKey(url));
}

export async function writeAnalysis(url: string, analysis: Analysis): Promise<void> {
  await ensureEntryDir(url);
  await writeCacheText(entryObjectKey(url, "analysis.json"), JSON.stringify(analysis, null, 2));
}

export type AnalysisSummary = {
  site: string;
  pageUrl: string;
  capturedAt: string | null;
  analysedAt: string | null;
  model: string | null;
  sectionCount: number | null;
};

/** Кэш: `<сайт>/<страница>/`. */
export async function listEntries(): Promise<AnalysisSummary[]> {
  const out: AnalysisSummary[] = [];
  for (const site of await listChildNames("")) {
    for (const page of await listChildNames(site)) {
      if (page === "catalog") continue;
      const capture = await readCacheJson<CaptureMeta>(joinKey(site, page, "capture.json"));
      const analysis = await readCacheJson<Analysis>(joinKey(site, page, "analysis.json"));
      const pageUrl = analysis?.pageUrl ?? capture?.pageUrl;
      if (!pageUrl) continue;
      out.push({
        site,
        pageUrl,
        capturedAt: capture?.capturedAt ?? null,
        analysedAt: analysis?.savedAt ?? null,
        model: analysis?.model ?? null,
        sectionCount: analysis?.sectionCount ?? null,
      });
    }
  }
  out.sort((a, b) => {
    const left = a.analysedAt ?? a.capturedAt ?? "";
    const right = b.analysedAt ?? b.capturedAt ?? "";
    return left < right ? 1 : left > right ? -1 : 0;
  });
  return out;
}
