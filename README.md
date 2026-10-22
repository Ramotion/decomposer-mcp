# section-decompose

An MCP server that splits a web page into unique visual sections so a developer can estimate each one later.

The server **does not include a neural network**. It does two things:

1. Takes a full-page screenshot with Playwright and returns it to the chat model as tiles.
2. Keeps a shared cache: if someone already analysed the page, it returns that result without capturing again.

The analysis itself (“this is a hero, this is a card grid, this is a footer”) is done by the model connected in the chat client (Cursor, Claude Desktop, and so on). The server does not estimate cost, hours, or complexity.

## Which model to use in chat

The quality of the split depends on the model that looks at the tiles. Use a current model with image support: the latest Claude, GPT, or Gemini generation. Text-only and older models miss section boundaries. The server reminds the model of this in its instructions.

## Requirements

- Node.js 18+
- Chromium for Playwright (installed with the command below)

## Install

```bash
git clone https://gitlab.com/ramotion/tools/decomposer.git section-decompose
cd section-decompose
npm install
npm run playwright:install
```

## Connect to Cursor

`~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "section-decompose": {
      "command": "/absolute/path/section-decompose/node_modules/.bin/tsx",
      "args": ["/absolute/path/section-decompose/src/mcp.ts"],
      "env": {
        "DO_STORAGE_KEY": "<access key from Infisical>",
        "DO_STORAGE_SECRET": "<secret from Infisical>"
      }
    }
  }
}
```

The shared team cache is an S3-compatible bucket (DigitalOcean Spaces). Keys come from the secret store and belong only in the process `env`, never in the repository and never in chat. The server accepts the Infisical names `DO_STORAGE_KEY` and `DO_STORAGE_SECRET`. The same values can be passed as `SECTION_S3_ACCESS_KEY` and `SECTION_S3_SECRET_KEY`.

By default the bucket is `decomposer-mcp` in region `fra1`, endpoint `https://fra1.digitaloceanspaces.com`. Objects are private, and object keys follow the same layout as the local cache folders. Without keys, the server writes to `.cache/` inside the project (or to `SECTION_CACHE_DIR`). An existing on-disk cache is not uploaded to the bucket on its own.

Restart the server in the MCP settings after changing `env`.

## How to use it

In chat: “Split the homepage https://ramotion.com/ into sections.”

The model calls `capture_page`, receives the page tiles, splits them into sections, and stores the result with `save_sections`. The next request for the same page, from any user of the same cache, makes `capture_page` return the saved analysis and say that it came from cache.

### A whole site: catalog of unique sections

In chat: “Split the site https://advectus.net/ into unique sections.”

1. **Templates and scale.** The model calls `discover_templates`. Pages are grouped into templates by URL shape: `/work/firefox` and `/work/turo` are one template, `/work/:slug`. Top-level paths stay separate: `/about` and `/contact` remain different. Pagination (`/blog/page/2`) and a locale prefix, when several languages are present, stay inside the same template. The server also returns a scale summary: how many pages and templates the site has, how many templates are repeated, what is already in the shared cache, and an estimate for each scope option.
2. **Plan.** The model shows the scale and the options, names the recommended one, and asks what to analyse and how many pages per batch. It never picks the scope itself. When the client supports MCP elicitation, the server shows the user this choice as a form directly. The approved plan is stored with `start_site_plan`.
3. **Batches.** The server releases pages in batches (5 by default). For each page the model calls `capture_page` and `save_sections` without asking in between. For each section it writes `layout`: markup only, with no copy and no description of what the pictures show.
4. **Checkpoint.** After each batch the server stops capturing. The model updates the catalog with `build_catalog` and `save_catalog`, then shows the checkpoint from `get_site_plan`: progress, site coverage, new section types from the last batch, and what is left with its estimate. It asks whether to continue (`continue_plan`), stop (`stop_plan`), or change the plan.
5. **Result.** `get_catalog` returns the unique section types: name, layout, variants, how many times each type occurs, and on which pages.

#### Scope options

| Scope | What it covers |
| --- | --- |
| Only the sent URL | One page, no catalog |
| `repeated` | The homepage and every template with 2+ pages |
| `top` | The N largest templates (10 by default) |
| `patterns` | Templates the user picks from the list |
| `urls` | Pages the user lists |
| `all` | Every template, one example page each |

The server recommends a scope. For a small site it recommends every template. For a larger one it recommends the repeated templates, which usually cover most of the site, because single-page templates are mostly one-off landing pages that add few new section types. When even the repeated set is long, it recommends starting with the largest templates.

#### Why batches and checkpoints

Every analysed page puts 6–12 screenshots into the chat. After roughly 10 pages the chat context is heavy, and a long run can stop before the site is done. So:

- capture happens in batches, and the server refuses `capture_page` for pages outside the current batch or the approved plan;
- without a plan, the server allows at most 3 new captures per site per session, then asks for a plan;
- after every batch the user sees progress and decides whether to go on;
- when the last batches added almost no new section types, the checkpoint suggests stopping;
- after about 10 captured pages the checkpoint suggests moving to a new chat. The plan lives in the shared cache next to the catalog (`plan.json`), so a new chat resumes it with `get_site_plan`, and pages someone else already analysed are taken from cache.

#### Estimates

The time and token figures are estimates of this analysis run, not of building the site. Capture time is 20–60 seconds per page. Images and tokens are counted from the screenshots and catalog thumbnails the model receives. The token figure is a rough range because it depends on the model.

Grouping rule: one type is something that can be built as one component with parameters. Different text, photos, colors, a mirrored arrangement, a different card count, a dark or light theme, or an optional button are variants of one type. A different structure (a different grid, a different set of elements, a carousel where there was a static grid) is a different type. The site header and the site footer are one type each.

The catalog grows: after a new page is analysed, `build_catalog` shows only that page’s sections. If a page is analysed again (`force=true` and a new `save_sections`), its old occurrences drop out of the catalog and the new sections go back into the queue.

### Cache age and layout changes

Sites change. A cached analysis older than 30 days (`SECTION_STALE_DAYS`) is checked against the live page before it is returned:

1. The server captures the top of the live page again (about 20–40 seconds, no tokens).
2. It compares the first 3 cached sections that are at least 120px tall with the same part of the live page. The comparison looks at structure, not pixels: block edges, columns and gaps in a downscaled outline, plus the page skeleton (blocks, column count, images, buttons, headings, background theme) saved with every new capture. Text, photos and colours inside a block barely change the result. Older captures have no skeleton, so only the outline is compared for them.
3. The result is `same`, `changed`, or `unclear`:
   - **same**: the cached result is returned with a note that it was verified;
   - **changed**: the model tells the user the cache is out of date and which sections differ, and asks whether to run a new analysis;
   - **unclear**: the model also receives small before/after previews of the doubtful sections and judges the layout itself before asking.
4. A new analysis runs only after the user agrees: `capture_page` with `force=true`. To keep an old result without a check, the model passes `skipFreshnessCheck=true`.

The check result is stored next to the page (`freshness.json`). A passed check keeps the cache current for another 30 days, so other users get the answer at once. A failed check (for example, the site was down) is retried after a day.

For a whole site, `discover_templates` reports how old the cache is and checks the homepage. When the homepage layout changed, the site was probably redesigned, and the model recommends `start_site_plan` with `reanalyseStale=true`: pages analysed more than 30 days ago are captured again instead of being taken from cache.

## Tools

| Tool | What it does |
| --- | --- |
| `capture_page(url, force?, skipFreshnessCheck?)` | On a cache hit, returns the saved sections, after checking the live page if the analysis is older than 30 days. Otherwise returns a screenshot in tiles of about 1000px (up to 12 tiles) plus instructions for the model. `force=true` captures again. |
| `save_sections(url, sections[], model?)` | Stores the model’s split: `caption`, `topPercent`, `bottomPercent`, `summary`, `layout`. Crops one image per section from the full screenshot and assigns stable ids. |
| `get_analysis(url)` | Returns the stored split with its age and the last freshness check. |
| `get_section_image(url, index)` | Returns the image of one section. |
| `list_analyses()` | Lists pages in the cache. |
| `discover_pages(url)` | Finds site pages from the sitemap and homepage links. |
| `discover_templates(url)` | Groups pages into templates by URL shape, without screenshots, and returns the scale summary with scope options and estimates. Call this first for a whole site. |
| `start_site_plan(site, scope, batchSize?, top?, patterns?, urls?, replace?, reanalyseStale?)` | Stores the scope the user approved and releases the first batch. `reanalyseStale=true` re-captures pages with an analysis older than 30 days. |
| `continue_plan(site, batchSize?, skip?)` | Releases the next batch after the user agrees at a checkpoint. Can change the batch size or drop pages and templates. |
| `stop_plan(site)` | Stops the plan early. Saved pages and the catalog stay in cache. |
| `get_site_plan(site)` | Progress, site coverage, catalog size, new types in the last batch, what is left, and what to do next. Resumes a plan in a new chat. |
| `build_catalog(site)` | The next batch of ungrouped sections for a site, with thumbnails, plus existing types and their reference images. |
| `save_catalog(site, types[], model?)` | Stores the grouping. Passing `key` extends an existing type; omitting `key` creates a new type. A section assigned to another type is moved. |
| `get_catalog(site, withImages?)` | The catalog of unique section types: type, layout, variants, occurrence count, and pages. |

## Cache layout

Every page of one site lives under a key named after the host. Inside it, the page key is a readable slug of the path plus a short hash of the URL, so pages that differ only by case or special characters do not collapse. The bucket uses the same object keys. For example:

```
.cache/
  www.fortunahealth.com/
    home-a1b2c3d4/
    health-plans-5e6f7a8b/
    case-studies_alomere-3f182e7d/
```

Inside a page folder:

- `page.png` — the full screenshot, 1440px wide, up to 16000px tall
- `tiles/tile-N.jpg` — the tiles sent to the model
- `capture.json` — screenshot metadata and the page skeleton used by the freshness check
- `freshness.json` — the last freshness check: when, the result, and per-section similarity
- `analysis.json` — the section split, which model made it, and when
- `sections/section-N.png` — the cropped sections

Inside the site folder:

- `catalog.json` — the catalog of unique sections for the site
- `catalog/<key>.png` — the reference image of each type
- `templates.json` — the last template list from `discover_templates`
- `plan.json` — the approved analysis plan: pages, batches, and progress

## Capture details

- The page is scrolled to the bottom first so lazy-load can run, then captured screen by screen (1440×900) at the real scroll position and stitched. A Chromium full-page screenshot is taken at `scrollY = 0`, so anything animated from scroll position (reveal, scrub) stays hidden on it.
- Animations and transitions are disabled, sticky headers become normal blocks, and menu overlays and cookie banners are hidden.
- Headless Chromium does not play H.264. A `<video>` that has a `poster` is replaced with that poster image so cards do not stay empty.
- Trackers and ad scripts are blocked.
- Capturing one page takes 20–60 seconds.

## Development

```bash
npm run typecheck
npm start   # stdio server; logs go to stderr
```
