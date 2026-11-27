import "./stdio";
import { ENV_FILE, loadEnvFile, writeEnvFile } from "./env";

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
import {
  type SectionCheck,
  STALE_DAYS,
  ageDays,
  checkFreshness,
  freshnessStatus,
  needsCheck,
  readFreshness,
  standingRecord,
} from "./freshness";
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_TOP,
  MAX_BATCH_SIZE,
  PAGES_PER_CHAT,
  type PlanReport,
  type Scope,
  type SitePlan,
  analysedUrls,
  analysisDates,
  batchRemaining,
  itemsFromTemplates,
  itemsFromUrls,
  markDone,
  newPlan,
  pendingUrls,
  planReport,
  readPlan,
  readTemplates,
  releaseNextBatch,
  saveTemplates,
  scaleSummary,
  templatesForScope,
  writePlan,
} from "./plan";
import { modelAdviceShort, modelNotice, recommendedModels } from "./models";
import {
  PROVIDERS,
  S3_REQUIRED,
  StorageNotReadyError,
  cacheUri,
  checkStorageAccess,
  describeCache,
  joinKey,
  localCacheRoot,
  materialize,
  publishFile,
  storageSettingSource,
  storageState,
} from "./store";
import { discoverTemplates } from "./templates";

const VERSION = "3.0.0";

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

const ANALYSIS_GUIDE =
  "How to analyse the tiles: read them top to bottom as one continuous page. " +
  "Identify visually distinct sections (hero, feature grid, testimonials, pricing, FAQ, footer, ...). " +
  "Merge repeated instances of the same layout into one section and mention the repeat count in summary. " +
  "For each section give caption (short developer-facing name of the layout, not of the content: 'Hero: full-bleed photo + H1', not 'Acme Corp hero'), " +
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

function sectionList(checks: SectionCheck[], verdict: SectionCheck["verdict"]): string {
  return checks
    .filter((check) => check.verdict === verdict)
    .map((check) => `${check.caption} (${check.similarity === null ? "n/a" : Math.round(check.similarity * 100) + "%"})`)
    .join(", ");
}

type CacheFreshness = { content: ToolContent[]; changed: boolean };

/**
 * Возраст кэша и, если разбор старше порога, сравнение с живой страницей.
 * Решение о новом анализе остаётся за пользователем: он стоит времени и токенов.
 */
async function freshnessForCache(url: string, analysis: Analysis, skip: boolean): Promise<CacheFreshness> {
  const age = ageDays(analysis.savedAt);
  const record = await readFreshness(url);
  const standing = standingRecord(analysis, record);
  if (age < STALE_DAYS) return { content: [], changed: false };
  if (skip) {
    return {
      content: [{ type: "text", text: `The analysis is ${age} days old; returned without a check because the user chose to keep it.` }],
      changed: false,
    };
  }

  let checked: Awaited<ReturnType<typeof checkFreshness>> = null;
  if (needsCheck(analysis, record)) {
    checked = await checkFreshness(url);
  }
  const current = checked?.record ?? standing;
  if (!current) return { content: [], changed: false };

  const when = checked ? "just now" : `on ${current.checkedAt.slice(0, 10)}`;
  const newAnalysis =
    "A new analysis takes about a minute of capture and puts 6–12 screenshots into the chat. " +
    "Ask the user whether to run it (capture_page with force=true) or keep the cached result (capture_page with skipFreshnessCheck=true). Do not decide for them.";
  const content: ToolContent[] = [];

  if (current.verdict === "same") {
    content.push({
      type: "text",
      text:
        `Freshness: the analysis is ${age} days old. The live page was checked ${when}: ` +
        `the first ${current.sections.length} sections have the same layout. The cached result is still current; tell the user it was verified.`,
    });
    return { content, changed: false };
  }
  if (current.verdict === "failed") {
    content.push({
      type: "text",
      text:
        `Freshness: the analysis is ${age} days old, and the live page could not be checked (${current.error ?? "unknown error"}). ` +
        "Tell the user the cached result may be out of date and offer a new analysis.",
    });
    return { content, changed: false };
  }
  if (current.verdict === "changed") {
    content.push({
      type: "text",
      text:
        `Freshness: the analysis is ${age} days old, and the layout of the live page changed (checked ${when}). ` +
        `Changed sections: ${sectionList(current.sections, "changed") || "none"}. ` +
        (sectionList(current.sections, "unclear") ? `Unclear: ${sectionList(current.sections, "unclear")}. ` : "") +
        "Tell the user the cached split is probably out of date and which sections differ. " +
        newAnalysis,
    });
  } else {
    content.push({
      type: "text",
      text:
        `Freshness: the analysis is ${age} days old, and the check ${when} was not conclusive. ` +
        `Unclear sections: ${sectionList(current.sections, "unclear") || "none"}. ` +
        (checked?.previews.length
          ? "Compare each before/after pair below by layout only (grid, columns, element order), ignoring text, photos and colours. "
          : "") +
        "Tell the user whether the layout looks changed. If it does, " +
        newAnalysis,
    });
  }

  for (const pair of checked?.previews ?? []) {
    content.push({ type: "text", text: `Before (cache): ${pair.caption}` });
    content.push({ type: "image", data: pair.before, mimeType: "image/jpeg" });
    content.push({ type: "text", text: `Now (live page): ${pair.caption}` });
    content.push({ type: "image", data: pair.after, mimeType: "image/jpeg" });
  }
  return { content, changed: true };
}

function cachedAnalysisMessage(analysis: Analysis): string {
  const savedBy = analysis.model ? ` by model ${analysis.model}` : "";
  return (
    `Cached analysis found for ${analysis.pageUrl}, saved ${analysis.savedAt}${savedBy}. ` +
    `Returning ${analysis.sectionCount} sections without re-capturing the page. ` +
    "Tell the user the result comes from cache; call capture_page with force=true to redo it."
  );
}

analyzeLog("cache", describeCache());

const STORAGE_FLOW =
  "Storage: before the first capture the user must choose where the data is kept. " +
  "If a tool answers that storage is not configured, ask the user in their language: keep it locally (a folder on this computer, only this user sees it) " +
  "or in an S3-compatible storage (AWS S3, DigitalOcean Spaces, Cloudflare R2, MinIO, Backblaze B2 or another; a team shares one cache). " +
  "Then call set_storage. For S3 the server writes empty variables to the .env file and returns which ones to fill and where; " +
  "tell the user to fill them in that file themselves and never to paste keys into the chat. Then call get_storage to verify access. ";

const SITE_FLOW =
  "Whole site or several pages: call discover_templates first, even if the user said 'the whole site'. " +
  "It returns a scale summary with scope options, page counts, coverage, capture time, images and a rough token estimate. " +
  "Present it in the user's language: how big the site is, what each option covers, how long it takes, roughly how many tokens, " +
  "and the recommended option with its reason. Warn plainly when an option is large. " +
  "Then ask which pages to analyse and how many pages per batch (default " + DEFAULT_BATCH_SIZE + "). " +
  "Never pick the scope yourself and never start capturing before the user answers. " +
  "Call start_site_plan with their choice. The server releases pages in batches and refuses capture_page for pages outside the current batch. " +
  "After every batch it returns a checkpoint: run build_catalog and save_catalog until nothing is pending, call get_site_plan, " +
  "show progress, site coverage, new section types from the last batch, what is left and its estimate, then ask whether to continue, stop, or change the plan. " +
  "Call continue_plan only after the user says so. Do not ask to continue between pages inside a batch. " +
  "When the checkpoint says adviseNewChat, suggest moving to a new chat: the plan is stored in the shared cache and a new chat resumes it with get_site_plan. " +
  "When lowYield is true, say that the last batches added almost no new section types and suggest stopping. ";

const FRESHNESS_FLOW =
  `Cache age: an analysis older than ${STALE_DAYS} days is checked against the live page before it is returned. ` +
  "capture_page and discover_templates report the result. When the layout changed or the check is unclear, tell the user how old the cache is " +
  "and which sections differ, and ask whether to run a new analysis or keep the cached one. Never re-analyse without their answer. ";

const server = new McpServer(
  { name: "section-decompose", version: VERSION },
  {
    instructions:
      "Break a web page into unique visual sections for a human developer to estimate later. " +
      "This server only captures screenshots with Playwright and keeps a shared cache; it does not call any model. " +
      modelAdviceShort() + " " +
      "At the start of the work tell the user once which models are recommended and that other models are likely to give a poor result. " +
      STORAGE_FLOW +
      "One page: call capture_page(url). If it returns a cached analysis, present it and say it is from cache. " +
      "Otherwise it returns page tiles as images: analyse them yourself, then call save_sections to store the result. " +
      SITE_FLOW +
      FRESHNESS_FLOW +
      "Use get_analysis to read a stored result, get_section_image to show one section, list_analyses to see the cache. " +
      "The time and token figures are estimates of this analysis run only. " +
      "Never estimate the cost, hours, or complexity of building the site.",
  },
);

/** Инструменты, которым хранилище не нужно: настройка хранилища и поиск страниц без съёмки. */
const STORAGE_FREE_TOOLS = new Set(["set_storage", "get_storage", "discover_pages"]);

/** Предупреждение о модели уходит один раз за запуск сервера, то есть за сессию клиента. */
let modelNoticeShown = false;

function withModelNotice(result: ToolResult): ToolResult {
  if (modelNoticeShown) return result;
  modelNoticeShown = true;
  return { ...result, content: [{ type: "text", text: modelNotice() }, ...result.content] };
}

type ToolHandler = (...args: unknown[]) => Promise<ToolResult>;

/**
 * Каждый инструмент: перечитать `.env` (правки применяются без перезапуска),
 * проверить, что хранилище выбрано и заполнено, и один раз показать совет по модели.
 */
function guardTool(name: string, handler: ToolHandler): ToolHandler {
  return async (...args) => {
    loadEnvFile();
    if (!STORAGE_FREE_TOOLS.has(name)) {
      const blocked = await storageGate();
      if (blocked) return withModelNotice(blocked);
    }
    try {
      return withModelNotice(await handler(...args));
    } catch (error) {
      if (error instanceof StorageNotReadyError) return withModelNotice(storageGuide());
      throw error;
    }
  };
}

const registerTool = server.registerTool.bind(server);
server.registerTool = ((name: string, config: unknown, handler: ToolHandler) =>
  (registerTool as (...args: unknown[]) => unknown)(name, config, guardTool(name, handler))) as typeof server.registerTool;

type ProviderKey = keyof typeof PROVIDERS;
const PROVIDER_KEYS = Object.keys(PROVIDERS) as [ProviderKey, ...ProviderKey[]];

function providerTable(only?: ProviderKey): string {
  const keys = only ? [only] : PROVIDER_KEYS;
  return keys
    .map((key) => {
      const p = PROVIDERS[key];
      return (
        `- ${p.label}: SECTION_S3_ENDPOINT=${p.endpoint}, SECTION_S3_REGION=${p.region}` +
        `${p.forcePathStyle ? ", SECTION_S3_FORCE_PATH_STYLE=true" : ""}. ${p.note}`
      );
    })
    .join("\n");
}

/** Что сказать пользователю, если хранилище не выбрано или заполнено не до конца. */
function storageGuide(): ToolResult {
  const state = storageState();
  if (state.status === "unset") {
    return textResult(
      "STORAGE NOT CONFIGURED. Nothing was captured. Ask the user in their language where to keep the analysis data:\n" +
        `1. Locally: a folder on this computer (${localCacheRoot()}). Works at once, only this user sees the cache.\n` +
        "2. In an S3-compatible storage: AWS S3, DigitalOcean Spaces, Cloudflare R2, MinIO, Backblaze B2 or another. " +
        "A team that uses the same bucket shares one cache, so a page analysed once is reused by everyone. Needs a bucket and an access key.\n" +
        "When the user answers, call set_storage with mode local or s3 (and provider for s3), then repeat the original request.",
      true,
    );
  }
  if (state.status === "invalid") {
    const source = storageSettingSource();
    return textResult(
      `STORAGE MISCONFIGURED (SECTION_STORAGE=${state.mode}, set in ${source}). Nothing was captured.\n` +
        `Problems: ${state.problems.join("; ")}.\n` +
        `Tell the user to open ${ENV_FILE} and fill these variables themselves: ${state.missing.join(", ") || "see the problems above"}. ` +
        "They must not paste keys into the chat. The file is re-read on every call, so no restart is needed, " +
        "unless the same variables are set in the env block of mcp.json: those override .env and need an MCP restart.\n" +
        "Values by provider:\n" +
        providerTable() +
        "\nAfter the user says the file is filled, call get_storage to check access. " +
        "If the user prefers to keep the data locally for now, call set_storage with mode local.",
      true,
    );
  }
  return textResult("Storage is ready.");
}

/** Пусто — можно работать. Иначе — ответ с инструкцией. Если клиент умеет формы, спрашивает пользователя сам. */
async function storageGate(): Promise<ToolResult | null> {
  const state = storageState();
  if (state.status === "ready") return null;
  if (state.status === "unset") {
    const choice = await askStorage();
    if (choice) {
      const applied = applyStorage(choice.mode, choice.provider);
      if (storageState().status === "ready") return null;
      return applied;
    }
  }
  return storageGuide();
}

async function askStorage(): Promise<{ mode: "local" | "s3"; provider?: ProviderKey } | null> {
  const caps = server.server.getClientCapabilities();
  if (!caps?.elicitation || (caps.elicitation as { form?: unknown }).form === undefined) return null;
  try {
    const result = await server.server.elicitInput(
      {
        mode: "form",
        message:
          "Where should section-decompose keep screenshots and analyses?\n" +
          `• Locally: ${localCacheRoot()}, only on this computer.\n` +
          "• S3-compatible storage: a shared cache for the team. You will fill the bucket and keys in the .env file yourself.",
        requestedSchema: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              title: "Storage",
              oneOf: [
                { const: "local", title: "Locally on this computer" },
                { const: "s3", title: "S3-compatible storage" },
              ],
              default: "local",
            },
            provider: {
              type: "string",
              title: "Provider (for S3 only)",
              oneOf: PROVIDER_KEYS.map((key) => ({ const: key, title: PROVIDERS[key].label })),
            },
          },
          required: ["mode"],
        },
      },
      { timeout: 10 * 60_000 },
    );
    if (result.action !== "accept" || !result.content) return null;
    const mode = String(result.content.mode ?? "");
    const provider = String(result.content.provider ?? "") as ProviderKey;
    if (mode !== "local" && mode !== "s3") return null;
    return { mode, ...(PROVIDERS[provider] ? { provider } : {}) };
  } catch (error) {
    analyzeLog("elicitation недоступна", errorMessage(error));
    return null;
  }
}

/** Записывает выбор пользователя в `.env`. Ключи сюда не попадают: их пользователь вписывает сам. */
function applyStorage(mode: "local" | "s3", provider?: ProviderKey, cacheDir?: string): ToolResult {
  const overridden = storageSettingSource() !== ENV_FILE && storageSettingSource() !== "nowhere";
  if (mode === "local") {
    writeEnvFile({ SECTION_STORAGE: "local", ...(cacheDir ? { SECTION_CACHE_DIR: cacheDir } : {}) });
  } else {
    const hint = provider ? PROVIDERS[provider] : null;
    const template: Record<string, string> = { SECTION_STORAGE: "s3" };
    writeEnvFile(template);
    const blanks: Record<string, string> = {};
    for (const name of S3_REQUIRED) blanks[name] = "";
    if (hint && !hint.region.includes("<")) blanks.SECTION_S3_REGION = hint.region;
    if (hint && !hint.endpoint.includes("<")) blanks.SECTION_S3_ENDPOINT = hint.endpoint;
    blanks.SECTION_S3_FORCE_PATH_STYLE = hint?.forcePathStyle ? "true" : "false";
    writeEnvFile(blanks, true);
  }
  const state = storageState();
  const note = overridden
    ? ` Note: SECTION_STORAGE is also set in the env block of mcp.json, which overrides .env. Remove it there and restart the MCP server.`
    : "";
  if (state.status === "ready") {
    return textResult(`Storage set to ${describeCache()} (saved in ${ENV_FILE}).${note}`);
  }
  if (state.status === "invalid") {
    return textResult(
      `Storage mode s3 is saved in ${ENV_FILE}, but the connection is not filled in yet. Nothing was captured.\n` +
        `Tell the user to open ${ENV_FILE} and fill: ${state.missing.join(", ")}. ` +
        "Keys must be typed into the file, never into the chat. No restart is needed: the file is re-read on every call.\n" +
        `Values for ${provider ? PROVIDERS[provider].label : "each provider"}:\n` +
        providerTable(provider) +
        "\nThe key needs permission to read, write and list objects in the bucket. " +
        `When the user is done, call get_storage to verify access, then repeat the original request.${note}`,
      true,
    );
  }
  return storageGuide();
}

/** Сколько новых съёмок без плана допускается на сайт за один запуск сервера. */
const UNPLANNED_CAPTURE_LIMIT = 3;
const unplannedCaptures = new Map<string, Set<string>>();

function planBlock(text: string): ToolResult {
  return textResult(text, true);
}

async function catalogSnapshot(site: string) {
  const state = await collectSiteSections(site);
  if (state.sections.length === 0) return { typeCount: null, pendingSections: null };
  const status = catalogStatus(state, await readCatalog(site));
  return { typeCount: status.catalog?.typeCount ?? 0, pendingSections: status.pending.length };
}

function checkpointMessage(report: PlanReport): string {
  if (report.status === "done") {
    return (
      "The plan is finished. Run build_catalog and save_catalog until nothing is pending, then present get_catalog. " +
      "Tell the user how much of the site the plan covered."
    );
  }
  if (report.status === "checkpoint") {
    const parts = [
      `Checkpoint after batch ${report.lastBatch?.index ?? "?"}. Stop capturing.`,
      "Run build_catalog and save_catalog until nothing is pending, then call get_site_plan for the updated numbers.",
      "Show the user the progress, site coverage, new section types from the last batch, the remaining pages and their estimate.",
      "Ask whether to continue with the next batch, stop here, or change the plan. Call continue_plan only after they say so.",
    ];
    if (report.lowYield) parts.push("The last batches added almost no new section types: suggest stopping.");
    if (report.adviseNewChat) {
      parts.push(
        `About ${PAGES_PER_CHAT} pages of screenshots are in this chat already: suggest continuing in a new chat, ` +
          "where get_site_plan resumes the plan from the shared cache.",
      );
    }
    return parts.join(" ");
  }
  if (report.status === "stopped") {
    return "The plan is stopped. Present get_catalog. If the user wants more, call continue_plan to resume or start_site_plan for a new plan.";
  }
  return `Batch in progress: capture and save these pages one after another without asking in between: ${report.currentBatch.join(", ")}.`;
}

async function planResult(plan: SitePlan, extra: Record<string, unknown> = {}): Promise<ToolResult> {
  const report = planReport(plan, await catalogSnapshot(plan.site));
  return jsonResult({ ...report, ...extra, next: checkpointMessage(report) });
}

type ScopeChoice = { scope: Scope; batchSize?: number; patterns?: string[]; top?: number };

/**
 * Если клиент умеет elicitation, спрашиваем объём прямо у пользователя, в обход модели.
 * null — клиент не умеет или пользователь закрыл форму: тогда спрашивает модель.
 */
async function askScope(summary: ReturnType<typeof scaleSummary>, site: string): Promise<ScopeChoice | null> {
  const caps = server.server.getClientCapabilities();
  if (!caps?.elicitation || (caps.elicitation as { form?: unknown }).form === undefined) return null;
  const choices = summary.options.filter((item) => item.scope !== "patterns" && item.scope !== "url");
  if (choices.length === 0) return null;
  const lines = choices.map(
    (item) =>
      `• ${item.label}: ${item.estimate.newCaptures} new pages, ${item.coveragePercent}% of the site, ` +
      `${item.estimate.captureMinutes} min capture, ${item.estimate.inputTokens} tokens`,
  );
  try {
    const result = await server.server.elicitInput(
      {
        mode: "form",
        message:
          `${site}: ${summary.sitePages} pages, ${summary.templates} templates. Analysing many pages takes a long time and many tokens.\n` +
          lines.join("\n") +
          `\nRecommended: ${summary.recommended}. ${summary.recommendedReason}`,
        requestedSchema: {
          type: "object",
          properties: {
            scope: {
              type: "string",
              title: "What to analyse",
              oneOf: [
                ...choices.map((item) => ({ const: item.scope, title: item.label })),
                { const: "url", title: "Only the URL I sent" },
              ],
              default: summary.recommended,
            },
            batchSize: {
              type: "number",
              title: "Pages per batch before I check in with you",
              minimum: 1,
              maximum: MAX_BATCH_SIZE,
              default: DEFAULT_BATCH_SIZE,
            },
          },
          required: ["scope"],
        },
      },
      { timeout: 10 * 60_000 },
    );
    if (result.action !== "accept" || !result.content) return null;
    const scope = String(result.content.scope ?? "");
    const batchSize = Number(result.content.batchSize ?? DEFAULT_BATCH_SIZE);
    if (scope === "url") return { scope: "urls", batchSize };
    if (scope === "all" || scope === "repeated" || scope === "top") return { scope, batchSize, top: DEFAULT_TOP };
    return null;
  } catch (error) {
    analyzeLog("elicitation недоступна", errorMessage(error));
    return null;
  }
}

server.registerTool(
  "set_storage",
  {
    title: "Set storage",
    description:
      "Choose where screenshots and analyses are kept, after asking the user. " +
      "mode local: a folder on this computer, ready at once. " +
      "mode s3: an S3-compatible bucket (AWS S3, DigitalOcean Spaces, Cloudflare R2, MinIO, Backblaze B2, other). " +
      "The choice is saved to the .env file of the server; for s3 the server adds empty connection variables there and returns what the user must fill. " +
      "Never pass or ask for access keys in the chat: the user types them into .env.",
    inputSchema: {
      mode: z.enum(["local", "s3"]).describe("What the user chose"),
      provider: z.enum(PROVIDER_KEYS).optional().describe("For s3: the storage provider, to prefill endpoint and region hints"),
      cacheDir: z
        .string()
        .max(500)
        .optional()
        .describe("For local: another folder for the cache, if the user asked for one. Relative paths are resolved from the project root"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ mode, provider, cacheDir }) => {
    try {
      return applyStorage(mode, provider, cacheDir?.trim() || undefined);
    } catch (error) {
      return textResult(`set_storage failed: ${errorMessage(error)}`, true);
    }
  },
);

server.registerTool(
  "get_storage",
  {
    title: "Get storage",
    description:
      "Show where the data is kept now (local folder or S3 bucket), which settings are missing, and check access to the storage. " +
      "Call it after the user filled the .env file. Never shows the keys.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  async () => {
    const state = storageState();
    if (state.status !== "ready") return storageGuide();
    const access = await checkStorageAccess();
    const base = {
      mode: state.mode,
      location: describeCache(),
      envFile: ENV_FILE,
      modeSetIn: storageSettingSource(),
      recommendedModels: recommendedModels(),
    };
    if (!access.ok) {
      return textResult(
        JSON.stringify({ ...base, access: "failed", error: access.error }, null, 2) +
          `\nTell the user what is wrong and which variables to fix in ${ENV_FILE}. Do not ask for the keys in the chat.`,
        true,
      );
    }
    return jsonResult({ ...base, access: "ok", next: "Storage works. Repeat the user's original request." });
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
      "Group a site's pages into layout templates by URL shape, without screenshots, and return a scale summary: " +
      "page and template counts, site coverage, cached pages, capture time, images and a rough token estimate for each scope option, " +
      "plus a recommended option. Many pages like /work/alpha and /work/beta become one template /work/:slug. " +
      "Call this first whenever the user asks for a whole site or several pages. Do not capture pages before the user picks a scope.",
    inputSchema: {
      url: z.string().min(1).describe("Any page URL of the site, including https://"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ url }) => {
    try {
      const requested = normalizeUrl(url);
      const report = await discoverTemplates(url);
      const site = await saveTemplates(report);
      const exampleUrls = [requested, ...report.templates.map((template) => normalizeUrl(template.exampleUrl))];
      const cached = await analysedUrls(site, exampleUrls);
      const cacheAge = await siteCacheAge(site, exampleUrls, normalizeUrl(report.siteUrl));
      const summary = scaleSummary(report, requested, cached);
      const existing = await readPlan(site);
      const activePlan =
        existing && existing.status !== "done" && existing.status !== "stopped"
          ? planReport(existing, await catalogSnapshot(site))
          : null;

      const shown = report.templates.slice(0, 60).map((template) => ({
        pattern: template.pattern,
        pageCount: template.pageCount,
        exampleUrl: template.exampleUrl,
        cached: cached.has(normalizeUrl(template.exampleUrl)),
      }));
      const payload = {
        site,
        siteUrl: report.siteUrl,
        scale: summary,
        templates: shown,
        templatesOmitted: Math.max(0, report.templates.length - shown.length),
        ...(cacheAge ? { cacheAge } : {}),
        ...(activePlan ? { existingPlan: activePlan } : {}),
      };

      if (summary.large && !activePlan) {
        const choice = await askScope(summary, site);
        if (choice) {
          const plan = await createPlan(site, report.siteUrl, report.pageCount, choice, requested);
          const snapshot = await catalogSnapshot(site);
          const first = releaseNextBatch(plan, await reusable(plan, site), snapshot.typeCount ?? 0);
          await writePlan(plan);
          return jsonResult({
            ...payload,
            planCreatedFromUserChoice: true,
            plan: planReport(plan, snapshot),
            next:
              first.length === 0
                ? `The user chose "${plan.scopeLabel}". Every page of it is already in the shared cache: run build_catalog and present get_catalog.`
                : `The user chose "${plan.scopeLabel}" with batches of ${plan.batchSize} in a form. Tell them the plan briefly, ` +
                  `then capture and save this batch without asking in between: ${first.join(", ")}.`,
          });
        }
      }

      const staleNote = cacheAge?.note ? ` ${cacheAge.note}` : "";
      const next = activePlan
        ? "A plan for this site already exists. Show its progress and ask whether to continue it (continue_plan) or replace it with a new scope (start_site_plan with replace=true)." +
          staleNote
        : (summary.large
          ? "This is a large site. Show the user the scale and every option in scale.options with its coverage, capture time and token estimate, " +
            "warn about options marked with warning, name the recommended option with recommendedReason, and offer to pick templates from the list. " +
            `Ask which scope and how many pages per batch (default ${DEFAULT_BATCH_SIZE}). Then call start_site_plan. Do not call capture_page before that.`
          : "This site is small. Show the templates and the estimate, recommend analysing every template, and ask the user to confirm or pick fewer. Then call start_site_plan.") +
          staleNote;
      return jsonResult({ ...payload, next });
    } catch (error) {
      return textResult(`discover_templates failed: ${errorMessage(error)}`, true);
    }
  },
);

/**
 * Возраст кэша сайта и проверка главной: если главная поменялась, скорее всего был редизайн,
 * и старые разборы других шаблонов тоже устарели.
 */
async function siteCacheAge(site: string, urls: string[], homeUrl: string) {
  const dates = await analysisDates(site, urls);
  if (dates.size === 0) return null;
  const sorted = [...dates.values()].sort();
  const oldest = sorted[0];
  const staleUrls = [...dates.entries()].filter(([, savedAt]) => ageDays(savedAt) >= STALE_DAYS).map(([page]) => page);
  let home = null as null | {
    analysedAt: string;
    ageDays: number;
    verdict: string;
    checkedAt: string | null;
    changedSections: string[];
  };
  const homeAnalysis = await readAnalysis(homeUrl);
  if (homeAnalysis) {
    const record = await readFreshness(homeUrl);
    let standing = standingRecord(homeAnalysis, record);
    if (needsCheck(homeAnalysis, record)) standing = (await checkFreshness(homeUrl))?.record ?? standing;
    home = {
      analysedAt: homeAnalysis.savedAt,
      ageDays: ageDays(homeAnalysis.savedAt),
      verdict: standing?.verdict ?? (ageDays(homeAnalysis.savedAt) >= STALE_DAYS ? "not checked" : "fresh"),
      checkedAt: standing?.checkedAt ?? null,
      changedSections: standing?.sections.filter((check) => check.verdict !== "same").map((check) => check.caption) ?? [],
    };
  }

  let note = "";
  if (staleUrls.length > 0) {
    note =
      `The cache of this site is old: ${staleUrls.length} of the cached pages were analysed more than ${STALE_DAYS} days ago ` +
      `(oldest on ${oldest.slice(0, 10)}). `;
    if (home?.verdict === "changed") {
      note +=
        `The homepage layout changed (${home.changedSections.join(", ") || "several sections"}), so the site was probably redesigned. ` +
        "Tell the user and recommend a fresh analysis: start_site_plan with reanalyseStale=true re-captures the old pages instead of reusing them. " +
        "Let the user decide.";
    } else if (home?.verdict === "same") {
      note += "The homepage layout was checked and is unchanged, so reusing the cache is reasonable. Mention it to the user.";
    } else {
      note +=
        "The homepage could not be confirmed as unchanged. Mention the age and offer reanalyseStale=true as an option.";
    }
  }
  return {
    cachedPages: dates.size,
    oldestAnalysis: oldest,
    newestAnalysis: sorted[sorted.length - 1],
    staleAfterDays: STALE_DAYS,
    stalePages: staleUrls.length,
    homepage: home,
    note,
  };
}

async function createPlan(
  site: string,
  siteUrl: string,
  sitePageCount: number | null,
  choice: ScopeChoice & { urls?: string[]; reanalyseStale?: boolean },
  requestedUrl?: string,
): Promise<SitePlan> {
  const batchSize = Math.min(MAX_BATCH_SIZE, Math.max(1, Math.round(choice.batchSize ?? DEFAULT_BATCH_SIZE)));
  const stored = await readTemplates(site);
  let items;
  let scopeLabel: string;
  if (choice.scope === "urls") {
    const urls = choice.urls?.length ? choice.urls : requestedUrl ? [requestedUrl] : [];
    if (urls.length === 0) throw new Error("scope urls needs at least one URL");
    for (const raw of urls) {
      if (siteDirName(raw) !== site) throw new Error(`${raw} is not a page of ${site}`);
    }
    items = itemsFromUrls(urls, stored?.templates ?? null);
    scopeLabel = urls.length === 1 ? `one page: ${normalizeUrl(urls[0])}` : `${urls.length} chosen pages`;
  } else {
    if (!stored) throw new Error(`no template list for ${site}; call discover_templates first`);
    const chosen = templatesForScope(stored.templates, choice.scope, { top: choice.top, patterns: choice.patterns });
    if (chosen.length === 0) throw new Error("the chosen scope has no templates");
    items = itemsFromTemplates(chosen);
    scopeLabel =
      choice.scope === "all"
        ? `every template (${chosen.length})`
        : choice.scope === "repeated"
          ? `homepage and repeated templates (${chosen.length})`
          : choice.scope === "top"
            ? `the ${chosen.length} largest templates`
            : `${chosen.length} chosen templates`;
  }
  return newPlan({
    site,
    siteUrl,
    scope: choice.scope,
    scopeLabel,
    batchSize,
    sitePageCount: sitePageCount ?? stored?.pageCount ?? null,
    items,
    ...(choice.reanalyseStale
      ? { reanalyseBefore: new Date(Date.now() - STALE_DAYS * 86_400_000).toISOString() }
      : {}),
  });
}

/** Страницы из кэша, которые план засчитает готовыми: устаревшие не считаются при reanalyseStale. */
function reusable(plan: SitePlan, site: string): Promise<Set<string>> {
  return analysedUrls(site, pendingUrls(plan), plan.reanalyseBefore);
}

server.registerTool(
  "start_site_plan",
  {
    title: "Start site plan",
    description:
      "Store the analysis plan the user approved for one site and release the first batch of pages. " +
      "Call only after showing the discover_templates summary and getting the user's answer. " +
      "scope: all | repeated (homepage and templates with 2+ pages) | top (largest N templates) | patterns (templates the user picked) | urls (explicit pages). " +
      "The server then allows capture_page only for pages of the current batch and stops at a checkpoint after each batch.",
    inputSchema: {
      site: z.string().min(1).describe("Site host or any URL of the site"),
      scope: z.enum(["all", "repeated", "top", "patterns", "urls"]).describe("What the user chose to analyse"),
      batchSize: z
        .number()
        .int()
        .min(1)
        .max(MAX_BATCH_SIZE)
        .optional()
        .describe(`Pages per batch before the checkpoint, default ${DEFAULT_BATCH_SIZE}`),
      top: z.number().int().min(1).max(500).optional().describe(`For scope top: how many templates, default ${DEFAULT_TOP}`),
      patterns: z.array(z.string()).max(500).optional().describe("For scope patterns: template patterns exactly as listed"),
      urls: z.array(z.string()).max(500).optional().describe("For scope urls: page URLs"),
      replace: z.boolean().optional().describe("Replace an unfinished plan of this site"),
      reanalyseStale: z
        .boolean()
        .optional()
        .describe(`Re-capture pages whose cached analysis is older than ${STALE_DAYS} days instead of reusing it. Only when the user chose a fresh analysis`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ site, scope, batchSize, top, patterns, urls, replace, reanalyseStale }) => {
    try {
      const siteKey = siteKeyFromInput(site);
      const existing = await readPlan(siteKey);
      if (existing && existing.status !== "done" && existing.status !== "stopped" && !replace) {
        return planBlock(
          `${siteKey} already has an unfinished plan (${existing.scopeLabel}, ${pendingUrls(existing).length} pages left). ` +
            "Ask the user whether to continue it (continue_plan) or replace it (start_site_plan with replace=true).",
        );
      }
      const stored = await readTemplates(siteKey);
      const siteUrl = stored?.siteUrl ?? `https://${siteKey}/`;
      const plan = await createPlan(siteKey, siteUrl, stored?.pageCount ?? null, {
        scope,
        batchSize,
        top,
        patterns,
        urls,
        reanalyseStale,
      });
      const snapshot = await catalogSnapshot(siteKey);
      releaseNextBatch(plan, await reusable(plan, siteKey), snapshot.typeCount ?? 0);
      await writePlan(plan);
      return planResult(plan, { planCreated: true, totalPages: plan.items.length });
    } catch (error) {
      return textResult(`start_site_plan failed: ${errorMessage(error)}`, true);
    }
  },
);

server.registerTool(
  "continue_plan",
  {
    title: "Continue plan",
    description:
      "Release the next batch of the site plan after the user agreed at a checkpoint, or resume a stopped plan. " +
      "Optionally change the batch size or skip pages the user does not want.",
    inputSchema: {
      site: z.string().min(1).describe("Site host or any URL of the site"),
      batchSize: z.number().int().min(1).max(MAX_BATCH_SIZE).optional().describe("New batch size from now on"),
      skip: z.array(z.string()).max(500).optional().describe("Page URLs or template patterns to drop from the plan"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ site, batchSize, skip }) => {
    try {
      const siteKey = siteKeyFromInput(site);
      const plan = await readPlan(siteKey);
      if (!plan) return planBlock(`no plan for ${siteKey}; call discover_templates and start_site_plan`);
      if (plan.status === "active" && batchRemaining(plan).length > 0) {
        return planBlock(
          `The current batch is not finished: ${batchRemaining(plan).join(", ")}. Capture and save these pages first.`,
        );
      }
      if (batchSize) plan.batchSize = batchSize;
      if (skip?.length) {
        const wanted = new Set(skip.map((value) => (/^https?:\/\//i.test(value) ? normalizeUrl(value) : value)));
        for (const item of plan.items) {
          if (item.status === "pending" && (wanted.has(item.url) || (item.pattern && wanted.has(item.pattern)))) {
            item.status = "skipped";
          }
        }
      }
      const snapshot = await catalogSnapshot(siteKey);
      const next = releaseNextBatch(plan, await reusable(plan, siteKey), snapshot.typeCount ?? 0);
      await writePlan(plan);
      return planResult(plan, next.length === 0 ? { finished: true } : {});
    } catch (error) {
      return textResult(`continue_plan failed: ${errorMessage(error)}`, true);
    }
  },
);

server.registerTool(
  "stop_plan",
  {
    title: "Stop plan",
    description: "Stop the site plan when the user wants to finish early. Saved pages and the catalog stay in the shared cache.",
    inputSchema: { site: z.string().min(1).describe("Site host or any URL of the site") },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ site }) => {
    try {
      const siteKey = siteKeyFromInput(site);
      const plan = await readPlan(siteKey);
      if (!plan) return planBlock(`no plan for ${siteKey}`);
      plan.status = plan.status === "done" ? "done" : "stopped";
      plan.currentBatch = [];
      await writePlan(plan);
      return planResult(plan);
    } catch (error) {
      return textResult(`stop_plan failed: ${errorMessage(error)}`, true);
    }
  },
);

server.registerTool(
  "get_site_plan",
  {
    title: "Get site plan",
    description:
      "Read the analysis plan of a site from the shared cache: progress, site coverage, catalog size, new section types in the last batch, " +
      "what is left with its estimate, and what to do next. Use it at checkpoints and to resume a plan in a new chat.",
    inputSchema: { site: z.string().min(1).describe("Site host or any URL of the site") },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  async ({ site }) => {
    try {
      const siteKey = siteKeyFromInput(site);
      const plan = await readPlan(siteKey);
      if (!plan) return textResult(`no plan for ${siteKey}; call discover_templates first`, true);
      return planResult(plan);
    } catch (error) {
      return textResult(errorMessage(error), true);
    }
  },
);

type Gate = { blocked: ToolResult | null; planned: boolean };

/** Можно ли снимать страницу: план, порция и лимит съёмок без плана. */
async function captureGate(url: string): Promise<Gate> {
  const site = siteDirName(url);
  const plan = await readPlan(site);
  if (plan && (plan.status === "active" || plan.status === "checkpoint")) {
    const item = plan.items.find((entry) => entry.url === url);
    if (plan.status === "checkpoint") {
      return {
        planned: true,
        blocked: planBlock(
          `Checkpoint for ${site}: the batch is finished. Stop capturing, run build_catalog and save_catalog, call get_site_plan, ` +
            "show the user the progress and ask whether to continue. Call continue_plan only after they agree.",
        ),
      };
    }
    if (!item) {
      return {
        planned: true,
        blocked: planBlock(
          `${url} is not in the approved plan for ${site} (${plan.scopeLabel}). Ask the user before adding pages: ` +
            "start_site_plan with replace=true and a new scope, or finish the current plan first.",
        ),
      };
    }
    if (item.status === "pending" && !plan.currentBatch.includes(url)) {
      return {
        planned: true,
        blocked: planBlock(
          `${url} is in the plan but not in the current batch. Capture the current batch first: ${batchRemaining(plan).join(", ")}.`,
        ),
      };
    }
    return { planned: true, blocked: null };
  }
  const seen = unplannedCaptures.get(site) ?? new Set<string>();
  if (!seen.has(url) && seen.size >= UNPLANNED_CAPTURE_LIMIT) {
    return {
      planned: false,
      blocked: planBlock(
        `${seen.size} pages of ${site} were captured in this session without a plan. ` +
          "Before capturing more, call discover_templates, show the user the scale and the estimate, and start an approved plan with start_site_plan.",
      ),
    };
  }
  return { planned: false, blocked: null };
}

function noteUnplannedCapture(url: string): void {
  const site = siteDirName(url);
  const seen = unplannedCaptures.get(site) ?? new Set<string>();
  seen.add(url);
  unplannedCaptures.set(site, seen);
}

/** Страница разобрана: отмечаем в плане и, если порция закрыта, отдаём контрольную точку. */
async function recordPlanProgress(url: string, info: { cached: boolean; sectionCount: number }) {
  const site = siteDirName(url);
  const plan = await readPlan(site);
  if (!plan || (plan.status !== "active" && plan.status !== "checkpoint")) return null;
  const result = markDone(plan, url, info);
  if (!result.inPlan) return null;
  await writePlan(plan);
  if (result.batchComplete || result.planComplete) {
    const report = planReport(plan, await catalogSnapshot(site));
    return { plan: report, next: checkpointMessage(report) };
  }
  // Внутри порции каталог не пересчитываем: на бакете это чтение всех разборов сайта.
  const report = planReport(plan, { typeCount: null, pendingSections: null });
  if (result.batchRemaining.length === 0) {
    return { plan: { progress: report.progress }, next: checkpointMessage(report) };
  }
  return {
    plan: { progress: report.progress, batchRemaining: result.batchRemaining },
    next: `Continue with the next page of this batch without asking: ${result.batchRemaining[0]}.`,
  };
}

server.registerTool(
  "capture_page",
  {
    title: "Capture page",
    description:
      "Return a cached section analysis of the page if any user already made one; otherwise take a full-page screenshot with Playwright " +
      "and return it as image tiles for the chat model to split into unique sections. " +
      `A cached analysis older than ${STALE_DAYS} days is checked first: the server captures the top of the live page and compares ` +
      "the first sections with the cache, then says whether the layout changed. " +
      "Takes 20-60 seconds on a cache miss or a check. Follow the returned instructions and finish with save_sections.",
    inputSchema: {
      url: z.string().min(1).describe("Page URL, including https://"),
      force: z
        .boolean()
        .optional()
        .describe("Ignore cached analysis and screenshot, capture the page again. Use only after the user agreed to a new analysis"),
      skipFreshnessCheck: z
        .boolean()
        .optional()
        .describe("Return an old cached analysis without checking the live page, when the user chose to keep it"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ url, force, skipFreshnessCheck }) => {
    let normalized: string;
    try {
      normalized = normalizeUrl(url);
    } catch (error) {
      return textResult(errorMessage(error), true);
    }

    if (!force) {
      const cached = await readAnalysis(normalized);
      const plan = cached ? await readPlan(siteDirName(normalized)) : null;
      const planWantsFresh =
        cached && plan?.reanalyseBefore && Date.parse(cached.savedAt) < Date.parse(plan.reanalyseBefore);
      if (cached && !planWantsFresh) {
        const freshness = await freshnessForCache(normalized, cached, skipFreshnessCheck === true);
        const content: ToolContent[] = [
          { type: "text", text: cachedAnalysisMessage(cached) },
          ...freshness.content,
          { type: "text", text: JSON.stringify(cached, null, 2) },
        ];
        // Устаревший разбор не засчитываем в план, пока пользователь не решит, оставить его или переснять.
        if (!freshness.changed) {
          const progress = await recordPlanProgress(normalized, { cached: true, sectionCount: cached.sectionCount });
          if (progress) content.push({ type: "text", text: JSON.stringify(progress, null, 2) });
        }
        return { content };
      }
    }

    try {
      const gate = await captureGate(normalized);
      if (gate.blocked) return gate.blocked;
      const existing = force ? null : await readCapture(normalized);
      const meta = existing ?? (await capturePage(normalized)).meta;
      if (!gate.planned) noteUnplannedCapture(normalized);

      const content: ToolContent[] = [
        {
          type: "text",
          text:
            `${existing ? "Screenshot taken from cache" : "Page captured"}: ${meta.pageUrl} (${meta.title || "no title"}), ` +
            `full height ${meta.pageHeight}px at ${meta.viewportWidth}px width` +
            `${meta.truncated ? ", page was longer and got cut at the height limit" : ""}. ` +
            `${meta.tiles.length} tiles follow, each labelled with its share of the page height. ` +
            modelAdviceShort() + " " + ANALYSIS_GUIDE,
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
      const progress = await recordPlanProgress(normalized, { cached: false, sectionCount: analysis.sectionCount });
      return jsonResult({
        saved: true,
        pageUrl: analysis.pageUrl,
        sectionCount: analysis.sectionCount,
        cacheDir: cacheUri(entryObjectKey(normalized)),
        sections: analysis.sections,
        ...(missingLayout > 0
          ? { note: `${missingLayout} sections have no layout text; the site catalog groups better with it` }
          : {}),
        ...(progress
          ? progress
          : {
              next:
                `Single page saved. If the user wants more pages of ${siteDirName(normalized)}, call discover_templates, ` +
                "show the scale and the estimate, and agree on a plan before capturing more.",
            }),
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
      return jsonResult({
        ...analysis,
        cacheDir: cacheUri(entryObjectKey(normalized)),
        freshness: await freshnessStatus(normalized),
      });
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
  .describe("Site host or any URL of the site, e.g. example.com or https://example.com/");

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
      const plan = await readPlan(siteKey);
      const atCheckpoint = plan && (plan.status === "checkpoint" || plan.status === "done");
      return jsonResult({
        saved: true,
        site: state.site,
        typeCount: result.catalog.typeCount,
        occurrenceCount: result.catalog.occurrenceCount,
        createdTypes: result.created,
        extendedTypes: result.extended,
        movedSections: result.moved,
        pendingSections: result.pendingLeft,
        next:
          result.pendingLeft > 0
            ? "Call build_catalog for the next batch."
            : atCheckpoint
              ? "Catalog is up to date. Call get_site_plan and show the user the checkpoint before doing anything else."
              : "Done. Call get_catalog to present the result.",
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
