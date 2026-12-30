# Cardano MCP — Project Brain

> Read this fully before touching any file.
> This is the single source of truth for architecture, decisions, and current state.

---

## What we have built

This project has four parts:

### 1. MCP Server (`src/`)
A production-grade Model Context Protocol server that gives AI agents deep, idiomatic access to the Cardano blockchain — UTxOs, native assets, smart contracts, indexers, and on-chain governance. Developers using Claude can build full Cardano dApps without leaving their AI coding session.

### 2. Documentation site (`docs-site/`)
A Nextra v3 static docs site deployed at `cardano-mcp.dev`. Fully built, mobile-optimised, dark-only theme. Covers installation, configuration, all 6 modules, and Cardano concepts. **Note:** its tool count (`docs-site/data/tools.generated.json`) currently lags the server — see the tool count note under Completion status.

### 3. Claude Code plugins (`plugins/`)
A small marketplace of four focused Claude Code plugins built on the MCP server (registered via root `.claude-plugin/marketplace.json`), following a "verification over trust" pattern — see each plugin's own README for details:

| Plugin | Purpose |
|--------|---------|
| `plugins/cardano-verify` | Compile-checks Aiken code against the real `aiken` compiler before presenting it as correct; confirms network + amount before `submit_transaction` runs |
| `plugins/cardano-concepts` | Grounds eUTxO/governance answers in `src/resources/*.md` instead of general model knowledge |
| `plugins/cardano-status-codes` | Diagnoses tool errors against a catalog of what Blockfrost/Koios/Maestro/Kupo/ledger failures actually mean |
| `plugins/cardano-tooling` | Checks local Kupo/Yaci Store sidecars are reachable before calling the indexer module's tools |

### 4. Demo app (`demo-app/`)
A Vite + React browser client with its own Express bridge server
(`demo-app/server.ts`) that wraps the same Blockfrost/Koios calls the MCP
server makes and exposes them as plain HTTP endpoints — for exercising
Cardano queries from a browser UI without going through MCP. It does not
call the MCP server directly; it's a parallel, standalone implementation
for demo purposes.

---

## Completion status

### MCP Server — COMPLETE

| Module | File | Tools | Status |
|--------|------|-------|--------|
| query | `src/modules/query/index.ts` | 6 | ✅ Complete |
| tokens | `src/modules/tokens/index.ts` | 4 | ✅ Complete |
| txbuilder | `src/modules/txbuilder/index.ts` | 5 | ✅ Complete |
| contracts | `src/modules/contracts/index.ts` | 7 | ✅ Complete |
| indexer | `src/modules/indexer/index.ts` | 4 | ✅ Complete |
| governance | `src/modules/governance/index.ts` | 13 | ✅ Complete |
| Entry point | `src/index.ts` | — | ✅ All modules registered |
| Config | `src/config.ts` | — | ✅ Network-aware, env-driven |
| Koios client | `src/lib/koios.ts` | — | ✅ Retry + rate limiting |
| Blockfrost client | `src/lib/blockfrost.ts` | — | ✅ Project-ID injection |
| Maestro client | `src/lib/maestro.ts` | — | ✅ |
| Kupo client | `src/lib/kupo.ts` | — | ✅ |
| CBOR codec | `src/lib/cbor.ts` | — | ✅ CSL-based encode/decode |
| Shared types | `src/types/cardano.ts` | — | ✅ |

**Total: 39 tools across 6 modules** (verified by counting `server.tool(`
registrations in each `src/modules/*/index.ts`, 2026-09-21 — this repo has
undercounted governance's tools as 12 rather than 13 in the past; the docs
site's generated tool list (`docs-site/data/tools.generated.json`) was not
regenerated as part of this count fix and may still lag until
`yarn gen:tools` is next run there).

### Docs Site — COMPLETE

| Area | Status |
|------|--------|
| Nextra v3 + Next.js 14.2 setup | ✅ |
| Dark-only theme, oklch color tokens | ✅ |
| Geist Sans + Geist Mono via `next/font/local` | ✅ |
| Hero, ModuleGrid, ToolExplorer, CommandPalette (⌘K) | ✅ |
| Callout, KV, EnvTable, Placeholder, ChainPill components | ✅ |
| All 14 top-level MDX pages | ✅ |
| 6 module pages + 38 auto-generated tool pages | ✅ |
| `scripts/gen-tool-docs.ts` — MDX generator | ✅ |
| `scripts/gen-brand-assets.ts` — raster asset generator | ✅ |
| Mobile responsive (375px → desktop) | ✅ |
| Static export (`next build` → `out/`) | ✅ verified |

### Brand System — COMPLETE (C6 mark, locked palette)

The brand uses the **C6 locked mark**: a filled root dot fanning into three hollow leaf nodes via animated flow paths. Mono-accent palette: `#3aa6e8` (blue) only — mint and violet dropped.

| Asset | File | Purpose |
|-------|------|---------|
| Animated mark | `public/brand/mark.svg` | Nav logo, README, live surfaces |
| Static mark | `public/brand/mark-static.svg` | Fallback (print, no-JS) |
| Hex-fallback mark | `public/brand/mark-static-hex.svg` | Source for rasterizer (sharp) |
| Mono mark | `public/brand/mark-mono.svg` | `currentColor` for inline SVG theming |
| Solid tile | `public/brand/mark-solid.svg` | Favicon rounded-square tile |
| Favicon | `public/favicon.svg` | Browser tab (32×32) |
| Wordmark | `public/brand/wordmark.svg` | Text-only `cardano/mcp` |
| Horizontal lockup | `public/brand/lockup-horizontal.svg` | README header |
| Stacked lockup | `public/brand/lockup-stacked.svg` | Square contexts |
| OG card (SVG) | `public/brand/og-1200x630.svg` | Source for OG raster |
| README banner | `public/brand/readme-banner.svg` | 1280×320 banner |
| Raster icons | `public/icon-{16,32,48,180,192,512}.png` | Generated by brand script |
| OG raster | `public/og-card.png` | Generated by brand script |

**Brand rules:**
1. Use `mark.svg` (animated) everywhere except favicons ≤32px, print, OG raster — those use `mark-static-hex.svg`
2. Wordmark is always `cardano/mcp` with the slash in `#3aa6e8`. Never `cardano-mcp`, `Cardano MCP`, or all-caps
3. One accent: `#3aa6e8` / `oklch(0.78 0.16 230)`. Mint and violet are dropped from the locked palette
4. Animation always runs root → leaves. Never reverse

---

## Tech stack

### MCP Server
| Layer | Choice |
|-------|--------|
| Language | TypeScript strict |
| MCP SDK | `@modelcontextprotocol/sdk` |
| Schema validation | `zod` |
| Primary API | Koios (`api.koios.rest/api/v1`) |
| Secondary API | Blockfrost |
| UTxO queries | Maestro |
| Event watching | Kupo (local sidecar) |
| Tx building | Mesh SDK (`@meshsdk/core`) |
| CBOR codec | `@emurgo/cardano-serialization-lib-nodejs` |
| Runtime | Node.js 20+ |
| Package manager | yarn (despite CLAUDE.md saying pnpm — user prefers yarn) |
| Testing | vitest |

### Docs Site
| Layer | Choice |
|-------|--------|
| Framework | Next.js 14.2.29 |
| Docs theme | Nextra 3.3.1 + nextra-theme-docs |
| Font loading | `next/font/local` → `geist` npm package |
| Styling | CSS custom properties (oklch), no Tailwind |
| Color system | oklch tokens in `styles/tokens.css` |
| Output | `next build` → static export in `out/` |
| Icon rasterization | `sharp` |

---

## Project structure

```
cardano-mcp/
├── CLAUDE.md                        ← YOU ARE HERE
├── README.md                        ← lockup-horizontal.svg header + badges
├── .gitignore
├── package.json                     ← yarn workspaces root
├── tsconfig.json
├── .env.example
├── src/
│   ├── index.ts                     ← MCP entry, registers all 6 modules, prints boot banner
│   ├── config.ts                    ← env vars, network URLs, lovelaceToAda helper
│   ├── lib/
│   │   ├── koios.ts                 ← Koios client, retry + exponential backoff, paging
│   │   ├── koios-governance.ts      ← Koios governance row types, mapped to our names
│   │   ├── blockfrost.ts            ← Blockfrost client + blockfrostPost helper
│   │   ├── maestro.ts               ← Maestro client
│   │   ├── kupo.ts                  ← Kupo client
│   │   └── cbor.ts                  ← PlutusData encode/decode via CSL
│   ├── modules/
│   │   ├── query/index.ts           ← 6 tools: UTxOs, tx, asset, block, history, network
│   │   ├── tokens/index.ts          ← 4 tools: NFT metadata, wallet assets, mint, policy
│   │   ├── txbuilder/index.ts       ← 5 tools: protocol params, minADA, payment, script, submit
│   │   ├── contracts/index.ts       ← 7 tools: eUTxO explainer, Aiken docs/validate/scaffold, script info, CBOR decode/encode
│   │   ├── indexer/index.ts         ← 4 tools: watch address, query matches, health, Yaci passthrough
│   │   └── governance/index.ts      ← 12 tools: proposals, DReps, committee, treasury, votes
│   ├── resources/
│   │   ├── eutxo-context.md
│   │   ├── governance-context.md
│   │   └── aiken-stdlib.md
│   └── types/cardano.ts
├── tests/
│   ├── query.test.ts
│   ├── governance.test.ts
│   └── fixtures/
└── docs-site/
    ├── .gitignore                   ← ignores out/, .next/, generated pages/tools/*/, raster PNGs
    ├── next.config.mjs
    ├── theme.config.tsx             ← Nextra config: animated mark logo, dark-forced, banner
    ├── package.json
    ├── components/
    │   ├── Hero.tsx                 ← Landing hero with stats grid + arch diagram
    │   ├── ModuleGrid.tsx           ← 6 module cards
    │   ├── ToolExplorer.tsx         ← Searchable/filterable tool table
    │   ├── CommandPalette.tsx       ← ⌘K palette with 15 navigation items
    │   ├── Callout.tsx              ← info/warn/ok/danger callout blocks
    │   ├── ChainPill.tsx            ← "mainnet · live" animated dot pill
    │   ├── EnvTable.tsx             ← Env var reference table (scrollable on mobile)
    │   ├── KV.tsx                   ← Key/value display component
    │   └── Placeholder.tsx          ← Coming-soon placeholder for unwritten pages
    ├── data/
    │   └── tools.generated.json     ← 38 tool entries: name, module, description, upstream[]
    ├── lib/
    │   └── fonts.ts                 ← Geist Sans + Geist Mono via next/font/local
    ├── pages/
    │   ├── _app.tsx
    │   ├── _document.tsx            ← favicon links, OG meta, theme-color
    │   ├── _meta.ts                 ← Nextra sidebar structure (NOT _meta.json)
    │   ├── index.mdx                ← Homepage (Hero + ModuleGrid)
    │   ├── install.mdx
    │   ├── configure.mdx
    │   ├── claude-desktop.mdx
    │   ├── claude-code.mdx
    │   ├── first-queries.mdx
    │   ├── concepts.mdx
    │   ├── modules/                 ← 6 module overview pages
    │   ├── tools/                   ← index.mdx (ToolExplorer) + 38 auto-generated tool pages
    │   ├── reference.mdx
    │   ├── recipes.mdx
    │   └── changelog.mdx
    ├── public/
    │   ├── favicon.svg              ← 32×32 rounded-square with C6 mark
    │   ├── icon-{16,32,48,180,192,512}.png  ← Generated by gen-brand-assets.ts
    │   ├── og-card.png              ← 1200×630 OG image, generated
    │   └── brand/                   ← All brand SVGs (see Brand System table above)
    ├── scripts/
    │   ├── gen-tool-docs.ts         ← Reads tools.generated.json, outputs MDX + _meta.ts per module
    │   └── gen-brand-assets.ts      ← Rasterizes mark-static-hex.svg → icon PNGs + og-card.png
    └── styles/
        ├── tokens.css               ← CSS custom properties (colors, radii, shadows, fonts)
        └── globals.css              ← All component styles + Nextra overrides + mobile breakpoints
```

---

## Critical Cardano concepts

### eUTxO model
- No account balances — only UTxOs (txHash + outputIndex + address + value + optional datum)
- Smart contracts are VALIDATORS: they approve or deny spending, not run arbitrary code
- Datums carry state attached to UTxOs, not to a contract address
- Always fetch UTxOs; sum of UTxO lovelace IS the balance

### Encoding
- `1 ADA = 1,000,000 lovelace` — always work in lovelace internally, use `lovelaceToAda()` for display
- Assets: `policyId.hexAssetName` (e.g. `abc123.4d79546f6b656e`)
- Addresses: bech32 `addr1...` mainnet, `addr_test1...` testnet
- Datums: raw CBOR hex — decode with `decode_cbor_datum` tool
- All API amounts are STRINGS to avoid BigInt overflow

### CIP-1694 Governance
- 3 voting bodies: DReps, SPOs, Constitutional Committee
- 7 action types: MotionOfNoConfidence, UpdateCommittee, UpdateConstitution, HardForkInitiation, ParameterChange, TreasuryWithdrawal, InfoAction
- Live on mainnet since Plomin Hard Fork (Jan 2025)

---

## API patterns

```typescript
// Koios — POST with body (most endpoints), omit body for GET
const blocks = await koios<BlockInfo[]>("/block_info", { _block_hashes: [hash] });
const totals = await koios<Totals[]>("/totals?order=epoch_no.desc&limit=1");

// Every page of a list that can exceed 1000 rows (Koios truncates silently)
const dreps = await koiosAll<KoiosDRepListItem>("/drep_list?order=drep_id.asc");

// Blockfrost — always GET unless using blockfrostPost
const params = await blockfrost<ProtocolParams>("/epochs/latest/parameters");

// Tool return format — always structured JSON
return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };

// Error return
return { content: [{ type: "text" as const, text: `Error: ${msg}` }], isError: true };
```

---

## Environment variables

```bash
CARDANO_NETWORK=mainnet          # mainnet | preprod | preview
BLOCKFROST_PROJECT_ID=mainnetXXX # required for most tools
KOIOS_URL=https://api.koios.rest/api/v1  # optional override
MAESTRO_API_KEY=your_key         # optional, faster UTxO queries
KUPO_URL=http://localhost:1442   # optional, indexer tools
YACI_STORE_URL=http://localhost:8080     # optional, custom indexer
```

---

## Commands

### MCP Server
```bash
yarn build          # tsc → dist/
yarn dev            # watch mode
yarn test           # vitest
yarn typecheck      # tsc --noEmit
yarn lint           # eslint src/
```

### Docs Site (run from docs-site/)
```bash
yarn dev            # Next.js dev server
yarn build          # gen-tool-docs + gen-brand-assets + next build → out/
yarn gen:tools      # regenerate MDX tool pages from tools.generated.json
yarn gen:brand      # regenerate raster brand assets (icon-*.png, og-card.png)
yarn typecheck      # tsc --noEmit
```

---

## Code style

- TypeScript strict — no `any` except unavoidable API responses
- Zod schemas on all tool inputs with `.describe()` on every field
- Named exports only — no default exports
- No comments unless the WHY is non-obvious (hidden constraint, workaround, invariant)
- No what-comments — well-named identifiers are the documentation
- `lovelaceToAda()` for display — never inline division

---

## Key decisions made

- **yarn over pnpm** — user preference (despite original CLAUDE.md specifying pnpm)
- **`next/font/local`** — Geist not available on Google Fonts in Next.js 14.2; load from `geist` npm package
- **`_meta.ts` not `_meta.json`** — Nextra v3 breaking change; must be TypeScript with `export default`
- **Nextra config properties** — use `content` not `text` for `editLink`, `footer`, `banner`
- **`!important` on button colors** — Nextra's `.nextra-content a { color: var(--accent) }` overrides button text; suppressed with `!important` on `.btn-primary` and `.btn-ghost`
- **Animated SVG as `<img>`** — CSS from globals.css cannot reach inside `<img>` tags; `mark.svg` carries its own `<style>` block with `@keyframes cm-flow`
- **`currentColor` broken in `<img>`** — all brand SVGs loaded as `<img>` use explicit hex colors (`#3aa6e8`, `#e2eaf4`); `mark-mono.svg` (inline use only) is the exception
