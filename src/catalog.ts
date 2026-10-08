import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import sharp from "sharp";
import { type Analysis, type CaptureMeta, readCacheJson, sectionIdFor } from "./cache";
import { diskPath, joinKey, listChildNames, materialize, publishFile, writeCacheText } from "./store";

/** Миниатюры секций для модели: влезают в контекст пачкой по 20. */
const THUMB_MAX_WIDTH = 480;
const THUMB_MAX_HEIGHT = 560;
const THUMB_JPEG_QUALITY = 68;

export type SectionKind = "header" | "footer" | "section";

export type SiteSection = {
  id: string;
  pageUrl: string;
  pageDir: string;
  index: number;
  caption: string;
  summary?: string;
  layout?: string;
  topPercent: number;
  bottomPercent: number;
  /** Ключ вырезанной картинки в кэше, например `site/page/sections/section-0.png`. */
  imagePath: string;
};

export type CatalogOccurrence = {
  sectionId: string;
  pageUrl: string;
  index: number;
  caption: string;
  variant?: string;
};

export type CatalogType = {
  key: string;
  name: string;
  kind: SectionKind;
  layout: string;
  variants: string[];
  /** Эталонная картинка внутри папки сайта, переживает пересъёмку страниц. */
  referenceImage: string;
  occurrences: CatalogOccurrence[];
};

export type Catalog = {
  schemaVersion: 1;
  site: string;
  createdAt: string;
  updatedAt: string;
  models: string[];
  typeCount: number;
  occurrenceCount: number;
  types: CatalogType[];
};

export type SiteState = {
  site: string;
  siteKey: string;
  sections: SiteSection[];
  analysedPages: string[];
  /** Сняты, но не разобраны: в каталог не попадут, пока модель их не разберёт. */
  unanalysedPages: string[];
};

export function readCatalog(siteKey: string): Promise<Catalog | null> {
  return readCacheJson<Catalog>(joinKey(siteKey, "catalog.json"));
}

/** Все сохранённые секции сайта; старые разборы без id получают детерминированный id. */
export async function collectSiteSections(siteKey: string): Promise<SiteState> {
  const sections: SiteSection[] = [];
  const analysedPages: string[] = [];
  const unanalysedPages: string[] = [];

  for (const pageDir of await listChildNames(siteKey)) {
    if (pageDir === "catalog") continue;
    const pageKey = joinKey(siteKey, pageDir);
    const analysis = await readCacheJson<Analysis>(joinKey(pageKey, "analysis.json"));
    if (!analysis) {
      const capture = await readCacheJson<CaptureMeta>(joinKey(pageKey, "capture.json"));
      if (capture) unanalysedPages.push(capture.pageUrl);
      continue;
    }
    analysedPages.push(analysis.pageUrl);
    for (const section of analysis.sections) {
      sections.push({
        id: section.id ?? sectionIdFor(pageDir, analysis.savedAt, section.index),
        pageUrl: analysis.pageUrl,
        pageDir,
        index: section.index,
        caption: section.caption,
        summary: section.summary,
        layout: section.layout,
        topPercent: section.topPercent,
        bottomPercent: section.bottomPercent,
        imagePath: joinKey(pageKey, section.imageFile),
      });
    }
  }

  sections.sort((a, b) => (a.pageUrl === b.pageUrl ? a.index - b.index : a.pageUrl < b.pageUrl ? -1 : 1));
  analysedPages.sort();
  unanalysedPages.sort();
  return { site: siteKey, siteKey, sections, analysedPages, unanalysedPages };
}

export type CatalogStatus = {
  catalog: Catalog | null;
  /** Секции, ещё не отнесённые ни к одному типу. */
  pending: SiteSection[];
  /** Ссылки каталога на секции, которых больше нет (страницу переразобрали). */
  staleOccurrences: number;
};

/** Сверяет каталог с текущими разборами: выкидывает устаревшие вхождения, находит новые секции. */
export function catalogStatus(state: SiteState, catalog: Catalog | null): CatalogStatus {
  const live = new Set(state.sections.map((section) => section.id));
  let staleOccurrences = 0;
  let cleaned: Catalog | null = null;

  if (catalog) {
    const types = catalog.types
      .map((type) => {
        const occurrences = type.occurrences.filter((occ) => live.has(occ.sectionId));
        staleOccurrences += type.occurrences.length - occurrences.length;
        return { ...type, occurrences };
      })
      .filter((type) => type.occurrences.length > 0);
    cleaned = withCounts({ ...catalog, types });
  }

  const assigned = new Set(cleaned?.types.flatMap((type) => type.occurrences.map((occ) => occ.sectionId)) ?? []);
  const pending = state.sections.filter((section) => !assigned.has(section.id));
  return { catalog: cleaned, pending, staleOccurrences };
}

function withCounts(catalog: Catalog): Catalog {
  return {
    ...catalog,
    typeCount: catalog.types.length,
    occurrenceCount: catalog.types.reduce((sum, type) => sum + type.occurrences.length, 0),
  };
}

export async function thumbnail(imageKey: string): Promise<string> {
  const buffer = await sharp(await materialize(imageKey))
    .resize({ width: THUMB_MAX_WIDTH, height: THUMB_MAX_HEIGHT, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: THUMB_JPEG_QUALITY })
    .toBuffer();
  return buffer.toString("base64");
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function uniqueKey(name: string, taken: Set<string>): string {
  const base = slugify(name) || `type-${createHash("sha256").update(name).digest("hex").slice(0, 6)}`;
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
  taken.add(key);
  return key;
}

export type TypeInput = {
  key?: string;
  name: string;
  kind?: SectionKind;
  layout: string;
  variants?: string[];
  sections: Array<{ id: string; variant?: string }>;
};

export type MergeResult = {
  catalog: Catalog;
  created: string[];
  extended: string[];
  moved: number;
  pendingLeft: number;
};

/**
 * Сливает группировку модели с каталогом.
 * key существующего типа дополняет его, без key заводится новый тип.
 * Секция всегда принадлежит одному типу: повторная привязка переносит её.
 */
export async function mergeCatalog(
  state: SiteState,
  inputs: TypeInput[],
  model: string | null,
): Promise<MergeResult> {
  const status = catalogStatus(state, await readCatalog(state.siteKey));
  const now = new Date().toISOString();
  const byId = new Map(state.sections.map((section) => [section.id, section]));

  const unknown = inputs.flatMap((input) => input.sections.map((s) => s.id)).filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    throw new Error(`unknown section ids: ${[...new Set(unknown)].join(", ")}; call build_catalog for current ids`);
  }

  const catalog: Catalog = status.catalog ?? {
    schemaVersion: 1,
    site: state.site,
    createdAt: now,
    updatedAt: now,
    models: [],
    typeCount: 0,
    occurrenceCount: 0,
    types: [],
  };
  const types = new Map(catalog.types.map((type) => [type.key, { ...type, occurrences: [...type.occurrences] }]));
  const taken = new Set(types.keys());
  const created: string[] = [];
  const extended: string[] = [];
  let moved = 0;

  const detach = (sectionId: string, exceptKey: string) => {
    for (const [key, type] of types) {
      if (key === exceptKey) continue;
      const before = type.occurrences.length;
      type.occurrences = type.occurrences.filter((occ) => occ.sectionId !== sectionId);
      if (type.occurrences.length !== before) moved++;
    }
  };

  await mkdir(diskPath(joinKey(state.siteKey, "catalog")), { recursive: true });

  for (const input of inputs) {
    if (input.key && !types.has(input.key)) {
      throw new Error(`unknown type key "${input.key}"; omit key to create a new type`);
    }
    let type = input.key ? types.get(input.key)! : undefined;
    if (!type) {
      const key = uniqueKey(input.name, taken);
      const first = byId.get(input.sections[0].id)!;
      const referenceImage = `catalog/${key}.png`;
      const referenceKey = joinKey(state.siteKey, referenceImage);
      await sharp(await materialize(first.imagePath)).png().toFile(diskPath(referenceKey));
      await publishFile(referenceKey);
      type = {
        key,
        name: input.name,
        kind: input.kind ?? "section",
        layout: input.layout,
        variants: [],
        referenceImage,
        occurrences: [],
      };
      types.set(key, type);
      created.push(key);
    } else {
      type.name = input.name || type.name;
      type.layout = input.layout || type.layout;
      if (input.kind) type.kind = input.kind;
      extended.push(type.key);
    }

    const variants = new Set([...type.variants, ...(input.variants ?? [])]);
    for (const ref of input.sections) {
      detach(ref.id, type.key);
      const section = byId.get(ref.id)!;
      const occurrence: CatalogOccurrence = {
        sectionId: section.id,
        pageUrl: section.pageUrl,
        index: section.index,
        caption: section.caption,
        ...(ref.variant ? { variant: ref.variant } : {}),
      };
      type.occurrences = type.occurrences.filter((occ) => occ.sectionId !== section.id);
      type.occurrences.push(occurrence);
      if (ref.variant) variants.add(ref.variant);
    }
    type.variants = [...variants];
    type.occurrences.sort((a, b) => (a.pageUrl === b.pageUrl ? a.index - b.index : a.pageUrl < b.pageUrl ? -1 : 1));
  }

  const ordered = [...types.values()]
    .filter((type) => type.occurrences.length > 0)
    .sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind) || b.occurrences.length - a.occurrences.length);

  const result = withCounts({
    ...catalog,
    updatedAt: now,
    models: model && !catalog.models.includes(model) ? [...catalog.models, model] : catalog.models,
    types: ordered,
  });
  await writeCacheText(joinKey(state.siteKey, "catalog.json"), JSON.stringify(result, null, 2));

  const pendingLeft = catalogStatus(state, result).pending.length;
  return { catalog: result, created, extended: [...new Set(extended)], moved, pendingLeft };
}

function kindOrder(kind: SectionKind): number {
  return kind === "header" ? 0 : kind === "footer" ? 2 : 1;
}
