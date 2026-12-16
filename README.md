<div align="center">
  <img src="assets/preview.png" alt="huey97.github.io — PostgreSQL & DuckDB, in depth" width="880" />

  <h1>huey97.github.io</h1>

  <p><strong>PostgreSQL &amp; DuckDB, in depth.</strong><br/>
  Personal site of Song Hongyu (Huey97) — database engineer.</p>

  <p>
    <a href="https://huey97.github.io"><img alt="Live site" src="https://img.shields.io/badge/live-huey97.github.io-0B76E0?style=flat-square&logo=githubpages&logoColor=white"></a>
    <a href="https://github.com/electric-sql/pglite"><img alt="PGlite" src="https://img.shields.io/badge/PostgreSQL-PGlite-336791?style=flat-square&logo=postgresql&logoColor=white"></a>
    <a href="https://duckdb.org/docs/api/wasm/overview"><img alt="DuckDB-WASM" src="https://img.shields.io/badge/DuckDB-WASM-F0A91C?style=flat-square"></a>
    <img alt="No build step" src="https://img.shields.io/badge/build-none-2EB67D?style=flat-square">
    <a href="https://marketplace.visualstudio.com/items?itemName=spine-local.spine-epub-reader"><img alt="Spine EPUB Reader" src="https://img.shields.io/badge/VS%20Code-Spine%20EPUB%20Reader-E5533D?style=flat-square&logo=visualstudiocode&logoColor=white"></a>
  </p>

  <p>
    <a href="https://huey97.github.io">Live site</a> ·
    <a href="https://huey97.github.io/">SQL playground</a> ·
    <a href="https://huey97.github.io/articles/databricks-lakebase.html">Lakebase article</a> ·
    <a href="https://huey97.github.io/articles/duckdb-postgres-lakehouse.html">DuckDB &amp; lakehouse survey</a> ·
    <a href="https://github.com/Huey97/spine-epub-reader">Spine EPUB Reader</a>
  </p>
</div>

---

A bilingual, Notion-inspired personal site with a **real SQL playground**: PostgreSQL (via PGlite) and DuckDB (via DuckDB-WASM) compiled to WebAssembly, executing SQL entirely in the browser. No backend, no build step — just static files on GitHub Pages.

**中文简介**：一个中英双语的 Notion 风格个人站点，内置真实可执行的 SQL 试验场——PostgreSQL（PGlite）与 DuckDB（DuckDB-WASM）以 WebAssembly 直接在浏览器内运行。无后端、无构建步骤，纯静态部署在 GitHub Pages。

## Highlights

- **Inline SQL playground** — switch between PostgreSQL, DuckDB and SQLite without leaving the page. Edit SQL and press **Run** (or `Ctrl/⌘ + Enter`). PostgreSQL runs on the **simple query protocol**, so multi-statement scripts and DDL work; SELECT results render as tables with right-aligned numerics.
- **Remote data, real queries** — the *Remote CSV* example fetches the Iris dataset from public mirrors and registers it inside DuckDB.
- **Private by default** — queries execute locally inside WebAssembly; your data never leaves the page.
- **Bilingual throughout** — EN / 中文 toggle for every piece of copy, including dynamic playground status text.
- **Light & dark themes** — warm paper light theme and a matching warm-dark theme, persisted in `localStorage`.
- **Real community work** — a merged DuckDB patch and two credited PostgreSQL bug reports, linked to upstream.
- **A writing space** — long-form notes on database architecture: a DuckDB survey and a Databricks Lakebase deep dive.
- **Resilient engine delivery** — engines load from the fastest reachable npm mirror (`npmmirror` / `unpkg` / `jsDelivr`), with vendored copies as an offline fallback.

## The playground

<p align="center"><img src="assets/playground.png" alt="SQL playground running a DuckDB query" width="880" /></p>

| Engine | Runtime | Notes |
| --- | --- | --- |
| PostgreSQL | [PGlite](https://github.com/electric-sql/pglite) 0.6.3 (WASM) | Uses the **simple query protocol** (`db.exec`), so `SELECT`, DDL and multi-statement scripts all work |
| DuckDB | [DuckDB-WASM](https://duckdb.org/docs/api/wasm/overview) 1.32.0 (WASM) | Official EH bundle running in a Web Worker |
| SQLite | [sql.js](https://github.com/sql-js/sql.js) 1.17.0 (WASM) | Full SQLite in the browser; multi-statement scripts and DDL run through `db.exec` |

- Engines load from the fastest reachable npm mirror — `npmmirror` (China), `unpkg`, `jsDelivr` — with the copies under `vendor/` as an offline fallback. sql.js follows the same order and falls back to `vendor/sqljs/`.
- The live editor sits in the hero and initializes when it enters the viewport; **Run**, the engine tabs and the sample chips also trigger initialization on demand.
- Sample queries seed a small `query_log` table; results are capped at 200 rendered rows.
- `Esc` leaves the editor, `Shift+Tab` moves focus out, `Tab` inserts two spaces.

## Writing

**[DuckDB 接入 PostgreSQL 与湖仓的几种方式](https://huey97.github.io/articles/duckdb-postgres-lakehouse.html)** · 2026-12-10 · 中文

A long survey of how DuckDB plugs into PostgreSQL and the lakehouse — pg_duckdb, pg_mooncake, Lakebase/LTAP, open table formats, Catalog, Flink/Spark and Ray — organised around each component's role, background and design trade-offs, with first-party docs, papers and widely-read posts. Includes ADBC, Quack and DuckDB Scales (distributed MPP) notes.

<p align="center"><a href="https://huey97.github.io/articles/databricks-lakebase.html"><img src="assets/article.png" alt="Databricks Lakebase article" width="880"></a></p>

**[Databricks Lakebase：把 PostgreSQL 事务接入湖仓](https://huey97.github.io/articles/databricks-lakebase.html)** · 2026-12-10 · 中文

A focused deep dive on Databricks Lakebase: Neon's storage-compute separation, LTAP's storage-level transcoding, and the read paths — Lakehouse//RT, Synced Tables and CDF — with their visibility, permission and cost trade-offs.

**[查询优化器：经典场景与 TPC-H 性能优化](https://huey97.github.io/articles/query-optimizer-tpch.html)** · 2026-12-16 · 中文

A TPC-H-centred study of query optimizers: join order, subquery decorrelation, aggregate rewrites, partition pruning and data-induced predicates, cardinality estimation, vectorized/compiled execution, adaptive and learned optimization, plus how to reproduce and verify the numbers.

[More writing](https://huey97.github.io/articles/index.html) collects three long reads and 21 standalone notes: 10 query-optimization notes (predicate pushdown, join ordering, decorrelation, semijoin/antijoin, WinMagic, data-induced predicates, cardinality estimation, vectorized/compiled execution, adaptive/learned optimizers, verification) and 11 database/lakehouse notes (pg_duckdb, pg_mooncake, the extension ecosystem, Lakebase, streaming, PostgreSQL releases, Aurora/Neon, architecture trade-offs, Ray and the ADBC/Quack/MPP appendix). Each note has its own page.

## Featured tool — Spine EPUB Reader

<p align="left">
  <a href="https://marketplace.visualstudio.com/items?itemName=spine-local.spine-epub-reader"><img alt="VS Code Marketplace" src="https://img.shields.io/badge/install-VS%20Code%20Marketplace-0B76E0?style=flat-square&logo=visualstudiocode&logoColor=white"></a>
  <a href="https://open-vsx.org/extension/spine-local/spine-epub-reader"><img alt="Open VSX" src="https://img.shields.io/badge/install-Open%20VSX-C34C9A?style=flat-square"></a>
  <a href="https://github.com/Huey97/spine-epub-reader"><img alt="GitHub" src="https://img.shields.io/badge/source-GitHub-191918?style=flat-square&logo=github&logoColor=white"></a>
</p>

**[Spine EPUB Reader](https://github.com/Huey97/spine-epub-reader)** keeps technical EPUBs right beside your code in VS Code: smooth scrolling, whole-book search, footnote previews, bookmarks, and a reading position that survives restarts. A daily driver, built and maintained by me.

## Community contributions

| Project | Contribution | Status | Links |
| --- | --- | --- | --- |
| DuckDB | *Handle exceptions thrown while recovering from a failed commit* — pre-pins undo blocks so noexcept commit/WAL/cleanup paths cannot die on OOM (`+163/−9`) | **Merged** · Jun 2026 | [PR #23298](https://github.com/duckdb/duckdb/pull/23298) · [merge commit](https://github.com/duckdb/duckdb/commit/7ada856c4f5fcbedef0580dbc2bdc7027f6b053e) |
| PostgreSQL | Bug #18574 — stale plancache entry in `make_callstmt_target()` | **Credited** · Aug 2024 | [commit 8d148bb](https://github.com/postgres/postgres/commit/8d148bb8b8529ed8edeee4332e8eb41bac0fc193) · [thread](https://postgr.es/m/18574-2ce7ba3249221389@postgresql.org) |
| PostgreSQL | Bug #17909 — crashes with `CREATE SCHEMA AUTHORIZATION` and schema elements | **Credited** · Apr 2023 | [commit 4dadd66](https://github.com/postgres/postgres/commit/4dadd660f0719206ce3914d4ad9b6aad69d6db6e) · [thread](https://postgr.es/m/17909-f65c12dfc5f0451d@postgresql.org) |

## Stack

HTML · CSS (custom properties, no framework) · vanilla JavaScript (ES2022) · PGlite · DuckDB-WASM · Inter & IBM Plex Mono · GitHub Pages

## Project structure

```text
.
├── index.html              # Homepage, bilingual via data-lang spans
├── articles/
│   ├── index.html                       # Writing index (long reads + standalone notes)
│   ├── notes/                           # One page per topic note
│   ├── duckdb-postgres-lakehouse.html   # Survey article shell
│   ├── duckdb-postgres-lakehouse.md     # Survey source (role / background / trade-offs + references)
│   ├── databricks-lakebase.html         # Lakebase deep-dive shell
│   └── databricks-lakebase.md           # Lakebase deep-dive source
├── css/style.css           # Design tokens, layout, light/dark themes
├── css/article.css         # Long-form reading layout
├── js/main.js              # Theme & language toggles, nav, scroll reveal
├── js/playground.js        # SQL engines, samples, result rendering
├── js/article.js           # Markdown rendering, TOC, progress, toggles
├── vendor/
│   ├── pglite/             # PGlite 0.6.3 + pglite.wasm / pglite.data (Apache-2.0)
│   ├── duckdb/             # DuckDB-WASM 1.32.0 ESM bundle, EH wasm & worker (MIT)
│   ├── sqljs/              # sql.js 1.17.0 sql-wasm.js / .wasm (MIT)
│   └── marked/             # Marked 18.4.1 UMD build (MIT)
├── assets/                 # README screenshots
└── favicon.svg
```

## Local development

Any static server works — no install, no build:

```bash
python3 -m http.server 8017
# → http://localhost:8017
```

MIME types for `.wasm` / `.mjs` must be served correctly; GitHub Pages and Python 3.11+ handle this out of the box.

## Deployment

The site deploys itself: push to `main` and GitHub Pages publishes at **https://huey97.github.io**. Pages source is the repository root of `main` (Settings → Pages → Deploy from a branch).

## Engine delivery

Large WASM files (DuckDB is ~33 MB) are not reliable to serve from GitHub Pages, which throttles big downloads. The playground therefore uses a **multi-mirror strategy**, and keeps the full engine copies in the repo as a last-resort fallback:

- PostgreSQL — PGlite module from `npmmirror` (China) or `unpkg`, pinned to 0.6.3; its `.wasm` / `.data` assets resolve relative to the winning CDN.
- DuckDB — module from `esm.sh` or `jsDelivr +esm`; worker and `.wasm` fetched in a staggered race across `jsDelivr` / `unpkg`, then instantiated from Blob URLs. This also avoids cross-origin worker restrictions.
- SQLite — sql.js script and `.wasm` load from `npmmirror`, `unpkg` or `jsDelivr`, with `vendor/sqljs/` as the final fallback.
- Offline fallback — `vendor/pglite/` (0.6.3, Apache-2.0), `vendor/duckdb/` (1.32.0, MIT) and `vendor/sqljs/` (1.17.0, MIT) are used only if every CDN attempt fails.
- To upgrade, update the pinned versions in `js/playground.js` and re-copy the vendored files if you want the fallback in sync.
- The *Remote CSV* sample needs network access to at least one of the configured CSV mirrors; everything else runs fully offline once the engine assets are cached.

## Credits

PGlite © [Electric SQL](https://github.com/electric-sql/pglite) (Apache-2.0) · DuckDB-WASM © [DuckDB Foundation](https://github.com/duckdb/duckdb-wasm) (MIT) · sql.js © [sql-js](https://github.com/sql-js/sql.js) (MIT) · [Apache Arrow](https://arrow.apache.org/) · [Marked](https://marked.js.org/) (MIT) · Typefaces: [Inter](https://rsms.me/inter/) and [IBM Plex Mono](https://www.ibm.com/plex/).

Site content and design © 2026 Song Hongyu. Code may be reused with attribution.
