# CI runners

All GitHub Actions jobs except the minimal npm publish job run on the
self-hosted Apple silicon Mac mini fleet. Jobs select that fleet with:

```yaml
runs-on: [self-hosted, macOS, ARM64]
```

The labels are case-sensitive. Register each runner with exactly `self-hosted`,
`macOS`, and `ARM64`. Do not use GitHub-hosted `ubuntu-*` or `macos-*` images
except for the npm publish job described below.

Jobs may stay queued when the fleet is busy. That is expected: the Mac minis are
the only runners. They run as macOS user `admin` in the enterprise runner group
**Mini Cluster**. Target the labels above, never a runner group: the old org
group `JWS` is empty, and jobs aimed at it queue forever.

## npm publish runs on GitHub-hosted Ubuntu

[npm trusted publishing does not support self-hosted runners](https://docs.npmjs.com/trusted-publishers/),
so only the release `publish` job runs on `ubuntu-24.04`, in the `npm-release`
environment with `id-token: write`. It publishes the tarball that was tested on
the minis with `--provenance`, using OIDC trusted publishing via Node 24's
bundled npm (`>= 11.5.1`; no ad-hoc `npm@11.6.1` bootstrap install) with no
dependency caches. The hosted job checks out only the package manifest and
publication scripts, sets up Node 24, downloads the ~132 kB `npm-package`
artifact, and publishes it. It retains the registry integrity check that makes
retrying an already published identical tarball safe. It does not install
project dependencies or Bun, download native binaries, run smoke tests, or
create the GitHub release.

Candidate validation (`verify-release.mjs`, single build, parallel `lint` /
`typecheck` / `test`, and offline tarball/CLI verification) runs in the
self-hosted `build` job in parallel with the org `security` release scan,
uploading only the ~132 kB `npm-package` artifact so npm publishing completes in
under two minutes. After npm publishing succeeds, the self-hosted `release` job
downloads only `npm-package` (eliminating the ~400 MB native-binary Actions
Artifact upload/download round-trip), builds the four standalone Bun binaries
(`build:binaries`) and runs parallel macOS native smokes (`darwin-arm64` and
Rosetta `darwin-x64`) in parallel with `verify-publication.mjs`, generates
`SHA256SUMS` (`release-checksums.mjs`), and uploads the assets once directly to
the GitHub release. A failed or skipped publish prevents that job from running;
a failed verification prevents the GitHub release. Only the hosted job has npm
credentials/OIDC, and only the final self-hosted job has permission to write the
GitHub release.

Keep the npm Trusted Publisher for `@bloxwap/agent-cli` bound to
`bloxwap/agent-cli`, workflow `release.yml`, environment `npm-release`.
Latest releases (`0.4.1` and `0.5.0`) already published through that
trusted publisher with SLSA provenance. The transitional `NPM_TOKEN`
fallback has been removed from the publish job.

GitHub Pages deploy still uses OIDC (`id-token: write`) on the minis.

## No remote dependency cache

The minis already keep `~/.npm` on disk, so `bun install --frozen-lockfile` is typically 3–5 seconds.
`actions/setup-node` `cache: npm` (and any `actions/cache` of dependency
directories) still saves a 1.1–1.4 GB archive to GitHub's cache at about
1 MB/s. In job `118841894019`, `bun install --frozen-lockfile` took 4 seconds and the cache save
took about 25 minutes. Workflows therefore set `package-manager-cache: false`
and omit `cache:` so self-hosted jobs never upload or restore a remote
dependency cache.

## Required software

Install these on the runner account. Workflows never use `sudo` or `apt`.

| Tool | Why |
| --- | --- |
| macOS on Apple silicon | Native `darwin-arm64` builds and tests |
| Rosetta 2 | `darwin-x64` binary smokes (`arch -x86_64`) in post-publish `release` |
| GitHub Actions runner | Must stay logged in as a user that can run Colima and Docker without privilege escalation |
| Xcode Command Line Tools | `git`, `clang`, `tar`, `unzip`, `curl` |
| Homebrew + `gnu-tar` | `actions/upload-pages-artifact` needs `gtar` (`brew install gnu-tar`) |
| `gh` | Optional local debugging; already on the minis |
| `gnupg` | Already on the minis |
| Colima + Docker CLI | Isolated `linux/arm64` container for the `e2e.yml` testnet lifecycle job |
| Node.js 24 | Workflows also pin Node with `actions/setup-node` |
| Bun 1.4.4 | Native compiles, installs, and CI checks; workflows pin Bun with `oven-sh/setup-bun` |

`actions/setup-python` cannot install on these minis (`/Users/runner` is not
writable). This repository does not need Python; if a job ever does, use
Homebrew `python@3.13` on `PATH` instead.

One-time Colima VM (persistent; later jobs run `colima status || colima start`):

```sh
colima start --vm-type vz --vz-rosetta --cpu 4 --memory 8 --disk 100
```

`--vz-rosetta` is required for `linux/amd64` containers. `linux/arm64` runs
natively on the VM. Confirm `docker info` works without `sudo` after Colima is
up. If the default Docker context is not Colima, workflows export
`DOCKER_HOST=unix://$HOME/.colima/default/docker.sock`.

Colima's default virtiofs mount is the runner user home (`/Users/...`), not
GitHub's work directory under `/opt/github-runners`. Linux jobs copy smoke
inputs into `$HOME/.bloxwap-ci/` before `docker run`. Do not bind-mount the
Actions workspace as `:ro`.

Install Rosetta 2 once on the machine (this is the only privileged step, and it
is not part of CI):

```sh
softwareupdate --install-rosetta --agree-to-license
```

## Container images

The isolated `e2e.yml` testnet workflow pulls this image on demand. Pre-pull it
to avoid Docker Hub rate limits:

```sh
docker pull --platform linux/arm64 node:24-bookworm
```

`node:24-bookworm` (`linux/arm64`) runs the isolated testnet lifecycle harness.
The retired `install.yml` and `ci.yml` `typecheck-linux` Linux container jobs
and their `linux/amd64` images are no longer required in CI.

## Playwright

`docs.yml` verifies static exports on every PR and deploy via `docs:build`
(`postbuild` `check-export.mjs`) plus parallel content and HIG token checks.
Playwright browser smoke (`docs:smoke`) is opt-in via manual `workflow_dispatch`
(`smoke: true`) and installs Chromium with `bun x playwright install chromium`.
Do **not** pass `--with-deps`: that path tries to install apt packages. Keep a
current Playwright Chromium build in the runner user cache, or let the manual
workflow download it.

## Temporary files

Host-side scratch space is `$RUNNER_TEMP` (GitHub Actions empties it at the
start and end of each job). Docker bind mounts use `$HOME/.bloxwap-ci/` because
Colima does not see `/opt/github-runners`. The testnet job stages tracked source
there and builds/runs in a fresh `linux/arm64` Node 24 container with its default
home. The host's wallet state is not mounted. Only explicit report/journal
artifacts are copied back, including after a failed run, before staging is removed.

## Network

The runner needs outbound access to:

- GitHub (git, Actions APIs, artifact upload, Pages, Bun releases)
- npm (`registry.npmjs.org`)
- Docker Hub (or a mirror of the images above)
- Playwright CDN
- Hyperliquid testnet, for the dedicated testnet workflow

## How jobs use the Mac mini

- **CI (`ci.yml`) & docs deploy (`docs.yml`)** run natively on `darwin-arm64`.
  `ci.yml` runs a single `check` job with inline `dorny/paths-filter` (so
  doc-only PRs exit green in ~2s), one build, and parallel `lint`, `typecheck`,
  `test`, and offline tarball/CLI smoke checks (replacing the deleted
  `install.yml`, `version.yml`, and `typecheck-linux` jobs). **npm publish**
  runs on GitHub-hosted `ubuntu-24.04` with OIDC trusted publishing and
  provenance using Node 24's bundled npm (see above).
- **Release (`release.yml`)** runs `security` and `build` in parallel, publishes
  the ~132 kB tarball to npm on `ubuntu-24.04`, and then cross-compiles
  `linux-x64`, `linux-arm64`, `darwin-x64`, and `darwin-arm64` directly inside
  the post-publish `release` job in parallel with `verify-publication.mjs`
  (eliminating the ~400 MB Actions Artifact round-trip). `darwin-arm64` and
  Rosetta `darwin-x64` binaries are smoke-tested in parallel before uploading
  the checksummed assets once to GitHub Releases.
- **Docs smoke** is optional via manual `workflow_dispatch` (`smoke: true`)
  using Playwright Chromium for macOS.
- **Testnet lifecycle (`e2e.yml`)** runs in a fresh `linux/arm64` Node 24
  container so repeated jobs cannot reuse wallet state on the persistent runner.

CI helper scripts live in `.github/scripts/` and are POSIX `/bin/sh` (BSD
userland). They must stay free of GNU-only flags, `apt`, and `sudo`.
