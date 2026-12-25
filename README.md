<h1 align="center">Bloxwap Agent CLI</h1>

<p align="center"><strong>Agent-native Hyperliquid trading with local custody and paper trading. <a href="https://bloxwap.github.io/agent-cli/">Read the docs</a>.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@bloxwap/agent-cli"><img alt="npm version" src="https://img.shields.io/npm/v/@bloxwap/agent-cli?style=flat-square&amp;color=blue"></a>
  <a href="https://www.npmjs.com/package/@bloxwap/agent-cli"><img alt="npm downloads" src="https://img.shields.io/npm/dm/@bloxwap/agent-cli?style=flat-square&amp;color=blue"></a>
  <a href="https://github.com/bloxwap/agent-cli/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/bloxwap/agent-cli/ci.yml?branch=main&amp;label=CI&amp;style=flat-square"></a>
  <a href="packages/agent-cli/LICENSE"><img alt="License" src="https://img.shields.io/npm/l/@bloxwap/agent-cli?style=flat-square&amp;color=blue"></a>
</p>

## Features

- **Agent-native JSON.** Use flags, `--json`, or stdin; inspect command schemas, normalized errors, streamed events, and hash-chained audit records.
- **Trading and funding.** Read markets and accounts, place and manage orders, set leverage, and request Relay funding quotes with transparent fees.
- **Local custody.** Bring a dedicated EOA agent key, approve it from an external master wallet, and sign through a persistent local runner with configurable risk limits.
- **Paper trading.** Simulate strategies against real mainnet Hyperliquid public market data without keys, signatures, deposits, or real funds.
- **Packaged agent skill.** Install a version-matched skill for Claude Code or Codex with `agent-cli skill install`.

## Installation

```sh
npm install -g @bloxwap/agent-cli
agent-cli --help

# Or run without a global install:
bunx @bloxwap/agent-cli --help
bunx --bun @bloxwap/agent-cli --help   # explicitly select Bun
```

The published CLI requires Node.js **22.12+** or current Bun. It has no install lifecycle scripts and supports script-disabled installation (`--ignore-scripts`).

## Release status

The current `@bloxwap/agent-cli` version is `0.6.2`. The CLI is pre-1.0; breaking changes can ship between minor releases, so review the [changelog](packages/agent-cli/CHANGELOG.md) before upgrading.

## Usage

Commands return `{ok:true,data,mode,paper}` or `{ok:false,code,message,retryable,details,mode,paper}` envelopes, where `mode` is `"live"` or `"paper"` and `paper` is `true` in paper mode. QR output and logs use stderr; `events --follow` and `logs` stream JSON lines.

```sh
agent-cli schema order
agent-cli market --coin BTC --network testnet
```

### Paper trading

Use `--paper` per command, `config set mode paper` to persist the mode, or `run --paper` for the runner. Returning to live mode requires `config set mode live --yes`.

```sh
agent-cli paper reset --yes
agent-cli run --paper --detach        # optional: continuous fills, funding, and liquidation ticks
agent-cli order --paper --json '{"coin":"BTC","side":"buy","size":"0.001","type":"market"}'
agent-cli positions --paper
agent-cli paper summary               # PnL, fees, funding, and trades
```

The simulator walks the live book with slippage and models resting limits, reduce-only orders, TP/SL, leverage, Hyperliquid taker/maker and optional builder fees (zero by default), and funding. It does not model exchange queue priority and approximates margin, liquidation, and missed historical funding. Paper state is isolated and restartable under `~/.bloxwap/paper/`; resetting starts a new session while retaining old journals. Output envelopes and events are labeled with `mode` and `paper`. See the [paper trading guide](docs/paper.md).

### Testnet quickstart

Create a dedicated agent EOA yourself and set `BLOXWAP_EOA_KEY` locally, outside the CLI and any AI conversation. Never use the master EOA as the agent or put a private key or seed in CLI input.

```sh
agent-cli config set eoaKeyRef env:BLOXWAP_EOA_KEY
agent-cli init --network testnet --master-address 0xYOUR_MASTER_ADDRESS

# Sign the returned EIP-712 approval externally, then submit its 65-byte signature:
agent-cli init --network testnet --signature 0xYOUR_AGENT_SIGNATURE

# Fund through a supported testnet route and wait for approval and settled deposits:
agent-cli status --network testnet
agent-cli run --network testnet --detach
agent-cli market --network testnet --coin BTC
agent-cli events --follow --since 0
```

Testnet onboarding requires your own agent key, an external master approval, and testnet collateral. Replace all placeholders with your own values, and continue only after `approved:true` and settled deposits. Relay HyperCore testnet routes may be unavailable; the default funding chain and token are mainnet values, so verify an explicit testnet route with `agent-cli schema fund` and never send real funds to a testnet example.

Initialization applies the `BLOXWAP` referral when the account has none and preserves an existing referral. The default Bloxwap builder address is `0x71b09A08257078A4d642F7Dd7315e656c837329a` with `f=0` (no added fee); an optional non-zero fee requires separate master approval. See the [quickstart](https://bloxwap.github.io/agent-cli/docs/quickstart/) and [funding guide](docs/funding.md).

### Architecture and custody

```mermaid
flowchart LR
  Agent[Agent / CLI] -->|private JSON-RPC| Runner[Persistent runner]
  Runner --> Signer[Your EOA agent key]
  Signer -->|EIP-712 signature| HL[Hyperliquid exchange]
  Agent --> Relay[Relay funding quote]
  Master[External master wallet] -->|one-time approvals| HL
  Runner --> Journal[Events / audit / logs]
```

Master custody stays external while you own the local EOA agent key. Hyperliquid agent permissions deny master withdrawals, and local typed-data and risk checks apply to every agent signature.

## Documentation

Browse the [hosted documentation](https://bloxwap.github.io/agent-cli/docs/) or the repository guides for the [agent workflow](docs/agent-workflow.md), [commands](docs/commands.md), [configuration](docs/config.md), [paper trading](docs/paper.md), [funding](docs/funding.md), [events](docs/events.md), and [errors](docs/errors.md).

The packaged [SKILL.md](packages/agent-cli/SKILL.md) is also published as the [hosted SKILL.md](https://bloxwap.github.io/agent-cli/SKILL.md). See the [package README](packages/agent-cli/README.md) for the npm package reference.

## Development

This Bun workspace requires Node.js **24+** and Bun.

| Path | Purpose |
| --- | --- |
| [`packages/agent-cli`](packages/agent-cli) | Publishable `@bloxwap/agent-cli` package |
| [`apps/docs`](apps/docs) | Fumadocs documentation site |

```sh
bun install --frozen-lockfile
bun run check          # build, then lint, typecheck, and test in parallel
bun run test:package   # pack tarball and smoke-test global npm install + skill install
bun run coverage       # Vitest V8 coverage report

bun run docs:dev       # http://localhost:3903/
bun run docs:build     # static export at apps/docs/out
bun run docs:check     # verify generated docs, HIG tokens, and docs types
bun run docs:smoke     # Playwright browser smoke against apps/docs/out
```

Unit tests mock Hyperliquid and Relay; `bun run test:e2e` is credential-gated. Type checking uses `tsrs` with an automatic `tsc` fallback; run `TYPECHECK=tsc bun run typecheck` and `TYPECHECK=tsc bun run docs:check` to select `tsc` explicitly. See the [development guide](https://bloxwap.github.io/agent-cli/docs/development/) and [docs app guide](apps/docs/README.md).

## Security

Bloxwap ships no wallet, credentials, or hosted signer. Config stores only an `env:` or mode-0600 `file:` reference to your agent key and its public address; the master key stays in your external wallet. Hyperliquid agent permissions prevent master-account withdrawals, but the signed envelope contains an action hash rather than its preimage. Local limits and exchange agent permissions are therefore essential boundaries; there is no remote signing policy. All local state is private to the OS user, and anyone controlling the same OS user can use local signing credentials.

State lives in `~/.bloxwap`, configuration in `~/.bloxwap/config.json`, and the runner socket at `~/.bloxwap/run.sock`. Environment variables use the `BLOXWAP_` prefix. Never put secrets in command arguments, repository files, issue reports, or conversations. Read [custody limits](docs/custody.md) and the [security model](docs/security.md) before using a funded account.

## License

[MIT](packages/agent-cli/LICENSE)
