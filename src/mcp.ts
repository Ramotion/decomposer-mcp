import "./stdio";

import { readFile, stat } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  type Analysis,
  ensureEntryDir,
  entryObjectKey,
  listEntries,
  normalizeUrl,
  pageDirName,
  readAnalysis,
  readCapture,
  sectionIdFor,
  siteDirName,
  siteKeyFromInput,
  writeAnalysis,
} from "./cache";
import { capturePage, cropSections } from "./capture";
import {
  type Catalog,
  catalogStatus,
  collectSiteSections,
  mergeCatalog,
  readCatalog,
  thumbnail,
} from "./catalog";
import { discoverPages } from "./engine/discoverPages";
import { analyzeLog } from "./engine/logger";
import { assertCacheConfig, cacheUri, describeCache, joinKey, materialize, publishFile } from "./store";
import { discoverTemplates } from "./templates";

const MAX_IMAGE_BYTES = 4_000_000;
const MAX_SECTIONS = 60;

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

type ToolResult = { content: ToolContent[]; isError?: boolean };

function textResult(text: string, isError = false): ToolResult {
  return isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

function jsonResult(value: unknown): ToolResult {
  return textResult(JSON.stringify(value, null, 2));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function imageContent(key: string, mimeType: string): Promise<ToolContent> {
  const file = await materialize(key);
  const info = await stat(file);
  if (info.size > MAX_IMAGE_BYTES) {
    throw new Error(`image is too large to inline (${info.size} bytes): ${key}`);
  }
  const data = await readFile(file);
  return { type: "image", data: data.toString("base64"), mimeType };
}

const MODEL_ADVICE =
  "Section analysis is done by the chat model, not by this server. " +
  "For the best split into unique sections use the newest image-capable model available in the chat " +
  "(latest Claude, GPT, or Gemini generation); older or text-only models miss visual boundaries.";

const ANALYSIS_GUIDE =
  "How to analyse the tiles: read them top to bottom as one continuous page. " +
  "Identify visually distinct sections (hero, feature grid, testimonials, pricing, FAQ, footer, ...). " +
  "Merge repeated instances of the same layout into one section and mention the repeat count in summary. " +
  "For each section give caption (short developer-facing name of the layout, not of the content: 'Hero: full-bleed photo + H1', not 'Auto Franchise hero'), " +
  "topPercent and bottomPercent of the whole page height, a one-sentence summary, " +
  "and layout: markup only (grid, columns, element order, background type, buttons, interactive parts) with no copy text and no description of what photos show. " +
  "Two sections with the same layout must get the same layout text even if their text and images differ. " +
  "Do not estimate cost, hours, or complexity. Then call save_sections with the result so other users get it from cache.";

const CATALOG_RULES =
  "Grouping rules: group by markup, never by content. Same type = one component with parameters could render both: " +
  "different text, photos, colours, mirrored left/right order, different number of cards or list items, dark/light theme, " +
  "an optional button or eyebrow are variants of one type, write them in variants. " +
  "A different structure (other grid, other element set, carousel vs static grid) is a different type. " +
  "The site header and footer are one type each with kind header/footer even if menus differ slightly.";

function cachedAnalysisMessage(analysis: Analysis): string {
  const savedBy = analysis.model ? ` by model ${analysis.model}` : "";
  return (
    `Cached analysis found for ${analysis.pageUrl}, saved ${analysis.savedAt}${savedBy}. ` +
    `Returning ${analysis.sectionCount} sections without re-capturing the page. ` +
    "Tell the user the result comes from cache; call capture_page with force=true to redo it."
  );
}

assertCacheConfig();
analyzeLog("cache", describeCache());

const server = new McpServer(
  { name: "section-decompose", version: "2.1.0" },
  {
    instructions:
      "Break a web page into unique visual sections for a human developer to estimate later. " +
      "This server only captures screenshots with Playwright and keeps a shared cache; it does not call any model. " +
      MODEL_ADVICE + " " +
      "Workflow: call capture_page(url). If it returns a cached analysis, present it and say it is from cache. " +
      "Otherwise it returns page tiles as images: analyse them yourself, then call save_sections to store the result. " +
      "Use discover_pages to list site pages, get_analysis to read a stored result, get_section_image to show one section. " +
      "When the user asks to decompose a whole site: call discover_templates first. Show the template list (pattern, page count, example URL) and ask whether to analyse one example page of every template or only the URL they sent. " +
      "Do not capture any page until they answer. " +
      "If they choose every template, run capture_page and save_sections for each exampleUrl, then build_catalog and save_catalog until nothing is pending, and present get_catalog. " +
      "If they choose only their URL, analyse that single page and do not build a catalog. " +
      "Never estimate cost, hours, or complexity.",
  },
);

server.registerTool(
  "discover_pages",
  {
    title: "Discover pages",
    description:
      "Find pages of one site from the homepage, sitemap, and homepage links. Does not capture screenshots.",
    inputSchema: {
      url: z.string().min(1).describe("Homepage URL, including https://"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  async ({ url }) => {
    try {
      const manifest = await discoverPages(url);
      return jsonResult({
        homeUrl: manifest.homeUrl,
        pageCount: manifest.pages.length,
        pages: manifest.pages,
      });
    } catch (error) {
      return textResult(`discover_pages failed: ${errorMessage(error)}`, true);
    }
  },
);

server.registerTool(
  "discover_templates",
  {
    title: "Discover templates",
    description:
      "Group a site's pages into layout templates by URL shape, without screenshots. " +
      "Many pages like /work/firefox and /work/turo become one template /work/:slug with an example URL. " +
      "When the user asks to decompose a whole site, call this first, show the list, and ask whether to analyse one example of every template or only their URL. Do not capture pages before they answer.",
    inputSchema: {
      url: z.string().min(1).describe("Any page URL of the site, including https://"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  async ({ url }) => {
    try {
      const report = await discoverTemplates(url);
      return jsonResult({
        ...report,
        next:
          "Show the user this template list and ask: analyse one example page of every template, or only the URL they sent. " +
          "Do not call capture_page until they answer. " +
          "For every template, the page to capture is exampleUrl.",
      });
    } catch (error) {
      return textResult(`discover_templates failed: ${errorMessage(error)}`, true);
    }
  },
);

server.registerTool(
  "capture_page",
  {
    title: "Capture page",
    description:
      "Return a cached section analysis of the page if any user already made one; otherwise take a full-page screenshot with Playwright " +
      "and return it as image tiles for the chat model to split into unique sections. " +
      "Takes 20-60 seconds on a cache miss. Follow the returned instructions and finish with save_sections.",
    inputSchema: {
      url: z.string().min(1).describe("Page URL, including https://"),
      force: z
        .boolean()
        .optional()
        .describe("Ignore cached analysis and screenshot, capture the page again"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ url, force }) => {
    let normalized: string;
    try {
      normalized = normalizeUrl(url);
    } catch (error) {
      return textResult(errorMessage(error), true);
    }

    if (!force) {
      const cached = await readAnalysis(normalized);
      if (cached) {
        return {
          content: [
            { type: "text", text: cachedAnalysisMessage(cached) },
            { type: "text", text: JSON.stringify(cached, null, 2) },
          ],
        };
      }
    }

    try {
      const existing = force ? null : await readCapture(normalized);
      const meta = existing ?? (await capturePage(normalized)).meta;

      const content: ToolContent[] = [
        {
          type: "text",
          text:
            `${existing ? "Screenshot taken from cache" : "Page captured"}: ${meta.pageUrl} (${meta.title || "no title"}), ` +
            `full height ${meta.pageHeight}px at ${meta.viewportWidth}px width` +
            `${meta.truncated ? ", page was longer and got cut at the height limit" : ""}. ` +
            `${meta.tiles.length} tiles follow, each labelled with its share of the page height. ` +
            MODEL_ADVICE + " " + ANALYSIS_GUIDE,
        },
      ];
      for (const tile of meta.tiles) {
        content.push({
          type: "text",
          text: `Tile ${tile.index + 1}/${meta.tiles.length}: ${tile.topPercent}%–${tile.bottomPercent}% of page height (${tile.topPx}–${tile.bottomPx}px).`,
        });
        content.push(await imageContent(entryObjectKey(normalized, tile.file), "image/jpeg"));
      }
      return { content };
    } catch (error) {
      return textResult(`capture_page failed: ${errorMessage(error)}`, true);
    }
  },
);

const sectionSchema = z.object({
  caption: z.string().min(1).max(120).describe("Short developer-facing name of the layout, not of the content"),
  summary: z.string().max(600).optional().describe("One sentence about the section"),
  layout: z
    .string()
    .max(600)
    .optional()
    .describe("Markup only: grid, columns, element order, background type, buttons. No copy text, no photo subjects"),
  topPercent: z.number().min(0).max(100).describe("Top edge as percent of full page height"),
  bottomPercent: z.number().min(0).max(100).describe("Bottom edge as percent of full page height"),
});

server.registerTool(
  "save_sections",
  {
    title: "Save sections",
    description:
      "Store the section split produced by the chat model for a captured page so later users get it from cache. " +
      "Crops one image per section from the full-page screenshot. Requires a prior capture_page for the same URL.",
    inputSchema: {
      url: z.string().min(1).describe("Same page URL that was passed to capture_page"),
      sections: z.array(sectionSchema).min(1).max(MAX_SECTIONS).describe("Sections in top-to-bottom order"),
      model: z.string().max(120).optional().describe("Name of the chat model that produced the split, for provenance"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ url, sections, model }) => {
    try {
      const normalized = normalizeUrl(url);
      const meta = await readCapture(normalized);
      if (!meta) {
        return textResult(`no capture for ${normalized}; call capture_page first`, true);
      }
      const ordered = [...sections].sort((a, b) => a.topPercent - b.topPercent);
      for (const section of ordered) {
        if (section.bottomPercent <= section.topPercent) {
          return textResult(`section "${section.caption}" has bottomPercent <= topPercent`, true);
        }
      }
      const dir = await ensureEntryDir(normalized);
      await materialize(entryObjectKey(normalized, meta.pageImage));
      const cropped = await cropSections(dir, meta, ordered);
      for (const section of cropped) await publishFile(entryObjectKey(normalized, section.imageFile));
      const savedAt = new Date().toISOString();
      const pageDir = pageDirName(normalized);
      const analysis: Analysis = {
        schemaVersion: 1,
        pageUrl: meta.pageUrl,
        savedAt,
        model: model?.trim() || null,
        sectionCount: cropped.length,
        sections: cropped.map((section) => ({
          id: sectionIdFor(pageDir, savedAt, section.index),
          index: section.index,
          caption: section.caption,
          summary: section.summary,
          layout: section.layout,
          topPercent: section.topPercent,
          bottomPercent: section.bottomPercent,
          imageFile: section.imageFile,
        })),
      };
      await writeAnalysis(normalized, analysis);
      const missingLayout = analysis.sections.filter((section) => !section.layout).length;
      return jsonResult({
        saved: true,
        pageUrl: analysis.pageUrl,
        sectionCount: analysis.sectionCount,
        cacheDir: cacheUri(entryObjectKey(normalized)),
        sections: analysis.sections,
        ...(missingLayout > 0
          ? { note: `${missingLayout} sections have no layout text; the site catalog groups better with it` }
          : {}),
        next: `If you are decomposing several pages of ${siteDirName(normalized)}, continue with the next page, then call build_catalog.`,
      });
    } catch (error) {
      return textResult(`save_sections failed: ${errorMessage(error)}`, true);
    }
  },
);

server.registerTool(
  "get_analysis",
  {
    title: "Get analysis",
    description: "Read the stored section split for a page URL from the shared cache.",
    inputSchema: {
      url: z.string().min(1).describe("Page URL, including https://"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  async ({ url }) => {
    try {
      const normalized = normalizeUrl(url);
      const analysis = await readAnalysis(normalized);
      if (!analysis) return textResult(`no analysis for ${normalized}; call capture_page`, true);
      return jsonResult({ ...analysis, cacheDir: cacheUri(entryObjectKey(normalized)) });
    } catch (error) {
      return textResult(errorMessage(error), true);
    }
  },
);

server.registerTool(
  "get_section_image",
  {
    title: "Get section image",
    description: "Return the cropped screenshot of one saved section as an image.",
    inputSchema: {
      url: z.string().min(1).describe("Page URL, including https://"),
      index: z.number().int().min(0).describe("Section index from get_analysis"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  async ({ url, index }) => {
    try {
      const normalized = normalizeUrl(url);
      const analysis = await readAnalysis(normalized);
      const section = analysis?.sections.find((item) => item.index === index);
      if (!analysis || !section) return textResult(`section ${index} not found for ${normalized}`, true);
      const key = entryObjectKey(normalized, section.imageFile);
      return {
        content: [
          { type: "text", text: `${section.caption} (${section.topPercent}%–${section.bottomPercent}%): ${cacheUri(key)}` },
          await imageContent(key, "image/png"),
        ],
      };
    } catch (error) {
      return textResult(errorMessage(error), true);
    }
  },
);

server.registerTool(
  "list_analyses",
  {
    title: "List analyses",
    description: "List pages present in the shared cache: captured and analysed, newest first.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  async () => jsonResult(await listEntries()),
);

const CATALOG_BATCH = 20;

function catalogOverview(catalog: Catalog) {
  return {
    site: catalog.site,
    updatedAt: catalog.updatedAt,
    models: catalog.models,
    typeCount: catalog.typeCount,
    occurrenceCount: catalog.occurrenceCount,
    types: catalog.types.map((type) => ({
      key: type.key,
      name: type.name,
      kind: type.kind,
      layout: type.layout,
      variants: type.variants,
      count: type.occurrences.length,
      pages: [...new Set(type.occurrences.map((occ) => occ.pageUrl))],
    })),
  };
}

const siteInput = z
  .string()
  .min(1)
  .describe("Site host or any URL of the site, e.g. advectus.net or https://advectus.net/");

server.registerTool(
  "build_catalog",
  {
    title: "Build site catalog",
    description:
      "Second stage after per-page analysis: returns the next batch of saved sections of one site that are not yet in the site catalog, " +
      "with thumbnails, plus the existing catalog types with reference images. " +
      "Group the batch by markup and call save_catalog; repeat until no sections are pending.",
    inputSchema: { site: siteInput },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  async ({ site }) => {
    try {
      const siteKey = siteKeyFromInput(site);
      const state = await collectSiteSections(siteKey);
      if (state.sections.length === 0) {
        return textResult(`no analysed pages for ${site}; run capture_page and save_sections first`, true);
      }
      const { catalog, pending, staleOccurrences } = catalogStatus(state, await readCatalog(siteKey));
      const header = {
        site: state.site,
        analysedPages: state.analysedPages.length,
        unanalysedPages: state.unanalysedPages,
        totalSections: state.sections.length,
        pendingSections: pending.length,
        staleOccurrencesDropped: staleOccurrences,
      };

      if (pending.length === 0) {
        return {
          content: [
            {
              type: "text",
              text:
                "No pending sections: every saved section is in the catalog. Call get_catalog to present the result." +
                (state.unanalysedPages.length > 0
                  ? ` ${state.unanalysedPages.length} captured pages have no analysis yet and are not in the catalog.`
                  : ""),
            },
            { type: "text", text: JSON.stringify(header, null, 2) },
          ],
        };
      }

      const batch = pending.slice(0, CATALOG_BATCH);
      const content: ToolContent[] = [
        {
          type: "text",
          text:
            `Site catalog for ${state.site}: ${pending.length} sections pending, showing ${batch.length}. ` +
            "Assign every section in this batch either to an existing type (pass its key) or to a new type (omit key). " +
            CATALOG_RULES + " " +
            "Call save_catalog with all sections of this batch, then call build_catalog again until nothing is pending.",
        },
        { type: "text", text: JSON.stringify(header, null, 2) },
      ];

      if (catalog && catalog.types.length > 0) {
        content.push({ type: "text", text: `Existing types (${catalog.types.length}), each followed by its reference image:` });
        for (const type of catalog.types) {
          content.push({
            type: "text",
            text: JSON.stringify({
              key: type.key,
              name: type.name,
              kind: type.kind,
              layout: type.layout,
              variants: type.variants,
              count: type.occurrences.length,
            }),
          });
          content.push({ type: "image", data: await thumbnail(joinKey(siteKey, type.referenceImage)), mimeType: "image/jpeg" });
        }
      } else {
        content.push({ type: "text", text: "The catalog is empty: every type in this batch is new." });
      }

      content.push({ type: "text", text: `Pending sections (${batch.length}), each followed by its thumbnail:` });
      for (const section of batch) {
        content.push({
          type: "text",
          text: JSON.stringify({
            id: section.id,
            page: section.pageUrl,
            index: section.index,
            caption: section.caption,
            layout: section.layout ?? null,
            summary: section.summary ?? null,
          }),
        });
        content.push({ type: "image", data: await thumbnail(section.imagePath), mimeType: "image/jpeg" });
      }
      return { content };
    } catch (error) {
      return textResult(`build_catalog failed: ${errorMessage(error)}`, true);
    }
  },
);

const catalogTypeSchema = z.object({
  key: z.string().max(60).optional().describe("Key of an existing type to extend; omit to create a new type"),
  name: z.string().min(1).max(120).describe("Developer-facing name of the layout, e.g. 'Hero: full-bleed photo + H1'"),
  kind: z.enum(["header", "footer", "section"]).optional().describe("header and footer for site chrome, otherwise section"),
  layout: z.string().min(1).max(800).describe("Markup of the type: grid, columns, element order, background, buttons. No copy text"),
  variants: z.array(z.string().max(160)).max(20).optional().describe("Allowed variations of the one component"),
  sections: z
    .array(
      z.object({
        id: z.string().min(1).describe("Section id from build_catalog"),
        variant: z.string().max(160).optional().describe("Which variant this occurrence is, if any"),
      }),
    )
    .min(1)
    .describe("Sections that are instances of this type"),
});

server.registerTool(
  "save_catalog",
  {
    title: "Save site catalog",
    description:
      "Store the grouping of sections into unique section types for one site. Extends existing types by key, creates the rest. " +
      "A section reassigned to another type is moved. Returns how many sections are still pending.",
    inputSchema: {
      site: siteInput,
      types: z.array(catalogTypeSchema).min(1).max(60).describe("Types covering the sections of the current batch"),
      model: z.string().max(120).optional().describe("Name of the chat model that produced the grouping"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ site, types, model }) => {
    try {
      const siteKey = siteKeyFromInput(site);
      const state = await collectSiteSections(siteKey);
      const result = await mergeCatalog(state, types, model?.trim() || null);
      return jsonResult({
        saved: true,
        site: state.site,
        typeCount: result.catalog.typeCount,
        occurrenceCount: result.catalog.occurrenceCount,
        createdTypes: result.created,
        extendedTypes: result.extended,
        movedSections: result.moved,
        pendingSections: result.pendingLeft,
        next: result.pendingLeft > 0 ? "Call build_catalog for the next batch." : "Done. Call get_catalog to present the result.",
      });
    } catch (error) {
      return textResult(`save_catalog failed: ${errorMessage(error)}`, true);
    }
  },
);

server.registerTool(
  "get_catalog",
  {
    title: "Get site catalog",
    description:
      "Read the catalog of unique section types of one site: name, layout, variants, how many times and on which pages each type occurs. " +
      "Pass withImages to attach reference images.",
    inputSchema: {
      site: siteInput,
      withImages: z.boolean().optional().describe("Attach a reference thumbnail per type"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  async ({ site, withImages }) => {
    try {
      const siteKey = siteKeyFromInput(site);
      const state = await collectSiteSections(siteKey);
      const { catalog, pending, staleOccurrences } = catalogStatus(state, await readCatalog(siteKey));
      if (!catalog) return textResult(`no catalog for ${site}; call build_catalog`, true);
      const overview = {
        ...catalogOverview(catalog),
        pendingSections: pending.length,
        staleOccurrencesDropped: staleOccurrences,
        unanalysedPages: state.unanalysedPages,
        catalogDir: cacheUri(siteKey),
      };
      const content: ToolContent[] = [{ type: "text", text: JSON.stringify(overview, null, 2) }];
      if (pending.length > 0) {
        content.unshift({
          type: "text",
          text: `${pending.length} saved sections are not in the catalog yet; call build_catalog to finish it.`,
        });
      }
      if (withImages) {
        for (const type of catalog.types) {
          content.push({ type: "text", text: `${type.key}: ${type.name}` });
          content.push({ type: "image", data: await thumbnail(joinKey(siteKey, type.referenceImage)), mimeType: "image/jpeg" });
        }
      }
      return { content };
    } catch (error) {
      return textResult(errorMessage(error), true);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
