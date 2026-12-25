# CI runners

GitHub Actions splits work between **GitHub-hosted `ubuntu-24.04`** runners and
the **self-hosted Apple silicon Mac mini fleet** (`[self-hosted, macOS, ARM64]`).

## Runner matrix

| Workflow | Job(s) | Runner | Purpose |
| --- | --- | --- | --- |
| `ci.yml` | `changes`, `check` | `ubuntu-24.04` | Path filter on PRs; single build + parallel `lint`, `typecheck`, `docs:check`, `test` |
| `docs.yml` | `build`, `deploy` | `ubuntu-24.04` | Static export, lint, pinned HIG drift check, Playwright `docs:smoke`, Pages deploy (`main`) |
| `docs.yml` | `security` | `[self-hosted, macOS, ARM64]` | Org release security scan (parallel with `build`, skipped on PRs) |
| `install.yml` | `changes`, `install-linux` | `ubuntu-24.04` | Path filter + parallel Node 22.12 and 24 packed install smoke on Linux |
| `install.yml` | `install-macos` | `[self-hosted, macOS, ARM64]` | Parallel Node 22.12 and 24 packed install smoke on macOS (non-fork PRs and `main`) |
| `version.yml` | `version`, `open-pr` | `ubuntu-24.04` | `version:candidate` patch build and optional `gh pr create` PR creation (`main`) |
| `release.yml` | `build`, `publish`, `release`, `verify-published` | `ubuntu-24.04` | Candidate build/checks/4-target cross-compile + Linux smoke; OIDC npm publish; parallel GitHub Release + post-publish registry smoke |
| `release.yml` | `security`, `macos-smoke` | `[self-hosted, macOS, ARM64]` | Org release security scan; parallel `darwin-arm64` and Rosetta `darwin-x64` binary smoke before `publish` |
| `e2e.yml` | `testnet` | `[self-hosted, macOS, ARM64]` | Nightly/manual dedicated testnet lifecycle in an isolated `linux/arm64` `node:24-bookworm` Colima container (`main`) |
| `security-{pr,nightly,weekly}.yml` | `gate`, `scan`, `semgrep` | `[self-hosted, macOS, ARM64]` | Reusable org security workflows (all skip fork PRs) |

Self-hosted runner labels are case-sensitive: register each Mac mini with
exactly `self-hosted`, `macOS`, and `ARM64`. Never run untrusted fork PR code on
self-hosted runners; every self-hosted PR job enforces a fork guard
(`github.event.pull_request.head.repo.full_name == github.repository`).

Jobs targeting the minis may stay queued when the fleet is busy. The minis run
as macOS user `admin` in the enterprise runner group **Mini Cluster**. Target
the labels above, never a runner group: the old org group `JWS` is empty, and
jobs aimed at it queue forever.

## Release topology and npm OIDC publishing

[npm trusted publishing does not support self-hosted runners](https://docs.npmjs.com/trusted-publishers/),
so `release.yml` runs `build`, `publish`, `release`, and `verify-published` on
GitHub-hosted `ubuntu-24.04`, while `security` and `macos-smoke` run on
`[self-hosted, macOS, ARM64]`:

1. **`build` (`Candidate`, `ubuntu-24.04`)** runs in parallel with **`security`
   (`[self-hosted, macOS, ARM64]`)**. It validates release metadata
   (`verify-release.mjs`), installs dependencies without remote caches, builds
   and packs the npm tarball, then runs `lint`, `typecheck`, `test`,
   `test:package` (`BLOXWAP_SMOKE_BUN=1`), and `build:binaries` + native
   `linux-x64` binary smoke in parallel (no Colima container needed). After
   confirming `git diff --exit-code HEAD` and re-checking `verify-release.mjs`,
   it uploads three artifacts: `native-binaries-darwin`, `native-binaries-linux`,
   and `npm-package`.
2. **`macos-smoke` (`[self-hosted, macOS, ARM64]`, `needs: [build]`)** checks
   out only `packages/agent-cli/scripts/binary-smoke.mjs`, downloads
   `native-binaries-darwin`, and smoke-tests `agent-cli-darwin-arm64` and
   `agent-cli-darwin-x64` (`BLOXWAP_SMOKE_ROSETTA=1`) in parallel.
3. **`publish` (`ubuntu-24.04`, `needs: [build, macos-smoke, security]`)** runs
   only on tagged `v*` pushes when `vars.BLOXWAP_PUBLISH == '1'`, in the
   `npm-release` environment with `id-token: write`. It performs a minimal
   sparse checkout of the package manifest and publication scripts, verifies
   Node 24's bundled npm (`>= 11.5.1`), downloads `npm-package`, and publishes
   the tested tarball with `--provenance` via OIDC trusted publishing.
4. **`release` (`Publish GitHub Release`, `ubuntu-24.04`, `needs: publish`)**
   and **`verify-published` (`Verify published registry package`, `ubuntu-24.04`,
   `needs: publish`)** run **in parallel** after `publish`. `release` downloads
   `native-binaries-*` and `npm-package`, writes `SHA256SUMS`
   (`release-checksums.mjs`), and publishes the GitHub Release; `verify-published`
   runs `verify-publication.mjs` and `package-smoke.mjs` against the public
   registry (`BLOXWAP_SMOKE_REGISTRY=1`, `BLOXWAP_SMOKE_BUN=1`). Because these
   two jobs run in parallel, a failed post-publish verification does not block
   GitHub Release creation—inspect failures immediately.

Keep the npm Trusted Publisher for `@bloxwap/agent-cli` bound to
`bloxwap/agent-cli`, workflow `release.yml`, environment `npm-release`. The
transitional `NPM_TOKEN` fallback has been removed from the publish job.

## No remote dependency cache

Workflows set `package-manager-cache: false` on `actions/setup-node` and
`no-cache: true` on `oven-sh/setup-bun`, and omit `actions/cache` for
dependency directories. On self-hosted runners, avoiding remote cache uploads
eliminates multi-minute cache-save bottlenecks; on release jobs, omitting
remote dependency caches prevents cache poisoning.

## Required software on the Mac mini fleet

Install these on the self-hosted runner account. Workflows never use `sudo` or
`apt`.

| Tool | Why |
| --- | --- |
| macOS on Apple silicon | Native `darwin-arm64` install and binary smokes |
| Rosetta 2 | `darwin-x64` binary smoke (`arch -x86_64`) in `release.yml` `macos-smoke` |
| GitHub Actions runner | Must stay logged in as a user that can run Colima and Docker without privilege escalation |
| Xcode Command Line Tools | `git`, `clang`, `tar`, `unzip`, `curl` |
| `gh` | Optional local debugging; already on the minis |
| `gnupg` | Already on the minis |
| Colima + Docker CLI | Isolated `linux/arm64` container for the `e2e.yml` testnet lifecycle job |
| Node.js 22.12 / 24 | Workflows pin Node with `actions/setup-node` |
| Bun 1.4.4 | Workflows pin Bun with `oven-sh/setup-bun` |

`actions/setup-python` cannot install on these minis (`/Users/runner` is not
writable). This repository does not need Python; if a job ever does, use
Homebrew `python@3.13` on `PATH` instead.

One-time Colima VM (persistent; later jobs run `colima status || colima start`):

```sh
colima start --vm-type vz --vz-rosetta --cpu 4 --memory 8 --disk 100
```

`linux/arm64` runs natively on the VM. Confirm `docker info` works without
`sudo` after Colima is up. If the default Docker context is not Colima,
workflows export `DOCKER_HOST=unix://$HOME/.colima/default/docker.sock`.

Colima's default virtiofs mount is the runner user home (`/Users/...`), not
GitHub's work directory under `/opt/github-runners`. The testnet job copies a
source archive into `$HOME/.bloxwap-ci/` before `docker run`, then extracts and
installs inside container-local `/tmp/work` overlayfs (avoiding virtiofs write
overhead on `node_modules`). Do not bind-mount the Actions workspace as `:ro`.

Install Rosetta 2 once on the machine (this is the only privileged step, and it
is not part of CI):

```sh
softwareupdate --install-rosetta --agree-to-license
```

## Container images

The isolated `e2e.yml` testnet workflow pulls this image on demand. Pre-pull it
on the Mac minis to avoid Docker Hub rate limits:

```sh
docker pull --platform linux/arm64 node:24-bookworm@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f
```

The digest-pinned `node:24-bookworm` (`linux/arm64`) image runs the isolated
testnet lifecycle harness (`.github/scripts/testnet-run.sh`). Linux install
smoke (`install.yml` `install-linux`) and Linux binary smoke (`release.yml`
`build`) run natively on GitHub-hosted `ubuntu-24.04` without Colima containers.
`release.yml` `macos-smoke` uses a standard clean checkout (no `sparse-checkout`)
on the self-hosted Mac minis so persistent `.git/config` stays free of partial-clone
filters for subsequent `gitleaks` scans.

## Playwright (`docs.yml`)

`docs.yml` runs on GitHub-hosted `ubuntu-24.04` on every matching PR, push to
`main`, and manual `workflow_dispatch`. In `build`, it builds the CLI and runs
`check-content.mjs --check` first (verifying checked-in generated docs before
`docs:build` refreshes them), then runs `bun run docs:build`, `hig-tokens.mjs --check`,
`bun run lint`, the pinned HIG drift check, and Playwright's headless Chromium
shell install (`bun x playwright install --only-shell chromium`) in parallel,
followed by `bun run docs:smoke`. On `main` pushes, `deploy` publishes the static
export to GitHub Pages once both `build` and `security` succeed.

## Temporary files

Host-side scratch space is `$RUNNER_TEMP` (GitHub Actions empties it at the
start and end of each job). On the Mac minis, Docker bind mounts use
`$HOME/.bloxwap-ci/` because Colima does not see `/opt/github-runners`. The
testnet job stages tracked source there and builds/runs in a fresh `linux/arm64`
Node 24 container with its default home. The host's wallet state is not mounted.
Only explicit report/journal artifacts are copied back, including after a failed
run, before staging is removed.

## Network

Runners need outbound access to:

- GitHub (git, Actions APIs, artifact upload, Pages, Bun releases)
- npm (`registry.npmjs.org`)
- Docker Hub (for `node:24-bookworm` on the Mac minis)
- Playwright CDN (for `docs.yml` on `ubuntu-24.04`)
- Hyperliquid testnet (for `e2e.yml` on the Mac minis)

CI helper scripts live in `.github/scripts/`. POSIX `/bin/sh` helpers used on
macOS (`ensure-colima.sh`, `colima-stage.sh`, `fetch-linux-bun.sh`,
`testnet-run.sh`) must stay compatible with BSD userland and free of `apt` and
`sudo`; `install-smoke-parallel.sh` uses `bash` on both Linux and macOS.
