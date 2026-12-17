<h1 align="center">Bloxwap Agent CLI</h1>

<p align="center"><strong>Agent-native Hyperliquid trading with local custody and paper trading. <a href="https://bloxwap.github.io/agent-cli/">Read the docs</a>.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@bloxwap/agent-cli"><img alt="npm version" src="https://img.shields.io/npm/v/@bloxwap/agent-cli?style=flat-square&amp;color=blue"></a>
  <a href="https://www.npmjs.com/package/@bloxwap/agent-cli"><img alt="npm downloads" src="https://img.shields.io/npm/dm/@bloxwap/agent-cli?style=flat-square&amp;color=blue"></a>
  <a href="https://github.com/bloxwap/agent-cli/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/bloxwap/agent-cli/ci.yml?branch=main&amp;label=CI&amp;style=flat-square"></a>
  <a href="https://github.com/bloxwap/agent-cli/blob/main/packages/agent-cli/LICENSE"><img alt="License" src="https://img.shields.io/npm/l/@bloxwap/agent-cli?style=flat-square&amp;color=blue"></a>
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

Requires Node.js **22.12+** or current Bun. The package has no install lifecycle scripts and supports script-disabled installation (`--ignore-scripts`).

## Release status

The current release is `0.6.1`. The CLI is pre-1.0; breaking changes can ship between minor releases, so review the [changelog](https://github.com/bloxwap/agent-cli/blob/main/packages/agent-cli/CHANGELOG.md) before upgrading.

## Usage

Commands return `{ok:true,data,mode,paper}` or `{ok:false,code,message,retryable,details,mode,paper}` envelopes, where `mode` is `"live"` or `"paper"` and `paper` is `true` in paper mode. QR output and logs use stderr; `events --follow` and `logs` stream JSON lines.

```sh
agent-cli schema order
agent-cli market --coin BTC --network testnet
```

### Paper trading

Simulate strategies against real mainnet Hyperliquid public market data without keys, signatures, deposits, or real funds. Use `--paper` per command, `config set mode paper` to persist the mode, or `run --paper` for the runner. Returning to live mode requires `config set mode live --yes`.

```sh
agent-cli paper reset --yes
agent-cli run --paper --detach        # optional: continuous fills, funding, and liquidation ticks
agent-cli order --paper --json '{"coin":"BTC","side":"buy","size":"0.001","type":"market"}'
agent-cli positions --paper
agent-cli paper summary               # PnL, fees, funding, and trades
```

The simulator walks the live book with slippage and models resting limits, reduce-only orders, TP/SL, leverage, Hyperliquid taker/maker and optional builder fees (zero by default), and funding. It does not model exchange queue priority and approximates margin, liquidation, and missed historical funding. Paper state is isolated and restartable under `~/.bloxwap/paper/`; resetting starts a new session while retaining old journals. Output envelopes and events are labeled with `mode` and `paper`. See the [paper trading guide](https://bloxwap.github.io/agent-cli/docs/paper/).

### Testnet quickstart

Bring your own wallet: create a dedicated agent EOA yourself and set `BLOXWAP_EOA_KEY` locally, outside the CLI and any AI conversation. Never use the master EOA as the agent or put a private key or seed in CLI input.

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

Initialization applies the `BLOXWAP` referral when the account has none and preserves an existing referral. The default Bloxwap builder address is `0x71b09A08257078A4d642F7Dd7315e656c837329a` with `f=0` (no added fee); optional non-zero builder fees remain configurable and require separate master approval. See the [quickstart](https://bloxwap.github.io/agent-cli/docs/quickstart/), [funding guide](https://bloxwap.github.io/agent-cli/docs/funding/), and [custody limits](https://bloxwap.github.io/agent-cli/docs/custody/) before funding.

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

Browse the [hosted documentation](https://bloxwap.github.io/agent-cli/docs/), including guides for the [quickstart](https://bloxwap.github.io/agent-cli/docs/quickstart/), [commands](https://bloxwap.github.io/agent-cli/docs/commands/), [configuration](https://bloxwap.github.io/agent-cli/docs/config/), [paper trading](https://bloxwap.github.io/agent-cli/docs/paper/), [funding](https://bloxwap.github.io/agent-cli/docs/funding/), [events](https://bloxwap.github.io/agent-cli/docs/events/), and [errors](https://bloxwap.github.io/agent-cli/docs/errors/).

The packaged [SKILL.md](https://bloxwap.github.io/agent-cli/SKILL.md) documents the authorized agent workflow (also tracked in [packages/agent-cli/SKILL.md](https://github.com/bloxwap/agent-cli/blob/main/packages/agent-cli/SKILL.md)). For source code, issue tracking, and contributor workflows, see the [GitHub repository](https://github.com/bloxwap/agent-cli) and [development guide](https://bloxwap.github.io/agent-cli/docs/development/).

## Security

Bloxwap ships no wallet, credentials, or hosted signer. Config stores only an `env:` or mode-0600 `file:` reference to your agent key and its public address; the master key stays in your external wallet. Hyperliquid agent permissions prevent master-account withdrawals, but the signed envelope contains an action hash rather than its preimage. Local limits and exchange agent permissions are therefore essential boundaries; there is no remote signing policy. All local state is private to the OS user, and anyone controlling the same OS user can use local signing credentials.

State lives in `~/.bloxwap`, configuration in `~/.bloxwap/config.json`, and the runner socket at `~/.bloxwap/run.sock`. Environment variables use the `BLOXWAP_` prefix. Never put secrets in command arguments, repository files, issue reports, or conversations. Read [custody limits](https://bloxwap.github.io/agent-cli/docs/custody/) and the [security model](https://bloxwap.github.io/agent-cli/docs/security/) before using a funded account.

## License

[MIT](https://github.com/bloxwap/agent-cli/blob/main/packages/agent-cli/LICENSE)
