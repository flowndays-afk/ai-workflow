# `@ai-workflow/handshake` (`packages/handshake`)

Versioned v1 handshake signal codec with legacy interoperability (`ai-workflow.handshake-signal`).

- **Module version**: `1.0.0`
- **Contract version**: `1.0.0` (`packages/contracts/index.mjs`)
- **Dependencies**: `packages/contracts` only (zero external runtime dependencies, zero network/subprocess/write calls)
- **Layouts**:
  - Local source: `packages/handshake/index.mjs` (sibling `packages/contracts/index.mjs`)
  - Vendored host: `scripts/collab/handshake/index.mjs` (sibling `scripts/collab/contracts/index.mjs`)

## Public API

- `decodeSignalCommit(commit, options)` — strictly parses a commit subject and body into a validated, frozen v1 `HandshakeSignal` plus metadata.
- `decodeBranchSignal(commits, options)` — finds the latest non-noise signal commit (skipping `[HEARTBEAT]`/`[PING]`), keeping `[BUILD:MINOR_FIX]` distinct from `[REVIEW:PASS]`.
- `validateSignalSequence(commits, options)` — verifies round monotonicity, unique `READY` rounds, `FIX`/`PASS` reference consistency, and amendment staleness.
- `parseSignalSubject(subject, options)` — parses canonical commit subjects while rejecting control characters, leading whitespace, unknown tags, and malformed rounds.
- `parseSignalHeaders(body, options)` — strictly parses standalone uppercase protocol headers and rejects duplicate, malformed, indented/quoted, or fenced forged markers.
- `parsePassBindingBody(body, options)` — extracts `READY`, `BASE`, and `REVIEWER` bindings for trusted `core/handshake.sh` merge gates.
- `parseVerdictDirectives(body, options)` — strictly validates `MERGE` and `DEPLOY` directive lines (closing `[7-N5]`).
- `encodeSignalSubject(signal)` / `encodeSignalCommit(signal, options)` — encodes a validated v1 signal into canonical legacy-compatible commit text and round-trip verifies the output.
- `isNoiseSignalSubject(subject)` — identifies `[HEARTBEAT]` and `[PING]` commits.

## `[7-N1]` Option B Semantics

- `PASS` strictly requires all 5 binding headers (`READY`, `BASE`, `REVIEWER`, `MERGE`, `DEPLOY`).
- `FIX` and standalone `MINOR_FIX` accept either **all 5 absent** or **all 5 present and valid**. Partial or malformed bindings fail closed (`INVALID_BINDING`, `INVALID_OID`, `INVALID_FORMAT`, `INVALID_STATUS`).
- Missing bindings can never authorize a merge.

## Security Invariant

`core/handshake.sh` never trusts candidate copies of this module or caller-supplied override paths. During merge verification, it extracts `handshake/index.mjs` and its sibling `contracts/index.mjs` from the exact same layout on the trusted base commit (`BASE_SHA`) with `GIT_NO_REPLACE_OBJECTS=1` into a private `0700` temp directory.

## Verification

```sh
node --test tests/signal-codec.test.mjs
npm run verify
```
