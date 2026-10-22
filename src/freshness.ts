import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import sharp from "sharp";
import {
  type Analysis,
  type CaptureMeta,
  entryObjectKey,
  normalizeUrl,
  readAnalysis,
  readCacheJson,
  readCapture,
  siteDirName,
} from "./cache";
import { probePage } from "./capture";
import { analyzeLog } from "./engine/logger";
import { compareSkeletonRange } from "./skeleton";
import { materialize, writeCacheText } from "./store";

/** Анализ старше стольких дней проверяем на актуальность. */
export const STALE_DAYS = Math.max(1, Number(process.env.SECTION_STALE_DAYS) || 30);
/** Сравниваем столько верхних секций; совсем низкие полоски вроде меню пропускаем. */
const SECTIONS_TO_CHECK = 3;
const MIN_SECTION_PX = 120;
/** Сравнение глядит в эту часть страницы: дальше обычно уже другие секции. */
const PROBE_MAX_HEIGHT = 4_500;
/** Похожесть 0..1: выше — тот же макет, ниже — изменился, между — решает модель по превью. */
const SAME = 0.8;
const CHANGED = 0.55;
/** Профиль строится по уменьшенной картинке: детали текста и фото не влияют. */
const PROFILE_WIDTH = 96;
const PROFILE_ROW_PX = 8;

export type SectionCheck = {
  index: number;
  caption: string;
  topPx: number;
  bottomPx: number;
  similarity: number | null;
  verdict: "same" | "changed" | "unclear";
};

export type FreshnessVerdict = "same" | "changed" | "unclear" | "failed";

export type FreshnessRecord = {
  schemaVersion: 1;
  pageUrl: string;
  /** savedAt разбора, который проверяли: новый разбор делает запись неактуальной. */
  analysisSavedAt: string;
  checkedAt: string;
  verdict: FreshnessVerdict;
  method: "skeleton+image" | "image";
  analysisAgeDays: number;
  sections: SectionCheck[];
  error?: string;
};

export type FreshnessPreview = { caption: string; before: string; after: string };

export type FreshnessResult = {
  record: FreshnessRecord;
  /** Пары «было / стало» для спорных секций, base64 JPEG. */
  previews: FreshnessPreview[];
  /** Результат взят из прошлой проверки, страницу заново не снимали. */
  fromEarlierCheck: boolean;
};

function freshnessKey(url: string): string {
  return entryObjectKey(url, "freshness.json");
}

export function ageDays(iso: string, now = Date.now()): number {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? Math.floor((now - time) / 86_400_000) : Number.POSITIVE_INFINITY;
}

export function readFreshness(url: string): Promise<FreshnessRecord | null> {
  return readCacheJson<FreshnessRecord>(freshnessKey(url));
}

/**
 * Нужно ли проверять разбор: он старше порога, и после него не было проверки «макет тот же»
 * за последние STALE_DAYS дней.
 */
export function needsCheck(analysis: Analysis, record: FreshnessRecord | null, now = Date.now()): boolean {
  if (ageDays(analysis.savedAt, now) < STALE_DAYS) return false;
  if (!record || record.analysisSavedAt !== analysis.savedAt) return true;
  if (record.verdict === "failed") return ageDays(record.checkedAt, now) >= 1;
  if (record.verdict !== "same") return false;
  return ageDays(record.checkedAt, now) >= STALE_DAYS;
}

/** Последний вывод проверки для этого разбора, если он ещё действует. */
export function standingRecord(analysis: Analysis, record: FreshnessRecord | null): FreshnessRecord | null {
  return record && record.analysisSavedAt === analysis.savedAt ? record : null;
}

type Profile = { cols: number[]; rows: number[] };

/** Контурный профиль полосы: где идут вертикальные и горизонтальные границы блоков. */
async function profile(image: string, top: number, height: number, width: number): Promise<Profile> {
  const rowsCount = Math.max(4, Math.round(height / PROFILE_ROW_PX));
  const { data, info } = await sharp(image)
    .extract({ left: 0, top, width, height })
    .greyscale()
    .resize({ width: PROFILE_WIDTH, height: rowsCount, fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const cols = new Array<number>(w).fill(0);
  const rows = new Array<number>(h).fill(0);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = data[y * w + x];
      const dx = x + 1 < w ? Math.abs(v - data[y * w + x + 1]) : 0;
      const dy = y + 1 < h ? Math.abs(v - data[(y + 1) * w + x]) : 0;
      cols[x] += dy + dx;
      rows[y] += dx + dy;
    }
  }
  return { cols: normalise(cols), rows: normalise(rows) };
}

function normalise(values: number[]): number[] {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const centred = values.map((value) => value - mean);
  const norm = Math.sqrt(centred.reduce((sum, value) => sum + value * value, 0)) || 1;
  return centred.map((value) => value / norm);
}

function correlation(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return Math.max(0, Math.min(1, (sum + 1) / 2));
}

/** Похожесть полос картинок 0..1 по контурам, а не по пикселям: текст и фото внутри блоков почти не влияют. */
async function imageSimilarity(before: string, after: string, top: number, height: number, width: number) {
  const [a, b] = await Promise.all([profile(before, top, height, width), profile(after, top, height, width)]);
  return 0.6 * correlation(a.rows, b.rows) + 0.4 * correlation(a.cols, b.cols);
}

async function preview(image: string, top: number, height: number, width: number): Promise<string> {
  const buffer = await sharp(image)
    .extract({ left: 0, top, width, height })
    .resize({ width: 480, height: 420, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 64 })
    .toBuffer();
  return buffer.toString("base64");
}

function verdictOf(similarity: number | null): SectionCheck["verdict"] {
  if (similarity === null) return "unclear";
  if (similarity >= SAME) return "same";
  if (similarity < CHANGED) return "changed";
  return "unclear";
}

/** Верхние секции разбора, которые сравниваем: пропускаем узкие полоски. */
function sectionsToCheck(analysis: Analysis, capture: CaptureMeta) {
  const ranges = analysis.sections
    .map((section) => ({
      index: section.index,
      caption: section.caption,
      topPx: Math.round((section.topPercent / 100) * capture.pageHeight),
      bottomPx: Math.round((section.bottomPercent / 100) * capture.pageHeight),
    }))
    .filter((range) => range.bottomPx - range.topPx >= MIN_SECTION_PX && range.topPx < PROBE_MAX_HEIGHT);
  return ranges.slice(0, SECTIONS_TO_CHECK);
}

/**
 * Снимает верх страницы заново и сравнивает первые секции с кэшем.
 * Пиксели в пикселях от верха: верхние секции не сдвигаются, если страница стала длиннее.
 */
export async function checkFreshness(url: string): Promise<FreshnessResult | null> {
  const normalized = normalizeUrl(url);
  const analysis = await readAnalysis(normalized);
  const capture = await readCapture(normalized);
  if (!analysis || !capture) return null;
  const ranges = sectionsToCheck(analysis, capture);
  const age = ageDays(analysis.savedAt);
  const base: Omit<FreshnessRecord, "verdict" | "method" | "sections"> = {
    schemaVersion: 1,
    pageUrl: analysis.pageUrl,
    analysisSavedAt: analysis.savedAt,
    checkedAt: new Date().toISOString(),
    analysisAgeDays: age,
  };

  const tmp = path.join(os.tmpdir(), "section-decompose-freshness", `${siteDirName(normalized)}-${Date.now()}`);
  try {
    if (ranges.length === 0) throw new Error("the cached analysis has no sections to compare");
    const before = await materialize(entryObjectKey(normalized, capture.pageImage));
    const bottom = Math.min(PROBE_MAX_HEIGHT, Math.max(...ranges.map((range) => range.bottomPx)) + 200);
    const live = await probePage(normalized, tmp, bottom);
    const [beforeInfo, afterInfo] = await Promise.all([sharp(before).metadata(), sharp(live.imagePath).metadata()]);
    const width = Math.min(beforeInfo.width ?? 0, afterInfo.width ?? 0);
    const limit = Math.min(beforeInfo.height ?? 0, afterInfo.height ?? 0);

    const checks: SectionCheck[] = [];
    const previews: FreshnessPreview[] = [];
    for (const range of ranges) {
      const top = Math.min(range.topPx, Math.max(0, limit - 1));
      const height = Math.min(range.bottomPx, limit) - top;
      let similarity: number | null = null;
      if (height >= MIN_SECTION_PX / 2 && width > 0) {
        const picture = await imageSimilarity(before, live.imagePath, top, height, width);
        const structure =
          capture.skeleton && live.skeleton
            ? compareSkeletonRange(capture.skeleton, live.skeleton, range.topPx, range.bottomPx)
            : null;
        similarity = Math.round((structure === null ? picture : 0.55 * structure + 0.45 * picture) * 100) / 100;
      }
      const verdict = verdictOf(similarity);
      checks.push({ ...range, similarity, verdict });
      if (verdict !== "same" && height > 0 && width > 0) {
        previews.push({
          caption: range.caption,
          before: await preview(before, top, height, width),
          after: await preview(live.imagePath, top, height, width),
        });
      }
    }

    const changed = checks.filter((check) => check.verdict === "changed").length;
    const unclear = checks.filter((check) => check.verdict === "unclear").length;
    const verdict: FreshnessVerdict =
      changed >= Math.min(2, checks.length) || (changed >= 1 && unclear >= 1)
        ? "changed"
        : changed === 0 && unclear === 0
          ? "same"
          : "unclear";
    const record: FreshnessRecord = {
      ...base,
      verdict,
      method: capture.skeleton && live.skeleton ? "skeleton+image" : "image",
      sections: checks,
    };
    await writeCacheText(freshnessKey(normalized), JSON.stringify(record, null, 2));
    analyzeLog("freshness: готово", { url: normalized, verdict, sections: checks.map((check) => check.similarity) });
    return { record, previews: verdict === "same" ? [] : previews, fromEarlierCheck: false };
  } catch (error) {
    const record: FreshnessRecord = {
      ...base,
      verdict: "failed",
      method: "image",
      sections: [],
      error: error instanceof Error ? error.message : String(error),
    };
    await writeCacheText(freshnessKey(normalized), JSON.stringify(record, null, 2));
    analyzeLog("freshness: проверка не удалась", record.error);
    return { record, previews: [], fromEarlierCheck: false };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Свежесть разбора без новой съёмки: возраст и последний вывод, если он был. */
export async function freshnessStatus(url: string) {
  const normalized = normalizeUrl(url);
  const analysis = await readAnalysis(normalized);
  if (!analysis) return null;
  const record = await readFreshness(normalized);
  const standing = standingRecord(analysis, record);
  return {
    pageUrl: analysis.pageUrl,
    analysedAt: analysis.savedAt,
    ageDays: ageDays(analysis.savedAt),
    staleAfterDays: STALE_DAYS,
    stale: ageDays(analysis.savedAt) >= STALE_DAYS,
    needsCheck: needsCheck(analysis, record),
    lastCheck: standing
      ? { checkedAt: standing.checkedAt, verdict: standing.verdict, sections: standing.sections }
      : null,
  };
}