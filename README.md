# section-decompose

An MCP server that splits web pages into unique visual sections, and whole sites into a catalog of unique section types, so a developer can estimate, plan, or rebuild them later.

Ask the chat:

> Split https://example.com/ into sections.

The model in your chat (Cursor, Claude Desktop, Claude Code, VS Code, Windsurf, any MCP client) gets screenshots of the page from this server, marks the sections (hero, card grid, testimonials, pricing, footer, …), and stores the result. The next time anyone asks for the same page, it comes from the cache instantly.

## Contents

- [What it does and what it does not](#what-it-does-and-what-it-does-not)
- [How it works](#how-it-works)
- [Which model to use](#which-model-to-use)
- [Requirements](#requirements)
- [Install](#install)
- [Configuration (.env)](#configuration-env)
- [Storage](#storage)
- [Connect to an MCP client](#connect-to-an-mcp-client)
- [Usage scenarios](#usage-scenarios)
- [Tools reference](#tools-reference)
- [Cache layout and file formats](#cache-layout-and-file-formats)
- [Adapting it to your tasks](#adapting-it-to-your-tasks)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

## What it does and what it does not

The server:

- captures a full-page screenshot with Playwright (Chromium) and gives it to the chat model as tiles;
- crops one image per section after the model marks section boundaries;
- groups sections of a whole site into a catalog of unique types, with variants and occurrences;
- plans large sites: groups pages into URL templates, estimates time and tokens, and releases pages in batches with checkpoints;
- keeps a cache (local folder or any S3-compatible bucket) so one analysis is reused by everyone who shares the cache;
- checks old cached analyses against the live page and reports layout changes.

The server **does not include a neural network** and does not call any model API. All visual analysis is done by the model you selected in the chat. The server also never estimates cost, hours, or complexity; it only produces the decomposition.

## How it works

```mermaid
sequenceDiagram
    participant U as User
    participant M as Chat model
    participant S as section-decompose
    participant C as Cache (local or S3)
    U->>M: Split example.com into sections
    M->>S: capture_page(url)
    S->>C: cached analysis?
    alt cache hit
        C-->>S: analysis.json
        S-->>M: saved sections
    else cache miss
        S->>S: Playwright screenshot, tiles
        S-->>M: tiles (images) + instructions
        M->>M: marks sections
        M->>S: save_sections(url, sections)
        S->>C: analysis.json, section images
    end
    M-->>U: list of sections
```

For a whole site the flow is: `discover_templates` → the user picks a scope → `start_site_plan` → batches of `capture_page` + `save_sections` → `build_catalog` + `save_catalog` at each checkpoint → `get_catalog`.

## Which model to use

The quality of the result depends entirely on the chat model: it has to see section boundaries in screenshots and keep many images in context. Recommended:

- Claude Opus (latest)
- Fable 5.2
- GPT-5 (high reasoning)
- Gemini Pro (latest)

Other models, especially smaller, older, or text-only ones, often merge or miss sections and produce a noisy catalog.

The server cannot see or switch the chat model (MCP does not expose it). Instead, on the first tool call of every session it tells the model to warn the user once and to name the recommended models. The list comes from `SECTION_RECOMMENDED_MODELS` in `.env`, so you can change it without touching code.

## Requirements

- Node.js 18 or newer
- About 400 MB of disk for Chromium
- macOS, Linux, or Windows

## Install

```bash
git clone <your-repo-url> section-decompose
cd section-decompose
npm install
npm run playwright:install   # downloads Chromium for Playwright
cp .env.example .env         # optional: the chat can create it for you
```

## Configuration (.env)

All settings live in `.env` in the project root. A template with comments is in [`.env.example`](.env.example).

How settings are read:

1. Variables from the `env` block of your MCP client config (`mcp.json`) win. Changing them needs an MCP server restart.
2. Then `.env` in the project root (or the file in `SECTION_ENV_FILE`). The server re-reads it on every tool call, so edits apply at once.
3. Then built-in defaults.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `SECTION_STORAGE` | yes | empty | `local` or `s3`. When empty, the chat asks the user and writes the answer here. |
| `SECTION_CACHE_DIR` | no | `.cache` | Local cache folder for `local`. Relative paths are resolved from the project root. |
| `SECTION_S3_ENDPOINT` | for `s3` | — | S3 API endpoint of the provider, without the bucket name. |
| `SECTION_S3_REGION` | for `s3` | — | Region of the bucket. |
| `SECTION_S3_BUCKET` | for `s3` | — | Bucket name. |
| `SECTION_S3_ACCESS_KEY` | for `s3` | — | Access key id. |
| `SECTION_S3_SECRET_KEY` | for `s3` | — | Secret access key. |
| `SECTION_S3_FORCE_PATH_STYLE` | no | `false` | `true` for providers that need `endpoint/bucket/key` URLs (MinIO, Cloudflare R2). |
| `SECTION_S3_PREFIX` | no | empty | Folder inside the bucket, when the bucket also holds other data. |
| `SECTION_RECOMMENDED_MODELS` | no | see above | Comma-separated models the server recommends once per session. |
| `SECTION_STALE_DAYS` | no | `30` | A cached analysis older than this is checked against the live page. |
| `SECTION_ENV_FILE` | no | `<project>/.env` | Another settings file. Set it only in the `env` block of `mcp.json`. |

## Storage

### Choosing storage in the chat

You do not need to configure anything before the first run. When `SECTION_STORAGE` is empty, the first tool call does not capture anything. Instead the model asks you:

> Where should I keep the analysis data: locally on this computer, or in an S3-compatible storage?

- **Locally**: the model calls `set_storage(mode="local")`, the server writes `SECTION_STORAGE=local` to `.env`, and the work continues.
- **Storage**: the model calls `set_storage(mode="s3", provider=...)`. The server writes `SECTION_STORAGE=s3` and empty connection variables to `.env`, pre-filling the region and endpoint when the provider has fixed ones. It then tells you which variables to fill in which file. You type the keys into `.env` yourself, never into the chat. Then the model calls `get_storage` to check access.

When the client supports MCP elicitation (forms), the server shows this choice as a form directly.

If `SECTION_STORAGE=s3` but some variables are missing or wrong, every tool answers with the list of problems, the path to `.env`, and hints per provider. Nothing is written to a local folder silently.

### Local storage

```bash
SECTION_STORAGE=local
SECTION_CACHE_DIR=            # optional, default .cache/ in the project
```

Only you see the cache. To share it later, copy the folder into a bucket (see [Moving a local cache to S3](#moving-a-local-cache-to-s3)).

### S3-compatible storage

One bucket can be shared by a whole team: a page analysed once is reused by everyone. Any storage with the S3 API works through the same settings.

| Provider | `SECTION_S3_ENDPOINT` | `SECTION_S3_REGION` | `SECTION_S3_FORCE_PATH_STYLE` |
| --- | --- | --- | --- |
| AWS S3 | `https://s3.<region>.amazonaws.com` | `eu-central-1`, `us-east-1`, … | `false` |
| DigitalOcean Spaces | `https://<region>.digitaloceanspaces.com` | `fra1`, `nyc3`, `ams3`, … | `false` |
| Cloudflare R2 | `https://<account_id>.r2.cloudflarestorage.com` | `auto` | `true` |
| MinIO | `http://<host>:9000` | `us-east-1` | `true` |
| Backblaze B2 | `https://s3.<region>.backblazeb2.com` | `eu-central-003`, `us-west-004`, … | `false` |
| Other (Wasabi, Scaleway, Yandex Object Storage, Ceph, …) | the provider's S3 endpoint | the bucket's region | as the provider requires |

Example for DigitalOcean Spaces:

```bash
SECTION_STORAGE=s3
SECTION_S3_ENDPOINT=https://fra1.digitaloceanspaces.com
SECTION_S3_REGION=fra1
SECTION_S3_BUCKET=my-section-cache
SECTION_S3_ACCESS_KEY=...
SECTION_S3_SECRET_KEY=...
```

If you paste a bucket URL such as `https://my-section-cache.fra1.digitaloceanspaces.com`, the server strips the bucket name from it.

Permissions the key needs on the bucket: read objects (`GetObject`, `HeadObject`), write objects (`PutObject`), and list the bucket (`ListBucket`). Deleting is never needed. Example AWS IAM policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": "arn:aws:s3:::my-section-cache" },
    { "Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject"], "Resource": "arn:aws:s3:::my-section-cache/*" }
  ]
}
```

Objects are written private. Images are processed on disk, so the server keeps a temporary copy of the objects it works with in `<os tmp>/section-decompose/<bucket>/`. Object keys in the bucket have the same layout as the local cache folders.

Storage without the S3 API (Google Cloud Storage in native mode, Azure Blob) is not built in. GCS has an S3-compatible interoperability mode with HMAC keys that works as is. For anything else, see [Another storage backend](#another-storage-backend).

### Moving a local cache to S3

The server does not upload an existing local cache on its own. Copy it with any S3 tool, for example:

```bash
aws s3 sync .cache/ s3://my-section-cache/ --endpoint-url https://fra1.digitaloceanspaces.com
```

Then switch `SECTION_STORAGE` to `s3`.

## Connect to an MCP client

The server speaks MCP over stdio. Use absolute paths. Put settings in `.env`; the `env` block in client configs is optional and overrides `.env`.

**Cursor**: `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (per project):

```json
{
  "mcpServers": {
    "section-decompose": {
      "command": "/absolute/path/section-decompose/node_modules/.bin/tsx",
      "args": ["/absolute/path/section-decompose/src/mcp.ts"]
    }
  }
}
```

**Claude Desktop**: `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows), same JSON as above.

**Claude Code**:

```bash
claude mcp add section-decompose -- /absolute/path/section-decompose/node_modules/.bin/tsx /absolute/path/section-decompose/src/mcp.ts
```

**VS Code** (`.vscode/mcp.json`):

```json
{
  "servers": {
    "section-decompose": {
      "type": "stdio",
      "command": "/absolute/path/section-decompose/node_modules/.bin/tsx",
      "args": ["/absolute/path/section-decompose/src/mcp.ts"]
    }
  }
}
```

**Windsurf**: `~/.codeium/windsurf/mcp_config.json`, same shape as Cursor.

On Windows use `node_modules\\.bin\\tsx.cmd` as the command.

Restart the server in the client's MCP settings after changing its config. Changes in `.env` apply without a restart.

## Usage scenarios

### One page

> Split the homepage https://example.com/ into sections.

The model calls `capture_page`, receives the tiles, marks sections, and calls `save_sections`. Each section gets:

- `caption`: a developer-facing name of the layout, for example `Hero: full-bleed photo + H1`;
- `topPercent` / `bottomPercent`: its position as a share of the page height;
- `summary`: one sentence;
- `layout`: markup only (grid, columns, element order, background, buttons), without copy text or a description of the photos.

A repeated request returns the saved analysis and says it came from the cache. To redo it, ask for a new analysis; the model calls `capture_page` with `force=true`.

### A whole site: catalog of unique sections

> Split the site https://example.com/ into unique sections.

1. **Templates and scale.** `discover_templates` finds pages (sitemap and homepage links) and groups them by URL shape: `/work/alpha` and `/work/beta` are one template, `/work/:slug`. Top-level paths stay separate (`/about` and `/contact` differ). Pagination (`/blog/page/2`) and locale prefixes stay inside their template. It returns the scale: pages, templates, what is cached, and an estimate per scope option.
2. **Plan.** The model shows the options, names the recommended one, and asks what to analyse and how many pages per batch. It never picks the scope itself. `start_site_plan` stores the approved plan.
3. **Batches.** The server releases pages in batches (5 by default). The model captures and saves each page of a batch without asking in between.
4. **Checkpoint.** After every batch the server stops capturing. The model updates the catalog (`build_catalog` and `save_catalog` until nothing is pending), shows progress, coverage, new section types, and what is left, then asks whether to continue (`continue_plan`), stop (`stop_plan`), or change the plan.
5. **Result.** `get_catalog` returns the unique section types: name, layout, variants, occurrence count, and pages.

Scope options:

| Scope | What it covers |
| --- | --- |
| only the sent URL | one page, no catalog |
| `repeated` | the homepage and every template with 2+ pages |
| `top` | the N largest templates (10 by default) |
| `patterns` | templates the user picks from the list |
| `urls` | pages the user lists |
| `all` | every template, one example page each |

For a small site the server recommends every template. For a larger one it recommends the repeated templates, which usually cover most of the site, since single-page templates are mostly one-off landing pages. When even that set is long, it recommends the largest templates first.

**Grouping rule.** One type is something that can be built as one component with parameters. Different text, photos, colours, a mirrored arrangement, a different card count, a dark or light theme, or an optional button are variants of one type. A different structure (another grid, another set of elements, a carousel instead of a static grid) is a different type. The site header and footer are one type each.

**Why batches.** Every analysed page puts 6–12 screenshots into the chat, and after about 10 pages the context gets heavy. So the server refuses `capture_page` for pages outside the current batch, allows at most 3 unplanned captures per site per session, and suggests a new chat after about 10 pages. The plan lives in the cache (`plan.json`), so a new chat resumes it with `get_site_plan`.

**Estimates** are for this analysis run only (capture time: 20–60 s per page; images and a rough token range), never for building the site.

### Continuing in a new chat

> Continue the analysis plan for example.com.

The model calls `get_site_plan`, shows the progress, and continues with `continue_plan`. Pages someone else already analysed are taken from the cache.

### Old cache and layout changes

A cached analysis older than `SECTION_STALE_DAYS` (30) is checked before it is returned:

1. The server captures the top of the live page (20–40 s, no tokens).
2. It compares the first 3 cached sections taller than 120 px with the same part of the live page: block edges, columns and gaps in a downscaled outline, plus a structural skeleton (blocks, columns, images, buttons, headings, background theme). Text, photos and colours barely matter.
3. The verdict is `same` (the result is returned as verified), `changed` (the model says which sections differ and asks whether to re-analyse), or `unclear` (the model also gets before/after previews and judges the layout).

A new analysis runs only after the user agrees (`force=true`); `skipFreshnessCheck=true` keeps the old result without a check. A passed check keeps the cache current for another period. A failed check (site down) is retried after a day. For a whole site, `discover_templates` checks the homepage; if it changed, the model suggests `start_site_plan` with `reanalyseStale=true`.

## Tools reference

| Tool | Parameters | What it does |
| --- | --- | --- |
| `set_storage` | `mode` (`local`/`s3`), `provider?`, `cacheDir?` | Saves the storage choice to `.env`. For `s3` adds empty connection variables and returns what to fill. |
| `get_storage` | — | Shows where data is kept, what is missing, and checks access. Never shows keys. |
| `capture_page` | `url`, `force?`, `skipFreshnessCheck?` | Cache hit: the saved sections (after a freshness check if old). Miss: screenshot tiles of about 1000 px (up to 12) plus instructions. |
| `save_sections` | `url`, `sections[]`, `model?` | Stores the split, crops section images, assigns stable ids. |
| `get_analysis` | `url` | Stored split with its age and the last freshness check. |
| `get_section_image` | `url`, `index` | Image of one section. |
| `list_analyses` | — | Pages in the cache, newest first. |
| `discover_pages` | `url` | Site pages from the sitemap and homepage links. Does not need storage. |
| `discover_templates` | `url` | URL templates, scale summary, scope options and estimates. Call first for a whole site. |
| `start_site_plan` | `site`, `scope`, `batchSize?`, `top?`, `patterns?`, `urls?`, `replace?`, `reanalyseStale?` | Stores the approved plan and releases the first batch. |
| `continue_plan` | `site`, `batchSize?`, `skip?` | Next batch after the user agrees at a checkpoint. |
| `stop_plan` | `site` | Stops the plan; saved pages and the catalog stay. |
| `get_site_plan` | `site` | Progress, coverage, catalog size, what is left, what to do next. |
| `build_catalog` | `site` | Next batch (20) of ungrouped sections with thumbnails, plus existing types with reference images. |
| `save_catalog` | `site`, `types[]`, `model?` | Stores the grouping; `key` extends a type, no `key` creates one. |
| `get_catalog` | `site`, `withImages?` | Unique section types with layout, variants, counts and pages. |

Every tool except `set_storage`, `get_storage`, and `discover_pages` requires configured storage.

## Cache layout and file formats

Each site is a folder named after the host. Each page is a readable slug of the path plus a short hash of the URL, so pages that differ only by case or special characters stay separate. In S3 the object keys are the same (under `SECTION_S3_PREFIX`, if set).

```
.cache/
  www.example.com/
    home-a1b2c3d4/
      page.png              full screenshot, 1440 px wide, up to 16000 px tall
      tiles/tile-N.jpg      tiles sent to the model
      capture.json          screenshot metadata and page skeleton
      analysis.json         the section split
      freshness.json        the last freshness check
      sections/section-N.png  cropped sections
      url.txt               the page URL
    pricing-5e6f7a8b/
    catalog.json            catalog of unique section types
    catalog/<key>.png       reference image per type
    templates.json          last discover_templates result
    plan.json               the approved plan and its progress
```

All JSON files have `schemaVersion: 1`. The full types are in `src/cache.ts`, `src/catalog.ts`, `src/plan.ts`, and `src/freshness.ts`. The main ones:

`analysis.json`

```json
{
  "schemaVersion": 1,
  "pageUrl": "https://www.example.com/",
  "savedAt": "2026-11-27T10:00:00.000Z",
  "model": "Claude Opus",
  "sectionCount": 2,
  "sections": [
    {
      "id": "s_cc24e3d4e3",
      "index": 0,
      "caption": "Hero: full-bleed photo + H1",
      "summary": "Opening screen with a headline and one call to action.",
      "layout": "full-width background image, centered H1, subtitle, one primary button",
      "topPercent": 0,
      "bottomPercent": 18.5,
      "imageFile": "sections/section-0.png"
    }
  ]
}
```

`catalog.json`

```json
{
  "schemaVersion": 1,
  "site": "www.example.com",
  "createdAt": "…",
  "updatedAt": "…",
  "models": ["Claude Opus"],
  "typeCount": 1,
  "occurrenceCount": 3,
  "types": [
    {
      "key": "hero-photo-h1",
      "name": "Hero: full-bleed photo + H1",
      "kind": "section",
      "layout": "full-width background image, centered H1, subtitle, one primary button",
      "variants": ["dark", "with eyebrow"],
      "referenceImage": "catalog/hero-photo-h1.png",
      "occurrences": [
        { "sectionId": "s_cc24e3d4e3", "pageUrl": "https://www.example.com/", "index": 0, "caption": "…", "variant": "dark" }
      ]
    }
  ]
}
```

Since the cache is plain files and JSON, other tools (estimation sheets, design-system audits, scripts) can read it directly from the folder or the bucket.

## Adapting it to your tasks

The code is small and split by concern:

| File | What is there |
| --- | --- |
| `src/mcp.ts` | MCP server, tool definitions, prompts for the model, storage and model checks |
| `src/env.ts` | `.env` loading and writing |
| `src/store.ts` | storage backends (local folder, S3) and provider hints |
| `src/models.ts` | recommended models and the model notice |
| `src/cache.ts` | cache keys and JSON types for pages |
| `src/capture.ts` | Playwright capture, tiles, section crops |
| `src/catalog.ts` | site catalog of section types |
| `src/plan.ts` | site plans, batches, checkpoints, estimates |
| `src/templates.ts` | grouping URLs into templates |
| `src/freshness.ts`, `src/skeleton.ts` | layout-change check |
| `src/engine/` | page discovery, scrolling, load waiting, hiding sticky headers and overlays, tracker blocking |

Common changes:

- **What counts as a section, how to describe it.** Edit `ANALYSIS_GUIDE` in `src/mcp.ts`. For example, ask for accessibility notes, component names from your design system, or a different language. Extra fields need to be added to `sectionSchema` in `src/mcp.ts` and to `SavedSection` in `src/cache.ts`.
- **How sections are grouped into types.** Edit `CATALOG_RULES` in `src/mcp.ts` and `catalogTypeSchema` if you need more fields.
- **Screenshot size and tiles.** `VIEWPORT_WIDTH`, `MAX_PAGE_HEIGHT`, `TILE_HEIGHT`, `MAX_TILES`, `TILE_JPEG_QUALITY` in `src/capture.ts`. A mobile decomposition, for example, needs `VIEWPORT_WIDTH = 390` and a matching user agent in `src/engine/browserContext.ts`. Use a separate `SECTION_CACHE_DIR` or bucket prefix for it so results do not mix.
- **Pages that capture badly.** Cookie banners and overlays: `src/engine/hidePageChrome.ts` and `FREEZE_PAGE_SCRIPT` in `src/capture.ts`. Blocked hosts: `src/engine/blockTrackers.ts`. Load waiting: `src/engine/pageLoadReady.ts`.
- **Template grouping.** `src/templates.ts` (pagination and locale rules, depth).
- **Batch sizes and limits.** `DEFAULT_BATCH_SIZE`, `MAX_BATCH_SIZE`, `PAGES_PER_CHAT`, `DEFAULT_TOP` in `src/plan.ts`; `UNPLANNED_CAPTURE_LIMIT` and `CATALOG_BATCH` in `src/mcp.ts`.
- **Freshness thresholds.** `SECTION_STALE_DAYS`, and `SECTIONS_TO_CHECK`, `SAME`, `CHANGED` in `src/freshness.ts`.
- **Recommended models.** `SECTION_RECOMMENDED_MODELS` in `.env`, or `DEFAULT_RECOMMENDED_MODELS` in `src/models.ts`.
- **A new tool.** Add `server.registerTool(name, { title, description, inputSchema, annotations }, handler)` in `src/mcp.ts`. Every registered tool automatically re-reads `.env`, checks storage, and carries the one-time model notice. Add the name to `STORAGE_FREE_TOOLS` if it does not touch the cache.

### Another storage backend

All cache access goes through the exported functions of `src/store.ts`: `readCacheBytes`, `readCacheText`, `writeCacheText`, `writeLocalText`, `publishFile`, `publishTree`, `materialize`, `listChildNames`, `removeStage`, `diskPath`, `cacheUri`. Files are first written to a local folder (`diskPath`) and then published. To add, say, Azure Blob:

1. Add a mode to `StorageMode` and its variables to `storageState()`.
2. Implement put, get, head, and list-with-delimiter for it next to the S3 calls.
3. Add hints for the chat to `PROVIDERS` and to `storageGuide()` in `src/mcp.ts`.

## Security

- Keys live only in `.env` (ignored by git and written with `600` permissions) or in the `env` block of your client config. Never commit them and never paste them into a chat. The server never asks for keys in the chat and never prints them.
- Give the key access to one bucket only, with read, write, and list. No delete.
- The cache contains screenshots of the sites you analysed. Keep the bucket private.
- The server opens the URLs you ask for in a headless browser. Do not point it at internal pages you do not want stored in a shared cache.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Every tool says "STORAGE NOT CONFIGURED" | `SECTION_STORAGE` is empty. Answer the model's question or set it in `.env`. |
| "STORAGE MISCONFIGURED" | Some `SECTION_S3_*` variables are empty or invalid. The message lists them and the file to edit. |
| `.env` edits are ignored | The same variable is set in the `env` block of `mcp.json`, which wins. Remove it there and restart the MCP server. |
| "the storage rejected the keys" | Wrong access or secret key, or a region that does not match the bucket. |
| "bucket … does not exist" | Wrong `SECTION_S3_BUCKET` or endpoint of another region. |
| "access denied" | The key lacks read, write, or list permission on the bucket. |
| "cannot reach …" | Wrong endpoint or no network. For R2 and MinIO also check `SECTION_S3_FORCE_PATH_STYLE=true`. |
| `browserType.launch: Executable doesn't exist` | Chromium is missing: `npm run playwright:install`. |
| Empty areas in screenshots | Lazy content or video without a poster. Headless Chromium does not play H.264; see `src/capture.ts`. |
| Capture takes about a minute | Normal for heavy pages: the server scrolls the page to trigger lazy loading and waits for media. |
| The server does not appear in the client | Paths in the config must be absolute; check the MCP logs of the client. |

## Capture details

- The page is scrolled to the bottom first so lazy loading runs, then captured screen by screen (1440×900) at the real scroll position and stitched, so scroll-triggered reveal animations are visible.
- Animations and transitions are disabled, sticky headers become normal blocks, and menu overlays and cookie banners are hidden.
- A `<video>` with a `poster` is replaced with that image, since headless Chromium does not play H.264.
- Trackers and ad scripts are blocked.

## Development

```bash
npm run typecheck
npm start          # stdio server; logs go to stderr
```

To try the server without a chat client, use the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector node_modules/.bin/tsx src/mcp.ts
```

Changes between versions are listed in [CHANGELOG.md](CHANGELOG.md).

## License

MIT © Ramotion Inc. See [LICENSE](LICENSE).
