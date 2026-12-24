# @bloxwap/agent-cli documentation

Fumadocs + Next.js, statically exported for GitHub Pages. This Bun workspace
mirrors [`bloxwap/chart/apps/docs`](https://github.com/bloxwap/chart/tree/main/apps/docs) conventions and shares the Bloxwap brand
used by the Hyperliquid docs. Docs dependencies stay out of the published CLI.

From the repository root (Node.js 24+ and Bun):

```sh
bun install --frozen-lockfile
bun run docs:dev
bun run docs:build
bun run docs:check
bun run docs:preview
```

Development and preview use port **3903**. The default base path is empty,
so open http://localhost:3903/ for the landing page and http://localhost:3903/docs/
for the documentation. The Pages workflow sets `NEXT_PUBLIC_BASE_PATH=/agent-cli`
for deployment; set it explicitly when building or previewing that path locally.
Set `NEXT_PUBLIC_SITE_URL` for
canonical and social URLs (default `https://bloxwap.github.io`). The static preview
reads the base path from the built artifact and needs no Next.js server.

Edit MDX in `content/docs/` and sidebar order in `meta.json`. `commands.mdx`,
repository `docs/commands.md`, `skill.mdx`, and the plain Markdown `public/SKILL.md`
are generated from the built CLI and packaged SKILL.md. Run
`bun run docs:generate` after CLI changes. Dev/build also synchronize them;
`docs:check` rejects stale generated content, checks sidebar/local MDX links,
verifies HIG provenance, and checks Next.js/TypeScript types.

The canonical skill is https://bloxwap.github.io/agent-cli/SKILL.md
(`http://localhost:3903/SKILL.md` during local development). It preserves the
packaged skill's frontmatter and is linked from the skill guide and `llms.txt`.
The export and browser checks verify that the served file matches the source.

Build output lives in `out/`. The postbuild checker validates local HTML links
and assets, base-path containment, social metadata and 1200×630 PNG cards. Search
uses a static `search.json` index in the browser. `llms.txt`, robots, and sitemap
are generated for the configured deployment URL. The Pages workflow builds and
checks PRs and deploys only main.

The design mirrors Chart's dark surfaces, green accents, typography, navigation and
footer. Shared presentation comes from `@bloxwap/hig` at exact version `0.2.0`,
recorded in [`hig-release.json`](hig-release.json). `@bloxwap/hig/tokens/css` and
`@bloxwap/hig/react/css` supply the `--hig-*` roles and control recipes. Copy
buttons, search states and MDX callouts import HIG `IconButton`, `Alert`,
`EmptyState` and `Callout`, while `components/install-command.tsx` renders
custom package-manager tabs styled with HIG CSS classes/tokens and `CopyButton`.
`app/global.css` maps Fumadocs onto the HIG roles and keeps only site layout; radius,
motion, type, density and font families are read from the `--hig-radius-*`,
`--hig-motion-*`, `--hig-type-*`, `--hig-density-*` and `--hig-font-*` roles. Never
copy HIG CSS, token values, palettes or fonts into this app. `hig-tokens.mjs --check`
(part of `docs:check`) verifies exact registry versions and lockfile tarball integrity,
the installed versions, that every `--hig-*` role `global.css` reads exists in the
installed HIG CSS, and that no token numbers or font bridge come back. CI also runs
HIG's scoped drift check (`hig-drift.json`) and `bun run docs:smoke`, a Playwright pass
over install/copy, keyboard, search, 404, 390 px navigation and touch targets, loaded
Bloxwap faces on HIG controls, and reduced motion against the static export.

Bloxwap Sans and Mono are self-hosted from `@bloxwap/font@0.1.4`; `lib/fonts.ts`
loads the Latin variable WOFF2 faces selectively with `next/font/local` (plus
italic subset in `lib/fonts-italic.ts`) so `--font-bloxwap-sans` and
`--font-bloxwap-mono` sit on `<html>` where `--hig-font-sans`/`--hig-font-mono`
pick them up without bundling unused non-Latin scripts. The social
renderer needs static TTFs, which `@bloxwap/font` does not ship, so it reads the Bold/Black
instances through `@bloxwap/hig/og-fonts/node`.
Brand marks in `public/logos/` are supplied artwork, never typeset replacements.
Every MDX page receives a static social card via `app/og/[...slug]/route.tsx`.

To update HIG, pin `@bloxwap/hig` to the reviewed registry version, refresh
`hig-release.json` with the registry tarball, integrity and token catalog version
(`tokens.version`, currently `0.1.1`), and regenerate `bun.lock`.
`@bloxwap/chart` is the one required peer of `@bloxwap/hig`; `bun.lock` records
it, and this app does not import the chart entry.
Keep the approved Bold/Black face hashes unless a font change is intentional.
Run a clean install, repository checks, and the docs build/check/browser gates.
The pinned drift checker in CI follows the release source commit.

The workspace pins `mdast-util-to-markdown` to Chart's 2.1.2: version 2.2.0
changes attention handlers in a way incompatible with Fumadocs's stringifier
(originally encountered on 16.15.14 and retained on `16.20.6`: bold text recurses
during structured search data generation).
