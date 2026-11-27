# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/), and versions follow [Semantic Versioning](https://semver.org/).

## [3.0.0] - 2026-11-27

First public release.

### Added

- Page decomposition: full-page Playwright capture, tiles for the chat model, section crops (`capture_page`, `save_sections`, `get_analysis`, `get_section_image`, `list_analyses`).
- Site catalog of unique section types with variants and occurrences (`build_catalog`, `save_catalog`, `get_catalog`).
- Site plans for large sites: URL templates, scale and token estimates, batches and checkpoints (`discover_pages`, `discover_templates`, `start_site_plan`, `continue_plan`, `stop_plan`, `get_site_plan`).
- Freshness check of cached analyses older than `SECTION_STALE_DAYS` against the live page.
- Storage choice through `.env`: a local folder or any S3-compatible bucket (AWS S3, DigitalOcean Spaces, Cloudflare R2, MinIO, Backblaze B2, others). When it is not set, the chat asks the user on first use (`set_storage`, `get_storage`).
- One-time recommendation of chat models per session (`SECTION_RECOMMENDED_MODELS`).
- `.env.example` with every setting, and a README for reuse and customization.

### Changed

- Settings are read from `.env` in the project root; the `env` block of the MCP client config overrides it.
- S3 storage requires an explicit endpoint, region, bucket and keys; there are no built-in defaults.

### Removed

- The `DO_STORAGE_KEY` and `DO_STORAGE_SECRET` variables. Use `SECTION_S3_ACCESS_KEY` and `SECTION_S3_SECRET_KEY`.
