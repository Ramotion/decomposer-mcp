import { normalizeUrl, pageDirName, readCacheJson, siteDirName } from "./cache";
import { joinKey, listChildNames, writeCacheText } from "./store";
import type { PageTemplate, TemplateReport } from "./templates";

/** Больше новых съёмок — сайт «большой», модель обязана показать масштаб и спросить. */
export const LARGE_SITE_CAPTURES = 10;
export const DEFAULT_BATCH_SIZE = 5;
export const MAX_BATCH_SIZE = 10;
/** Примерно столько страниц с плитками помещается в один чат без перегрузки контекста. */
export const PAGES_PER_CHAT = 10;
export const DEFAULT_TOP = 10;
/** Повторяющиеся шаблоны рекомендуем целиком, если их не больше этого числа. */
const RECOMMEND_REPEATED_MAX = 25;

export type Scope = "all" | "repeated" | "top" | "patterns" | "urls";

export type StoredTemplates = TemplateReport & { savedAt: string };

export type PlanItem = {
  url: string;
  pattern: string | null;
  /** Сколько страниц сайта представляет этот шаблон. */
  pageCount: number;
  status: "pending" | "done" | "skipped";
  /** Разбор уже был в общем кэше: ни времени, ни токенов. */
  cached?: boolean;
  sectionCount?: number;
  doneAt?: string;
};

export type BatchRecord = {
  index: number;
  urls: string[];
  startedAt: string;
  completedAt?: string;
  /** Типов в каталоге на старте порции: по разнице видно, сколько нового дала порция. */
  typeCountAtStart: number;
  newCaptures: number;
};

export type PlanStatus = "active" | "checkpoint" | "stopped" | "done";

export type SitePlan = {
  schemaVersion: 1;
  site: string;
  siteUrl: string;
  createdAt: string;
  updatedAt: string;
  status: PlanStatus;
  scope: Scope;
  scopeLabel: string;
  batchSize: number;
  sitePageCount: number | null;
  items: PlanItem[];
  batches: BatchRecord[];
  /** URL текущей порции; снимать можно только их. */
  currentBatch: string[];
  pagesSinceChatHint: number;
  adviseNewChat: boolean;
  /** Разборы до этой даты считаются устаревшими и переснимаются (пользователь выбрал новый анализ). */
  reanalyseBefore?: string;
};

const templatesKey = (site: string) => joinKey(site, "templates.json");
const planKey = (site: string) => joinKey(site, "plan.json");

export async function saveTemplates(report: TemplateReport): Promise<string> {
  const site = siteDirName(report.siteUrl);
  const stored: StoredTemplates = { ...report, savedAt: new Date().toISOString() };
  await writeCacheText(templatesKey(site), JSON.stringify(stored, null, 2));
  return site;
}

export function readTemplates(site: string): Promise<StoredTemplates | null> {
  return readCacheJson<StoredTemplates>(templatesKey(site));
}

export function readPlan(site: string): Promise<SitePlan | null> {
  return readCacheJson<SitePlan>(planKey(site));
}

export async function writePlan(plan: SitePlan): Promise<void> {
  plan.updatedAt = new Date().toISOString();
  await writeCacheText(planKey(plan.site), JSON.stringify(plan, null, 2));
}

/**
 * Какие из адресов уже разобраны в общем кэше. Один листинг сайта плюс чтение только найденных папок.
 * reanalyseBefore: разборы старше этой даты не считаются, их нужно переснять.
 */
export async function analysedUrls(site: string, urls: string[], reanalyseBefore?: string): Promise<Set<string>> {
  const dirs = new Set(await listChildNames(site));
  const found = new Set<string>();
  const cutoff = reanalyseBefore ? Date.parse(reanalyseBefore) : Number.NaN;
  for (const url of urls) {
    const dir = pageDirName(url);
    if (!dirs.has(dir)) continue;
    const analysis = await readCacheJson<{ savedAt?: string }>(joinKey(site, dir, "analysis.json"));
    if (!analysis) continue;
    if (Number.isFinite(cutoff) && Date.parse(analysis.savedAt ?? "") < cutoff) continue;
    found.add(url);
  }
  return found;
}

/** Самые старые разборы сайта среди адресов: для подсказки «кэш от такого-то числа». */
export async function analysisDates(site: string, urls: string[]): Promise<Map<string, string>> {
  const dirs = new Set(await listChildNames(site));
  const dates = new Map<string, string>();
  for (const url of urls) {
    const dir = pageDirName(url);
    if (!dirs.has(dir)) continue;
    const analysis = await readCacheJson<{ savedAt?: string }>(joinKey(site, dir, "analysis.json"));
    if (analysis?.savedAt) dates.set(url, analysis.savedAt);
  }
  return dates;
}

function range(low: number, high: number): string {
  return low === high ? `${low}` : `${low}–${high}`;
}

function thousands(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}k` : `${value}`;
}

export type Estimate = {
  newCaptures: number;
  captureMinutes: string;
  imagesInChat: string;
  inputTokens: string;
  chats: number;
};

/**
 * Прикидка прогона, а не стоимости вёрстки.
 * Страница: 6–12 плиток по ~1–1.6k токенов плюс ~8–14 миниатюр секций в каталоге по ~0.3–0.5k.
 */
export function estimate(newCaptures: number): Estimate {
  const n = Math.max(0, newCaptures);
  return {
    newCaptures: n,
    captureMinutes: range(Math.ceil((n * 20) / 60), Math.ceil(n)),
    imagesInChat: n === 0 ? "0" : `about ${range(n * 14, n * 26)}`,
    inputTokens:
      n === 0
        ? "0"
        : `about ${thousands(n * 8_400)}–${thousands(n * 26_200)} (rough estimate, depends on the model)`,
    chats: n === 0 ? 0 : Math.max(1, Math.ceil(n / PAGES_PER_CHAT)),
  };
}

export function templatesForScope(
  templates: PageTemplate[],
  scope: Exclude<Scope, "urls">,
  options: { top?: number; patterns?: string[] } = {},
): PageTemplate[] {
  switch (scope) {
    case "all":
      return templates;
    case "repeated":
      return templates.filter((template) => template.pattern === "/" || template.pageCount >= 2);
    case "top":
      return templates.slice(0, Math.max(1, options.top ?? DEFAULT_TOP));
    case "patterns": {
      const wanted = options.patterns ?? [];
      const byPattern = new Map(templates.map((template) => [template.pattern, template]));
      const unknown = wanted.filter((pattern) => !byPattern.has(pattern));
      if (unknown.length > 0) throw new Error(`unknown template patterns: ${unknown.join(", ")}`);
      return wanted.map((pattern) => byPattern.get(pattern)!);
    }
  }
}

export type ScopeOption = {
  scope: Scope | "url";
  label: string;
  templates: number;
  pagesCovered: number;
  coveragePercent: number;
  cachedPages: number;
  estimate: Estimate;
  warning?: string;
};

function percent(part: number, total: number): number {
  return total > 0 ? Math.round((part / total) * 1000) / 10 : 0;
}

function option(
  scope: ScopeOption["scope"],
  label: string,
  chosen: PageTemplate[],
  sitePages: number,
  cached: Set<string>,
): ScopeOption {
  const urls = chosen.map((template) => normalizeUrl(template.exampleUrl));
  const cachedPages = urls.filter((url) => cached.has(url)).length;
  const pagesCovered = chosen.reduce((sum, template) => sum + template.pageCount, 0);
  const result: ScopeOption = {
    scope,
    label,
    templates: chosen.length,
    pagesCovered,
    coveragePercent: percent(pagesCovered, sitePages),
    cachedPages,
    estimate: estimate(urls.length - cachedPages),
  };
  if (result.estimate.newCaptures > LARGE_SITE_CAPTURES * 3) {
    result.warning =
      `${result.estimate.newCaptures} new captures: about ${result.estimate.chats} chats and a lot of tokens. ` +
      "Most single-page templates add few new section types.";
  }
  return result;
}

export type ScaleSummary = {
  sitePages: number;
  templates: number;
  repeatedTemplates: number;
  singlePageTemplates: number;
  repeatedCoveragePercent: number;
  cachedTemplates: number;
  large: boolean;
  recommended: Scope | "url";
  recommendedReason: string;
  options: ScopeOption[];
};

/** Сводка масштаба и готовые варианты объёма для вопроса пользователю. */
export function scaleSummary(report: TemplateReport, requestedUrl: string, cached: Set<string>): ScaleSummary {
  const { templates, pageCount: sitePages } = report;
  const repeated = templatesForScope(templates, "repeated");
  const options: ScopeOption[] = [];

  const requested = normalizeUrl(requestedUrl);
  options.push({
    scope: "url",
    label: "Only the URL the user sent",
    templates: 1,
    pagesCovered: 1,
    coveragePercent: percent(1, sitePages),
    cachedPages: cached.has(requested) ? 1 : 0,
    estimate: estimate(cached.has(requested) ? 0 : 1),
  });

  const all = option("all", "Every template, one example page each", templates, sitePages, cached);
  if (repeated.length < templates.length && repeated.length > 0) {
    options.push(
      option("repeated", "The homepage and every template with 2+ pages", repeated, sitePages, cached),
    );
  }
  if (templates.length > DEFAULT_TOP && DEFAULT_TOP < repeated.length) {
    options.push(
      option("top", `The ${DEFAULT_TOP} largest templates`, templatesForScope(templates, "top"), sitePages, cached),
    );
  }
  options.push(all);
  options.push({
    scope: "patterns",
    label: "Templates the user picks from the list",
    templates: 0,
    pagesCovered: 0,
    coveragePercent: 0,
    cachedPages: 0,
    estimate: estimate(0),
  });

  const repeatedOption = options.find((item) => item.scope === "repeated");
  let recommended: Scope | "url";
  let recommendedReason: string;
  if (all.estimate.newCaptures <= LARGE_SITE_CAPTURES) {
    recommended = "all";
    recommendedReason = "The site is small: every template fits in one short run.";
  } else if (repeatedOption && repeatedOption.estimate.newCaptures <= RECOMMEND_REPEATED_MAX) {
    recommended = "repeated";
    recommendedReason =
      `${repeatedOption.templates} repeated templates cover ${repeatedOption.coveragePercent}% of the site's pages. ` +
      "Single-page templates are mostly one-off landing pages that add few new section types.";
  } else {
    recommended = "top";
    recommendedReason =
      `The site has many templates. Start with the ${DEFAULT_TOP} largest, look at the catalog, then decide whether to go on.`;
  }

  return {
    sitePages,
    templates: templates.length,
    repeatedTemplates: repeated.length,
    singlePageTemplates: templates.length - repeated.length,
    repeatedCoveragePercent: percent(
      repeated.reduce((sum, template) => sum + template.pageCount, 0),
      sitePages,
    ),
    cachedTemplates: templates.filter((template) => cached.has(normalizeUrl(template.exampleUrl))).length,
    large: all.estimate.newCaptures > LARGE_SITE_CAPTURES,
    recommended,
    recommendedReason,
    options,
  };
}

export function itemsFromTemplates(templates: PageTemplate[]): PlanItem[] {
  const seen = new Set<string>();
  const items: PlanItem[] = [];
  for (const template of templates) {
    const url = normalizeUrl(template.exampleUrl);
    if (seen.has(url)) continue;
    seen.add(url);
    items.push({ url, pattern: template.pattern, pageCount: template.pageCount, status: "pending" });
  }
  return items;
}

export function itemsFromUrls(urls: string[], templates: PageTemplate[] | null): PlanItem[] {
  const byExample = new Map((templates ?? []).map((template) => [normalizeUrl(template.exampleUrl), template]));
  const seen = new Set<string>();
  const items: PlanItem[] = [];
  for (const raw of urls) {
    const url = normalizeUrl(raw);
    if (seen.has(url)) continue;
    seen.add(url);
    const template = byExample.get(url);
    items.push({ url, pattern: template?.pattern ?? null, pageCount: template?.pageCount ?? 1, status: "pending" });
  }
  return items;
}

export function newPlan(input: {
  site: string;
  siteUrl: string;
  scope: Scope;
  scopeLabel: string;
  batchSize: number;
  sitePageCount: number | null;
  items: PlanItem[];
  reanalyseBefore?: string;
}): SitePlan {
  const now = new Date().toISOString();
  const { reanalyseBefore, ...rest } = input;
  return {
    schemaVersion: 1,
    ...rest,
    ...(reanalyseBefore ? { reanalyseBefore } : {}),
    createdAt: now,
    updatedAt: now,
    status: "active",
    batches: [],
    currentBatch: [],
    pagesSinceChatHint: 0,
    adviseNewChat: false,
  };
}

export function pendingUrls(plan: SitePlan): string[] {
  return plan.items.filter((item) => item.status === "pending").map((item) => item.url);
}

/**
 * Следующая порция. Уже разобранные в кэше страницы закрываются сразу и в размер порции не входят.
 * Пустая порция — план выполнен.
 */
export function releaseNextBatch(plan: SitePlan, cached: Set<string>, typeCountAtStart: number): string[] {
  const now = new Date().toISOString();
  for (const item of plan.items) {
    if (item.status === "pending" && cached.has(item.url)) {
      item.status = "done";
      item.cached = true;
      item.doneAt = now;
    }
  }
  const next = pendingUrls(plan).slice(0, plan.batchSize);
  plan.currentBatch = next;
  plan.adviseNewChat = false;
  if (next.length === 0) {
    plan.status = "done";
    return [];
  }
  plan.status = "active";
  plan.batches.push({ index: plan.batches.length + 1, urls: next, startedAt: now, typeCountAtStart, newCaptures: 0 });
  return next;
}

export function batchRemaining(plan: SitePlan): string[] {
  const pending = new Set(pendingUrls(plan));
  return plan.status === "active" ? plan.currentBatch.filter((url) => pending.has(url)) : [];
}

export type MarkResult = {
  inPlan: boolean;
  batchIndex: number | null;
  batchRemaining: string[];
  batchComplete: boolean;
  planComplete: boolean;
};

/** Страница разобрана: отмечаем в плане, закрываем порцию и ставим контрольную точку. */
export function markDone(
  plan: SitePlan,
  url: string,
  info: { cached: boolean; sectionCount: number },
): MarkResult {
  const item = plan.items.find((entry) => entry.url === url);
  const batch = plan.batches.at(-1) ?? null;
  const inBatch = plan.currentBatch.includes(url);
  if (!item) {
    return { inPlan: false, batchIndex: null, batchRemaining: batchRemaining(plan), batchComplete: false, planComplete: false };
  }

  if (item.status === "pending") {
    item.status = "done";
    item.cached = info.cached;
    item.sectionCount = info.sectionCount;
    item.doneAt = new Date().toISOString();
    if (!info.cached) {
      plan.pagesSinceChatHint++;
      if (batch && inBatch) batch.newCaptures++;
    }
  }

  const remaining = batchRemaining(plan);
  let batchComplete = false;
  if (plan.status === "active" && inBatch && remaining.length === 0) {
    batchComplete = true;
    if (batch) batch.completedAt = new Date().toISOString();
    plan.status = pendingUrls(plan).length > 0 ? "checkpoint" : "done";
    if (plan.pagesSinceChatHint >= PAGES_PER_CHAT) {
      plan.adviseNewChat = true;
      plan.pagesSinceChatHint = 0;
    }
  }
  return {
    inPlan: true,
    batchIndex: batch?.index ?? null,
    batchRemaining: remaining,
    batchComplete,
    planComplete: plan.status === "done",
  };
}

export type CatalogSnapshot = { typeCount: number | null; pendingSections: number | null };

/** Контрольная точка: прогресс, покрытие, что дала последняя порция, что осталось. */
export function planReport(plan: SitePlan, catalog: CatalogSnapshot) {
  const done = plan.items.filter((item) => item.status === "done");
  const skipped = plan.items.filter((item) => item.status === "skipped").length;
  const pending = pendingUrls(plan);
  const pagesCovered = done.reduce((sum, item) => sum + item.pageCount, 0);
  const lastBatch = plan.batches.at(-1) ?? null;
  const completedBatches = plan.batches.filter((batch) => batch.completedAt).length;
  const catalogReady = catalog.typeCount !== null && catalog.pendingSections === 0;
  const newTypes =
    lastBatch?.completedAt && catalogReady ? Math.max(0, catalog.typeCount! - lastBatch.typeCountAtStart) : null;
  const lowYield = newTypes !== null && completedBatches >= 2 && newTypes <= 1;

  return {
    site: plan.site,
    status: plan.status,
    scope: plan.scopeLabel,
    batchSize: plan.batchSize,
    progress: {
      done: done.length,
      total: plan.items.length - skipped,
      remaining: pending.length,
      skipped,
      fromCache: done.filter((item) => item.cached).length,
    },
    siteCoverage:
      plan.sitePageCount && plan.sitePageCount > 0
        ? { pagesCovered, sitePages: plan.sitePageCount, percent: percent(pagesCovered, plan.sitePageCount) }
        : null,
    catalog: { types: catalog.typeCount, pendingSections: catalog.pendingSections },
    lastBatch: lastBatch
      ? {
          index: lastBatch.index,
          pages: lastBatch.urls.length,
          newCaptures: lastBatch.newCaptures,
          completed: Boolean(lastBatch.completedAt),
          newSectionTypes: newTypes,
        }
      : null,
    currentBatch: batchRemaining(plan),
    nextPages: plan.status === "active" ? [] : pending.slice(0, plan.batchSize),
    remainingEstimate: estimate(pending.length),
    lowYield,
    adviseNewChat: plan.adviseNewChat,
  };
}

export type PlanReport = ReturnType<typeof planReport>;
