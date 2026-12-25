# @bloxwap/agent-cli

## 0.6.3

### Patch Changes

- Repository health sweep (#115):

  - Reduce install and bundle footprint by replacing runtime `viem`, `ws`, and `@scure/bip39` dependencies with local EIP-712/secp256k1, native `WebSocket`, and a verified canonical BIP-39 English wordlist; load `SKILL.md` from disk in the npm package while embedding it in standalone compiled binaries.
  - Harden EIP-712/signing policies (blocking `types.EIP712Domain` override bypasses in agent and Relay signature validation), parsers, journals (preserving sequences across trailing blank lines), paper/runner prototype lookups and negative ticks, and CLI flag/stdin handling, with deterministic fuzz regression coverage.
  - Delete dead code and inline shipped legacy fallbacks; restore native `WebSocket` interception in the E2E preload hook.
  - Eliminate flaky test races and synchronize CLI output schemas, `SKILL.md`, and documentation.

## 0.6.2

### Patch Changes

- Security hardening, dependency updates, and release publication reliability fixes:

  - Enforce mutual HMAC authentication on runner JSON-RPC (`runner.ping` challenge-response before sending command payloads), require a valid live `runner.pid` with a per-session secret before routing to IPC, use secret-derived unguessable Windows named pipe names, refuse unauthenticated/unrestricted Windows pipe startup by default, and add explicit `--direct` (`BLOXWAP_DIRECT=1`) direct mode.
  - Prevent `agent-cli init` from clearing local revocation (`revoked: true`), clear `eoaKeyRef` immediately during step 1 of `revoke`, and refuse fallback `openSigner()` while an active runner is marked revoked.
  - Include `triggerPrice` and resting `order.triggerPx` in risk exposure valuation (`maxNotional` / `maxPositionNotional`) and require `reduceOnly: true` for market (`isMarket: true`) TP/SL trigger orders.
  - Strictly validate Relay funding signature payloads (`signatureKind === 'eip712'`, deny Hyperliquid custody domains/types and chain `1337`, bind `domain.chainId` to `originChainId`, bound ERC-20/Permit2 token and amount) and verify the recovered EIP-712 signer matches `deposit.recipient` before submission.
  - Block HTTP 3xx redirects (`redirect: 'error'`) in `jsonRequest` and enforce leading-slash + Relay API path prefix checks on signature `post` and `check` endpoints.
  - Replace dynamic `new Function` evaluation of `bun.lock` with a strict data-only JSONC parser in release and HIG verification scripts, and harden npm publication verification with `--prefer-online`, fresh registry cache, fail-fast integrity mismatch handling, and extended propagation retries.
  - Update dependencies (`@bloxwap/hyperliquid`, `@scure/bip39`, `ws`, `viem`, `vitest`, `oxlint`, `prettier`, `typescript`, `tsrs`, `next`, `fumadocs-*`, `tailwindcss`, `playwright`, `@changesets/cli`) with 0 OSV advisories.

## 0.6.1

### Patch Changes

- a2a3805: Bump `ws` to 8.23.0 (GHSA-37g9-w4hg-h9qr).

## 0.6.0

### Minor Changes

- Enforce audited runtime invariants and ship a full performance and optimization pass:

  - **Runtime & durability invariants**: fsync-backed atomic state replacement, bakery file locks, durable order identity and reconciliation records, indexed append-once event/audit/trade journals with torn-tail repair, paper balance/outbox/schema invariants, runner RPC framing and liveness guarantees, and bound approval/deposit identities.
  - **Startup & module graph**: lazy-load `viem`, `qrcode`, `ws`, runner/paper engines, and `skill-content`; switch `@bloxwap/hyperliquid` and `viem` to granular subpath imports; add `schema --all` for single-invocation schema export.
  - **I/O, runner, paper & command optimizations**: incremental per-inode `logs --follow` and `events --follow` (removing unbounded memory growth and full-file re-reads), exponential tail reads, deduplicated `MetaCache` and `assetCtxs()` fetches, batch-memoized `modify`, parallelized pre-flight/status/funding calls, short-circuited idle deposit/expiry checks, and zero-I/O approval fingerprinting.

## 0.5.0

### Minor Changes

- d3f66de: Bring your own wallet: the managed Privy signer is removed and every agent is a
  user-provided EOA key referenced by `eoaKeyRef`.

  - Removed `signerType`, the Privy config fields, `BLOXWAP_PRIVY_APP_ID`,
    `BLOXWAP_SIGNER_TYPE`, the bundled Privy policy, `init`'s `signerType` and
    `policyId` outputs and `status.policy`. `@privy-io/node` is no longer a dependency.
  - Configs written for Privy still load. An agent approved through Privy can no
    longer sign: run `rotate --eoa-key-ref env:NEW_EOA_KEY` or `revoke`.
  - Fixed the EOA signer exposing raw viem signing methods, which let signatures
    skip the Agent-envelope check and the signature audit record.

## 0.4.1

### Patch Changes

- Release-process only: publish from GitHub Actions through npm trusted publishing (OIDC) with provenance,
  validating the `@bloxwap/agent-cli` trusted publisher for `release.yml` in the `npm-release` environment.
  No CLI behavior changes.

## 0.4.0

### Minor Changes

- Enforce trading, funding, and durability invariants: fail closed on retried orders, effective
  leverage, serialized risk checks, mode and network pins, rotation merges, fresh approvals, quote
  decimals, deposit terminals, locked deposits, agent error codes, exactly-once fills, journal
  repair, stale locks, runner liveness, and exact fill linkage.

### Patch Changes

- Publish file locks atomically so concurrent nonce updates stay unique. Missing locks are retried
  instead of stolen, and the lock file is linked into place only after its record is complete.

## 0.3.0

### Minor Changes

- Support user-owned EOA trading agents (`signerType: eoa` with a local `eoaKeyRef`)
  alongside user-owned Privy apps. The default Bloxwap builder fee is now zero, with
  optional non-zero overrides, and the default BLOXWAP referral is applied after
  agent approval when the account has none. Testnet approval errors now keep the
  action and upstream rejection, and preflight requires a positive test USDC balance.

## 0.2.0

### Minor Changes

- a04a6c7: Add managed Hyperliquid agents, Relay funding, JSON commands, a persistent runner,
  risk checks, durable events/audit journals, and the packaged trading skill.

### Patch Changes

- db928e2: Ship license, changelog and repository metadata with the CLI. Verify script-free
  global npm installs and installed bunx execution on macOS/Linux and Node 22.12/24.

## 0.1.0

Initial implementation of managed-agent trading, funding and persistent runner.
Use Changesets for subsequent versioning and release notes.
