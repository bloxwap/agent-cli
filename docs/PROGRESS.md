# Implementation progress

## Repository health sweep — 2026-12-25

- Inlined shipped legacy fallbacks (`audit`, `idempotency`, `lock`, `risk`) and removed dead code (including unused helpers, obsolete Prettier config, unused `Deposit.baseline`, and orphaned `.github/scripts/linux-run.sh`).
- Reduced package/install footprint: replaced runtime `viem`, `ws`, and `@scure/bip39` dependencies with minimal local EIP-712/secp256k1, native `WebSocket`, and verified canonical BIP-39 English wordlist; excluded embedded `SKILL.md` from the npm ESM build while keeping `--define __AGENT_CLI_EMBED_SKILL__=true` for standalone compiled binaries; restored native `WebSocket` interception in the E2E preload hook.
- Hardened parsers, EIP-712/signing policies (`EIP712Domain` override protection), journals (trailing blank line safety), paper/runner/CLI edge cases via fuzzing and deterministic regression tests.
- Eliminated flaky tests (clock/timer races, tight IPC/polling timeouts, temp-dir & server cleanup leaks, Playwright search/preview races).
- Optimized CI workflows (parallelized checks, native `ubuntu-24.04` Linux smokes, pre-build docs staleness verification, `docs/commands.md` path filters, non-sparse self-hosted checkout, `persist-credentials: false` in `version.yml`) and synchronized CLI schemas and docs.

## Glass social previews — 2026-12-16

| Issue | State | Notes |
| --- | --- | --- |
| Documentation share cards | done | The static site now renders 15 Glass cards with page-specific titles, categories and descriptions. |

The CLI build, lint, typecheck and 517 tests passed. The documentation export verified all 15 cards under `/agent-cli`. The follow-up patched the build dependencies and scoped coarse-pointer sizing to the docs controls. The dependency audit, pinned HIG drift check and browser smoke tests passed, including the 48 px copy-button targets.

## Minimal hosted npm publishing — 2026-11-17

| Issue | State | Notes |
| --- | --- | --- |
| #41 follow-up | done | The hosted publish job now only checks out the manifest/publication helpers, sets up Node/npm, downloads the tested npm artifact and publishes with provenance. Ancestry validation runs on the self-hosted build runner; checksums, registry integrity, public npm/Bun smoke tests and GitHub release creation run in a dependent self-hosted job. Publish retains safe identical-artifact retries and the existing token fallback; only the final release job has contents write permission. |

Validation: actionlint, build, lint, typecheck and all 386 tests pass. An offline
smoke with mocked npm verified that the sparse checkout's three files suffice to
invoke publication with provenance. No package was published or workflow dispatched.

| Issue | State | Notes |
| --- | --- | --- |
| #1 | done | Strict TypeScript ESM scaffold, bundled CLI, Vitest smoke test and CI checks. |

| #2 | done | ADR selects private newline-framed JSON-RPC socket; defines methods and Windows strategy. |
| #3 | done | Stable error catalog, serialization, exit codes and append-only guard. |
| #4 | done | Validated JSON/flags/stdin router, JSON schemas, envelopes and exit codes. |
| #5 | done | Versioned validated config, atomic private writes, migration, commands and env overrides. |
| #6 | done | JSON logging, recursive redaction, correlation IDs and size/day rotation. |
| #7 | done | Requested SDK adapter, lazy WS factory, cached metadata, decimal rounding and remote signer abstraction. SDK requires Node 22.12+; final verification uses supported Node 22 and Bun. Shared metadata cache is exposed via market discovery. |
| #8 | done | Service error adapters, redacted upstream detail, fixture-driven classification and retry defaults. |
| #9 | done | Per-signer persisted monotonic nonces guarded by exclusive locks; stale locks fail closed. (The unused standalone `src/core/retry.ts` helper was later removed in the dead-code sweep.) |
| #10 | done | Superseded: the managed Privy signer was removed. Agents are bring-your-own EOA keys read through `eoaKeyRef` env/file references (`src/wallet/eoa.ts`, `src/wallet/secret.ts`); the signer exposes only guarded Agent typed-data signing. |
| #11 | done | Closed as superseded: no Privy wallet or remote policy exists any more. The trade-only boundary is the local Agent-envelope check on every signature, the dispatch allowlist (withdraw/transfer/approval rejected with `POLICY_REJECTED`, tested) and Hyperliquid agent permissions. `policies/agent-trade-only.json`, `policyId`/`policyVersion` and `status.policy` were removed; configs written for Privy still load and can `rotate --eoa-key-ref` or `revoke`. |
| #12 | done | Idempotent agent onboarding, persisted external master EIP-712 approvals/deeplink, expiry bound, agent/builder verification and master-key rejection. |
| #13 | done | Default Bloxwap builder address with f=0 (no added fee); optional non-zero config/env overrides retain init approval and approved-maximum checks. Default BLOXWAP referral is applied after agent approval when no referral exists; existing referrals are preserved. Fund/order address/rate reporting remains. |
| #14 | done | Typed validated Relay quote/status adapter, perps USDC destination, multiple origin routes and fee parsing; mocked fixtures. |
| #15 | done | Exact bigint decimal parse/format and loss-detecting 6↔8 conversions with property-style round trips. |
| #16 | done | Terminal QR on stderr and JSON field, optional PNG/SVG, no-qr support and snapshot. |
| #17 | done | Funding command returns address/fees/minimum/expiry/8-decimal received amount, persists deposits and reuses valid quotes. |
| #18 | done | Resumable ordered master-signature steps, trusted Relay submission endpoints and funding flow docs. |
| #19 | done | Persisted terminal deposit lifecycle, Relay + exact balance settlement, retryable trading gate and runner emission hook. |
| #20 | done | Account read commands, numeric strings, deposits/approval/policy/expiry status; runner preference wired in #27. |
| #21 | done | Exact decimal risk evaluation covers markets, size/notional/position/leverage/loss/open-order limits; trade hooks and audit wired in #22/#35. |
| #22 | done | Limit Gtc/Ioc/Alo, slippage IOC market, TP/SL, rounding, cloid, risk/deposit/expiry gates, builder and agent signing; runner routing in #27. |
| #23 | done | Batch cancellation by oid/cloid, coin or account; unknown order normalization and mocked tests. |
| #24 | done | Single/batch modification by oid/cloid with rounding and pre-signing risk checks. |
| #25 | done | Cross/isolated leverage updates enforce market and configured ceilings with mocked tests. |
| #26 | done | Private exclusive PID lock, managed signer session, foreground/detach, idempotency and graceful shutdown; persistent stores survive restart. Dead PID recovery and explicit readiness; stale startup locks fail closed. |
| #27 | done | Bounded newline JSON-RPC socket with private mode, method aliases, serialized trading, normalized errors and configurable direct fallback. |
| #28 | done | SDK reconnect/resubscribe + heartbeat transport, user/market subscriptions, info gap-fill and persisted tid dedupe; simulated drop tests. |
| #29 | done | Typed persisted monotonic event journal, replay/filter/follow stream, subscription/deposit emission and shutdown flush. |
| #30 | done | JSON-line log replay/follow across rotated files, minimum-level/time/request filtering and redaction. |
| #31 | done | Runner heartbeat/state events, PID/uptime/WS/signing health and stale detection; background deposit polling. |
| #32 | done | Persisted once-per-expiry threshold warnings in runner events and nonretryable expiry trading block; mocked clock tests. |
| #33 | done | Persisted two-approval rotation, verified new agent before serialized runner hot-swap, old revocation only after handoff; rotation audit hook in #35. |
| #34 | done | Optional cancel-all, resumable master revocation payload, immediate local blocking and config/session clearing after exchange submission. |
| #35 | done | Cross-process locked fsynced hash-chain audit, intent/decision/signature digest/response/fill linkage, rotation/revoke records and filters; tamper/redaction tests. |
| #36 | done | Pre-schema recursive CLI/RPC secret detector, BIP39-like seed rejection, private authorization refs and env/log/error scrubbing; threat model docs. |
| #37 | done | Skill content, packaged/embedded installation, schema-validated examples and public /SKILL.md hosting are complete. Frontmatter, gotchas, error handling, discovery links and source parity are verified. The unverified live coding-agent testnet criterion is explicitly transferred to #39. |
| #38 | done | Install/testnet README, custody architecture, schema-generated command reference and static docs site with gated Pages workflow. |
| #39 | partial | Fifteen-stage testnet harness supports external wallet signing and a separate CI-only disposable master key; the harness supplies two disposable EOA agent keys per run by env reference (no Privy app or secrets), so the only stored secret is `AGENT_CLI_TEST_MASTER_KEY`. Exact price reconciliation, correlated WebSocket/follow/replay events, post-rotation trading, audit verification, partial-rotation cleanup and zero orders/agents/positions checks. Hyperliquid order placement/modify/cancel are explicitly mocked and blocked from the exchange; approvals and account reads stay live. Schema 3 reports and CI summaries require evidence; fixed the init stage name mismatch between the driver and report verifier that would have rejected every passing report. Live nightly evidence and the independent coding-agent skill session still require the funded dedicated QA wallet. |
| #40 | done | Published: `npm i -g @bloxwap/agent-cli` and `bunx @bloxwap/agent-cli` verified against the public registry (0.4.1), no install lifecycle scripts, and the Install smoke workflow passes on macOS/Linux. |
| #41 | done | Tag push publishes automatically (Release run for `v0.4.1`), npm serves SLSA provenance attestations for the package, and the GitHub release carries generated notes, four native binaries, the tarball, `SHA256SUMS`, `SKILL.md`, `CHANGELOG.md` and `LICENSE`. Organization policy still blocks automatic version PRs, so the version workflow uploads a reviewable patch. |
| #42 | done | Final packaged flow audited and corrected (network/config isolation, exact loss/exposure/receipt checks, trigger preservation, readiness and stream errors). Skill shipped/embedded in npm and compiled CLI; Claude/Codex installation with CODEX_HOME, version synchronization, idempotency and overwrite protection. |
| #49 | done | Docs token guard checks declarations anywhere on a line; regression coverage includes formatted and minified radius, motion, density and type copies. The issue's same-line mutation makes docs:check fail. |
| #61 | done | Paper trading mode: global `--paper`, `config set mode paper` (live return needs `--yes`) and `run --paper` simulate orders against real mainnet Hyperliquid public data (info + WS l2Book/trades/bbo, meta, funding) with no signing, agent key, approval or deposit. Deterministic simulator walks the live book for market/IOC, rests limits until trade-through, supports reduce-only and TP/SL, charges HL taker/maker + optional builder fees (zero by default), accrues funding and approximates cross/isolated margin and liquidation. Restartable state under `~/.bloxwap/paper/` with locked persistence, separate runner pid/socket/logs/audit/events; `paper reset` and `paper summary`. Every envelope and event labels `mode`/`paper`; live and paper state never mix. Fixture-book simulator, store, exchange, engine, mode and dispatch tests; env-gated mainnet smoke test. Skill, READMEs, docs pages and command reference updated. |

Original implementation verification: supported Node 22, strict build/lint/typecheck and isolated offline tests. This did not establish live Privy/testnet or registry acceptance. Bloxwap builder defaults to f=0, with optional non-zero config/env overrides and a default BLOXWAP referral.

## Workspace and Fumadocs migration

- Workspace migration: done — CLI sources, tests, skill, policies and release tooling live in `packages/agent-cli`; root scripts delegate, publish targets the CLI workspace.
- Fumadocs site: done — Chart conventions, HIG assets, local fonts, static search/social cards, MDX operating guides, generated schemas/skill, and main-only Pages deployment.
- Local docs URLs: done — development defaults to `http://localhost:3903/` with documentation under `/docs/`; the Pages workflow explicitly retains `/agent-cli` as its deployment base path.
- Landing workflow panel: done — shared code-window toolbar and copy control, highlighted shell commands, muted comments, and HIG-backed blue syntax colors.
- Verification: Node 24; clean `npm ci`; root build/lint/typecheck/tests (71 tests), docs build/check, export link/social checks, static preview 200/404 checks, CLI pack and global-install smoke passed. No push or publish.

## Open-issue review — 2026-10-16

Three agents reviewed policies (#11), the skill/testnet lifecycle (#37/#39),
and installation/releases (#40/#41); the integration review fixed #49.
The integrated local checks pass build, lint, typecheck, 103 CLI tests, two docs
guard tests, docs build/check and the script-free global npm/installed bunx smoke.
The exact same-line CSS mutation from #49 is rejected by `docs:check`.

Live acceptance remains pending: the `testnet` environment has no QA credentials,
the public npm package returns 404, and publication authentication/gating is not
configured. GitHub also rejected the repository's Actions PR setting with an
organization-policy 409; version dispatch therefore defaults to an uploaded
reviewable patch. No production user credentials, package publication or live
account trading were used for this review.

The validated version-patch workflow prepared 0.2.0, consuming the pending
changesets and synchronizing package/lock/skill versions and generated docs.
This is release preparation; public npm installation is still pending.

## HIG OG-font refresh — 2026-10-18

| Issue | State | Notes |
| --- | --- | --- |
| bloxwap/hig#115 | partial | Original refresh validated against consumer baseline `76384c49`; current integration checks are recorded below. HIG `0.1.0-candidate.shae3390bbd` replaces the native-fonts dev dependency with the OG-only package. All 13 generated cards and the desktop/mobile comparison captures were byte-identical at that original baseline. |

The clean lock install, root build/lint/typecheck, 103 CLI tests, docs production
build/check (including two CSS guard tests), all 14 browser smoke checks and the
pinned HIG drift check (41 files, zero exceptions) pass. The selected Bold/Black
family, weights and font bytes are unchanged. The vendor set is 3,573,511 bytes
smaller; the redundant HIG root file overrides are removed, while unrelated
esbuild/mdast overrides remain. [Local evidence](../evidence/hig/og-font-refresh/README.md).

The draft refresh PR tracks remote CI and central HIG adoption linkage. Package
publication and deployment are outside this refresh.

## Testnet harness — 2026-10-18

#39 now supports caller-controlled external wallet approvals alongside the
separate disposable CI signer, with fifteen evidence-checked stages, correlated
events and interrupted-rotation cleanup. Hyperliquid order placement, modification
and cancellation never reach the exchange: the preload mocks those endpoints and
fails closed if an order request escapes. A positive test USDC balance remains
required for live agent/builder approvals. Runner shutdown is confirmed before
journal export. Nightly CI maps
`AGENT_CLI_TEST_MASTER_KEY`, `AGENT_CLI_PRIVY_APP_ID` and
`AGENT_CLI_PRIVY_APP_SECRET` from the `testnet` environment onto the harness
`BLOXWAP_*` variables. Live journals and the independent coding-agent session
are still not claimed.

## HIG refresh integration — 2026-10-18

Merged current main `bb242b8ef95ae238a65b779d427bff3813e6b267` into the
existing HIG refresh branch, retaining upstream runner, testnet and npm-token changes.
The exact four `e3390bbd` archives and dependency lock are unchanged. A fresh install,
build, lint, types, 232 offline CLI tests, packed-package install, production docs
build/check, 14 browser smoke checks and pinned drift check pass. Current 13-card
output matches the historical manifest; earlier screenshot parity remains scoped to its
original baseline. [Integration evidence](../evidence/hig/og-font-refresh/main-integration/report.json).
[Draft PR #55](https://github.com/bloxwap/agent-cli/pull/55) tracks remote checks and adoption.

## CI speed on the Mac mini fleet — 2026-10-20

Self-hosted CI no longer saves or restores a remote npm cache (`package-manager-cache: false` in `ci.yml`, `install.yml`, `docs.yml`, `version.yml`). The minis already persist `~/.npm`; the GitHub cache post-step was the long pole (4s `npm ci` vs ~25 min save in job `118841894019`). `ci.yml` and `install.yml` now cancel superseded pull-request runs and leave main/release runs alone. Docs still build and validate on pull requests, but skip the Pages artifact upload (p50 38s) until main deploy. Testnet/e2e workflow logic is unchanged and Hyperliquid order placement stays mocked.


## TypeScript 7 / tsrs migration — 2026-10-21

Build tooling (no numbered issue) — done. Both workspaces pin tsrs to
`0.18.0-ts7.1.0-dev.20260929` and use TypeScript `^7.0.2` for explicit and automatic
fallback checks. The shared wrapper mirrors sibling sfx's native resolver, including
Windows/Intel Mac fallback and `TYPECHECK=tsc`. CLI bundling remains tsup/esbuild.
Docs generate Next route types and check before building; Next's duplicate check
is skipped. Linux CI now runs CLI/docs checks with both compilers alongside the
existing macOS arm64 jobs. README and the new development page explain usage.

Node 24.22.0 verification: clean `npm ci`, build, lint, typecheck, typecheck:tsc,
286 offline tests, docs:build, docs:check and docs:check:tsc pass. No source type
fixes were needed. npm preserves TypeScript 6.0.3 for JavaScript compiler API
consumers (tsup/typescript-eslint peers), with TypeScript 7.0.2 installed in both
workspaces for checks. Forced fallback and simulated Windows/Intel Mac native
resolution fallback were verified on Linux; macOS/Windows execution awaits CI.

## HIG registry adoption — 2026-10-23

[bloxwap/hig#56](https://github.com/bloxwap/hig/issues/56) — implemented. Docs now
install tokens, contracts, React and OG fonts from npm at exact version 0.1.0. The
four obsolete candidate archives (881,378 bytes) are removed. The install guard
checks reviewed registry URLs, lockfile integrity, installed versions, and unchanged
Bold/Black font hashes. The HIG drift checker follows the release source commit;
existing pink/yellow literals now read their identical HIG token values. #115
workaround removal was already merged in [#55](https://github.com/bloxwap/agent-cli/pull/55).

Node 24.22.1 verification: clean npm ci, build, lint, typecheck, 286 CLI tests,
production docs build (18 HTML pages, 707 links/assets, 15 social cards), docs check,
14 Chromium smoke checks, package-install smoke and scoped drift pass. Historical
candidate evidence is retained; registry metadata is in apps/docs/hig-release.json.

## Testnet diagnostics and funding preflight — 2026-10-27

#39 remains partial. Approval errors retain the action and upstream rejection;
the lifecycle entrypoint records sanitized causal errors and the public master
address. Preflight again requires an exact positive test USDC balance before any
write, because Hyperliquid rejects agent/builder approvals on an unfunded account.
The canonical skill and testnet docs now state that prerequisite. This addresses
the latest remote failure diagnostically; it is not a new live testnet pass.

Node 24 verification: clean `npm ci`, build, lint, CLI tsrs/tsc checks, 296
offline tests in 57 files, packed global npm and installed Bun smoke, docs
build/check/smoke and docs tsrs/tsc checks pass. No credentialed lifecycle,
independent coding-agent session, remote workflow or package publication was
run. #11, #39, #40 and #41 retain their live/public acceptance boundaries.

## User-owned signer settings — 2026-10-31

Live agents can use the user's own Privy app or a dedicated user-provided EOA.
`signerType` selects the signer; `eoaKeyRef` accepts only local environment/private
file references, never raw command-line keys. EOA agents remain separate from the
external master wallet and use the same approval, typed-data, risk, audit, runner,
rotation and revocation flows. No runtime sample wallets or credentials are shipped.
Generated-key offline tests cover EOA onboarding, restricted signing, SDK trading
and hot-swap rotation; documentation covers both user-owned setup paths.
Verification: build, lint, tsrs/tsc, 300 offline tests in 58 files, docs
build/check with both compilers, packed global-install smoke and compiled EOA
config/schema smoke pass. No live wallet or exchange operation was used.

## HIG 0.2 package — 2026-11-06

Docs depend on the published `@bloxwap/hig@0.2.0` package. The 0.1 split packages
(`@bloxwap/hig-tokens`, `@bloxwap/hig-react`, `@bloxwap/hig-contracts`,
`@bloxwap/hig-og-fonts`) are no longer installed. Imports, CSS and the provenance
check use the slash subpaths. Approved Bold/Black face hashes are unchanged. The
token catalog inside the package remains `tokens.version` `0.1.1`. `bun.lock` and
`package-lock.json` resolve the registry tarball. The drift checker follows
`f4c23cc98d7e034062e82deba222bcb2dadbe2a1`.

## Invariant enforcement — 2026-11-10

| Issue | State | Notes |
| --- | --- | --- |
| #81 | done | Every order sends a cloid. Uncertain mutation outcomes are `NETWORK_ERROR` with `retryable: false` and `details.outcome: "unknown"`. The same `intentId` or cloid is reconciled before another submit. |
| #82 | done | `order` and `modify` risk checks use `activeAssetData` leverage (paper: stored leverage) and fail closed when it cannot be read. |
| #83 | done | Live and paper check-plus-submit run under a per-account file lock. |
| #84 | done | `--live`/`--paper` win over the saved mode. The runner rejects a caller or saved-config mode that differs from the mode it started in. |
| #85 | done | `approvedNetwork` is pinned at init. Trading, rotate, revoke, and signing reject a different network, including env and `--network`. |
| #86 | done | Rotation copies only agent fields onto the current config. `saveConfig` compare-and-swaps on `revision` under `config.json.lock`. |
| #87 | done | Pending approvals older than 24 hours, and nonce rejections, are regenerated. Outputs include `expiresAt`. |
| #88 | done | Funding rejects a quote whose origin decimals or base amount differ from the request. |
| #89 | done | Unstarted deposits expire 15 minutes after `expiresAt`. `deposit --abandon` is terminal. Settlement requires Relay success plus a ledger deposit. Cancel and reduce-only are not blocked. |
| #90 | done | `deposits.json` updates re-read under a file lock. |
| #91 | done | Unknown or expired agent strings map to agent codes. Stale nonce text is not retryable. Mapper fixtures cover the catalog. |
| #92 | done | Startup backfills fills and dedupes by `tid` against the journal, so a crash cannot emit the same fill twice. |
| #93 | done | Event and audit appends repair a torn tail, quarantine the partial bytes, fsync, and record `journal_repaired`. |
| #94 | done | Nonce, audit, event, paper, and deposit locks share a helper that takes over dead or reused PIDs. A confirmed live holder returns non-retryable `INTERNAL`. |
| #95 | done | Runner ownership is held for its lifetime. Ping verifies readiness; an unresponsive live PID still blocks replacement. Only proven-dead ownership is recovered. |
| #96 | done | Fill audit links compare `resting.oid` and `filled.oid` exactly. |

Fail-closed choices: approval payloads older than 24 hours are regenerated instead of submitted; unfunded quotes expire 15 minutes after `expiresAt`; a lock whose holder is confirmed alive is never stolen; a live `runner.pid` without a matching socket token is unresponsive and continues to block replacement.

## Bring-your-own wallet

The managed Privy signer is removed; every agent is a user-provided EOA key.
`@privy-io/node`, `signerType`, the Privy config fields, the remote policy and
its `init`/`status` outputs are gone. The EOA signer no longer spreads the viem
account: that exposed raw signing methods the SDK used in preference to the
guarded `signTypedData`, skipping the Agent-envelope check and signature audit.
#11 is closed as superseded, #40 and #41 are done on the evidence of the public
0.4.1 release, and #39 keeps only its live-evidence boundary.

## Runtime invariant audit follow-up — 2026-11-17

All 44 findings from the follow-up audit of `ae8f543` are implemented in
[INVARIANTS.md](INVARIANTS.md), with enforcement locations and regression evidence.
This extends #81–#96 and the original runner, custody, funding, risk, persistence
and paper-mode specifications; the audit numbers are not new GitHub issues.

Changes cover race-safe lifetime locks, account-bound approval and signer state,
current policy checks, durable order identities and uncertain-outcome reservations,
resumable approval/rotation, attributable deposit settlement, ordered signature
claims, fsynced state replacement, runtime schemas, scoped journals and durable
publication outboxes. Paper fills now enforce direction, margin, time-in-force,
trigger and funding rules at shared mutation boundaries. RPC has bounded admission,
receipt-based oversized mutation results and early startup/shutdown cleanup.

Verification: build, lint, CLI tsrs/tsc checks, 386 offline tests in 64 files,
and packed global npm plus installed Bun/Node smoke pass. Generated command/skill
documentation is synchronized; docs checks and production export pass (18 HTML
pages, 705 local links/assets, 15 social cards with `/agent-cli` base path). All new regressions are offline; no live wallet,
exchange, Relay transfer or deployment is part of this work. The remaining live-evidence boundary for #39 is unchanged.

The docs build emitted an existing Next.js 16.4.2 dependency security warning and
completed on retry. Dependency upgrades are outside the 44-finding implementation;
that warning remains open. See the operational notes in INVARIANTS.md for Windows
directory-durability limits and fail-closed reconciliation behavior.
