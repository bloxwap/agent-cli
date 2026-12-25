Roadmap for **agent-cli**: thin, agent-native Hyperliquid trading CLI + SKILL.md.

Current architecture: hybrid custody (approveAgent once, bring-your-own EOA agent
key via local `env:`/`file:` reference, local trade-only envelope and risk
enforcement; Privy-managed agents were removed in 0.5.0), thin CLI, persistent
runner, paper trading mode, normalized errors. See [PROGRESS.md](../PROGRESS.md)
for the detailed current implementation status.

### Core CLI
- [x] #1 Scaffold TypeScript project: build, lint, test, CI
- [x] #4 CLI framework: JSON in / JSON out, global flags, exit codes
- [x] #5 Config file ~/.bloxwap/config.json with schema, migrations and `config` command
- [x] #7 Hyperliquid client wrapper around @bloxwap/hyperliquid

### Persistent Runner
- [x] #2 ADR: choose runner command interface (stdin JSON-RPC vs local HTTP vs Unix socket)
- [x] #26 `run` command: persistent runner process lifecycle
- [x] #27 Runner command interface (per ADR) and client routing
- [x] #28 Hyperliquid WebSocket subscriptions with reconnect
- [x] #29 JSON-line event stream and `events` command
- [x] #30 `logs` command
- [x] #31 Runner health, heartbeat and state reporting

### Error Handling
- [x] #3 Normalized error model and error code catalog
- [x] #8 Map Hyperliquid and Relay errors to normalized codes (Privy removed in 0.5.0)
- [x] #9 Nonce management and exclusive nonce locking (unused standalone retry helper removed)

### Security & Observability
- [x] #6 Structured logging (JSON lines, levels, redaction)
- [x] #21 Local pre-trade risk limit checks
- [x] #35 Audit trail: intent → decision → signature → fill
- [x] #36 Secret handling and master-key safety
- [ ] #39 Testnet end-to-end test suite (partial — offline/mocked harness complete; live credentialed nightly run and independent coding-agent session pending; see [PROGRESS.md](../PROGRESS.md))

### Wallet & Custody
- [x] #10 Privy server wallet + authorization key integration (superseded in 0.5.0; replaced by bring-your-own EOA agent keys)
- [x] #11 Privy wallet policies: trade-only, never withdraw (superseded in 0.5.0; replaced by local Agent-envelope check, dispatch allowlist, and Hyperliquid agent permissions)
- [x] #12 `init` command: bring-your-own agent key, one-time approveAgent
- [x] #32 Agent expiry detection and warnings
- [x] #33 `rotate` command: new agent key with zero-downtime handoff
- [x] #34 `revoke` command

### Funding
- [x] #13 Builder code / builder fee configuration
- [x] #14 Relay quote client for HyperCore deposit addresses
- [x] #15 USDC decimal conversion: 6 (EVM) vs 8 (HyperCore perps)
- [x] #16 Terminal QR rendering
- [x] #17 `fund` command: deposit address, QR, min deposit and fee transparency
- [x] #18 Resumable Relay deposit signature flow
- [x] #19 Deposit status tracking (`status` polling + DEPOSIT_PENDING)

### Trading Commands
- [x] #20 `status`, `balance`, `positions`, `orders` commands
- [x] #22 `order` command (limit, market/IOC, reduce-only, TP/SL)
- [x] #23 `cancel` command (by oid, cloid, coin, or all)
- [x] #24 `modify` command
- [x] #25 `leverage` command (cross/isolated)

### Skill & Docs
- [x] #37 SKILL.md for Claude Code / Codex (live agent validation tracked in #39)
- [x] #38 README, command reference and docs site

### Packaging
- [x] #40 Global install: npm i -g and Bun
- [x] #41 Release pipeline (changesets, npm publish, binaries, provenance)
- [x] #42 Distribute SKILL.md with the package
