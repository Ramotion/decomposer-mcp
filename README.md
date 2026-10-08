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

1. **Templates.** The model calls `discover_templates` and shows the list: URL shape, page count, and an example. `/work/firefox` and `/work/turo` are one template, `/work/:slug`. Top-level paths stay separate: `/about` and `/contact` remain different. Pagination (`/blog/page/2`) and a locale prefix, when several languages are present, stay inside the same template.
2. **Choice.** The model asks whether to analyse one page of every template or only the URL that was sent. Capture starts after the answer.
3. **Pages.** For the chosen URLs the model calls `capture_page` and `save_sections`. For each section it writes `layout`: markup only, with no copy and no description of what the pictures show.
4. **Catalog.** When several pages have been analysed, the model calls `build_catalog` itself. The server returns the next batch of sections not yet in the catalog (up to 20, with thumbnails) and the known types with reference images. The model groups sections by markup and stores the result with `save_catalog`, then repeats until no sections are left ungrouped.
5. **Result.** `get_catalog` returns the unique section types: name, layout, variants, how many times each type occurs, and on which pages.

Grouping rule: one type is something that can be built as one component with parameters. Different text, photos, colors, a mirrored arrangement, a different card count, a dark or light theme, or an optional button are variants of one type. A different structure (a different grid, a different set of elements, a carousel where there was a static grid) is a different type. The site header and the site footer are one type each.

The catalog grows: after a new page is analysed, `build_catalog` shows only that page’s sections. If a page is analysed again (`force=true` and a new `save_sections`), its old occurrences drop out of the catalog and the new sections go back into the queue.

## Tools

| Tool | What it does |
| --- | --- |
| `capture_page(url, force?)` | On a cache hit, returns the saved sections. Otherwise returns a screenshot in tiles of about 1000px (up to 12 tiles) plus instructions for the model. `force=true` captures again. |
| `save_sections(url, sections[], model?)` | Stores the model’s split: `caption`, `topPercent`, `bottomPercent`, `summary`, `layout`. Crops one image per section from the full screenshot and assigns stable ids. |
| `get_analysis(url)` | Returns the stored split. |
| `get_section_image(url, index)` | Returns the image of one section. |
| `list_analyses()` | Lists pages in the cache. |
| `discover_pages(url)` | Finds site pages from the sitemap and homepage links. |
| `discover_templates(url)` | Groups pages into templates by URL shape, without screenshots. Call this first for a whole site. |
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
- `capture.json` — screenshot metadata
- `analysis.json` — the section split, which model made it, and when
- `sections/section-N.png` — the cropped sections

Inside the site folder:

- `catalog.json` — the catalog of unique sections for the site
- `catalog/<key>.png` — the reference image of each type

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
