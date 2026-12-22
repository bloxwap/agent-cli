# Security and threat model

State is always `~/.bloxwap`, directory 0700, config/logs/events/audit 0600.
User-provided EOA agent keys use `eoaKeyRef` environment or mode-0600 file
references; config stores only the reference and public address.
The CLI does not import master keys, seeds or mnemonic phrases. Every user owns
their settings and EOA agent key and runs the CLI/runner locally or on
infrastructure they control. Agent keys remain in the user's environment or
private local files; Bloxwap never receives or stores them and bundles no wallet
or credentials. The agent is always separate from the external master wallet.
Local typed-data checks apply to every agent signature; there is no remote
signing policy.
External master-wallet signatures are accepted only as 65-byte signatures.
Every CLI and RPC input is scanned before schema parsing so unknown fields cannot
smuggle key material. Hex 32-byte secrets and BIP39-like phrases are refused.

Trust boundaries: external master wallet → one-time Hyperliquid agent approval →
user-owned EOA agent key → user-controlled local signing runner.
Read `custody.md` for the hash preimage limitation of the envelope check. Anyone
controlling this OS user can use local signing credentials and change limits. Socket/file modes exclude other users,
not same-user malware or root. Runner JSON-RPC requires per-session HMAC mutual
authentication bound to the mode-0600 `runner.pid` secret and uses unguessable
per-session named pipes on Windows. Use `--direct` (or `BLOXWAP_DIRECT=1`) to
bypass runner IPC completely. On Windows, runner startup fails closed unless
`BLOXWAP_ALLOW_WINDOWS_PIPE=1` is explicitly set on a trusted single-user host.
See root `SECURITY.md` for vulnerability reporting and disclosure policy.

Logs and error envelopes recursively scrub sensitive fields, long hex values,
Bearer tokens and known secret environment values. Signature hashes, never raw
signatures, appear in the audit chain. A hash chain detects edits inside a retained
journal; it cannot detect deletion of the entire journal without an external
checkpoint. Back up checkpoints separately for stronger evidence.

Never put secrets in command args, repository files or issue reports. Environment
references avoid plaintext config but do not protect against privileged process
inspection. Revoke and rotate after suspected compromise. Unit tests use service
mocks; real signing tests require explicit testnet/sandbox environment gates.
