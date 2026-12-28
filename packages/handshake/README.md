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
- `decodeBranchSignal(commits, options)` — finds the latest meaningful signal in protocol namespaces (`BUILD:`, `REVIEW:`, `SYNC:`, `STACK:`), skipping liveness noise (`[HEARTBEAT]`, `[PING]`, `[SYNC:HEARTBEAT*]`, `[SYNC:PING*]`) and ordinary commits (including bracketed scopes such as `[docs] tidy`). `[STACK:SYNC]` stops traversal and returns `{ signal: null, meta: { kind: 'STACK_SYNC', authorizesMerge: false, ... } }`. Keeps `[BUILD:MINOR_FIX]` distinct from `[REVIEW:PASS]` with `passBindingValid: false`.
- `validateSignalSequence(commits, options)` — verifies round monotonicity, unique `READY` rounds, `FIX`/`PASS` reference consistency, direct-parent reviewability (cleared by `FIX`, `ESCALATE`, `ABORT`, `PASS`, `MINOR_FIX`, `STACK:SYNC`, `SYNC:PROPOSE|DECIDE|TALK`, or non-noise implementation commits; preserved by noise/liveness commits), and that the `READY` named by `PASS` comes strictly after `amendHeadSha`.
- `parseSignalSubject(subject, options)` — parses canonical commit subjects while rejecting control characters, leading whitespace, unknown tags, and malformed rounds.
- `parseSignalHeaders(body, options)` — strictly parses standalone uppercase protocol headers using CommonMark fence rules (max 3 leading spaces, no info string on closer, backtick info strings cannot contain backticks) and rejects duplicate, malformed, indented/quoted, or fenced forged markers. Supports `--agents-re` / `allowedAgentsRegexEscaped` for regex-escaped `agents.allowed` values.
- `parsePassBindingBody(body, options)` — extracts `READY`, `BASE`, and `REVIEWER` bindings for trusted `core/handshake.sh` merge gates.
- `parseVerdictDirectives(body, options)` — strictly validates `MERGE` and `DEPLOY` directive lines (closing `[7-N5]`). Supports `allowedAgents` / `allowedAgentsRegexEscaped` (`--agents` / `--agents-re`).
- `encodeSignalSubject(signal)` / `encodeSignalCommit(signal, options)` — encodes a validated v1 signal into canonical legacy-compatible commit text and round-trip verifies the output.
- `isNoiseSignalSubject(subject)` — identifies `[HEARTBEAT]`, `[PING]`, `[SYNC:HEARTBEAT*]`, and `[SYNC:PING*]` liveness commits.

## `[7-N1]` Option B Semantics & Forgery Guards

- `PASS` strictly requires all 5 binding headers (`READY`, `BASE`, `REVIEWER`, `MERGE`, `DEPLOY`).
- `FIX` and bare standalone `MINOR_FIX` accept either **all 5 absent** or (for `FIX`, and for `MINOR_FIX` sitting directly on a matching parent `PASS`) **all 5 present and valid**. Partial or malformed bindings fail closed (`INVALID_BINDING`, `INVALID_OID`, `INVALID_FORMAT`, `INVALID_STATUS`).
- `BUILD:MINOR_FIX` carrying reviewer bindings without a direct parent `REVIEW:PASS` fails closed with `FORGED_MARKER`, as do `BUILD:READY:*`, `BUILD:ABORT`, and `SYNC:*:BUILDER` commits carrying `READY:`, `REVIEWER:`, or `MERGE: squash`.
- `meta.passBindingValid` is `true` only for `REVIEW:PASS`, never for non-`PASS` kinds. Missing bindings can never authorize a merge.
- Consumers must read `MINOR_FIX_ALLOWED` and `SELF_REVIEW` strictly from the parent `REVIEW:PASS`, never from Builder `BUILD:MINOR_FIX` commits (`meta.minorFixAllowed` / `meta.selfReview` on Builder commits grant no authority).

## Operational Notes

- Pass **branch-range commits** (not squashed multi-PR commits on `main`, which legitimately contain concatenated header blocks) to `decodeBranchSignal` and `validateSignalSequence`.
- Avoid wrapped or indented prose lines starting with uppercase `READY:`, `BASE:`, `REVIEWER:`, `MERGE:`, or `DEPLOY:` in verdict bodies, and use single-space `SELF_REVIEW: true` formatting so strict validation passes cleanly.
- `parseSignalHeaders`, `parsePassBindingBody`, and `parseVerdictDirectives` accept any configured reviewer name supplied via `allowedAgents` / `--agents-re` (including uppercase or dotted names such as `Gemini` or `gpt-5.1`). `decodeSignalCommit`, `decodeBranchSignal`, and `validateSignalSequence` still validate against the v1 contract actor pattern (`/^[a-z0-9][a-z0-9_-]{0,63}$/`), so they reject uppercase or dotted actor names even when listed in `allowedAgents`. No merge path uses those three functions today.

## Security Invariant

`core/handshake.sh` never trusts candidate copies of this module or caller-supplied override paths. During merge verification, it extracts `handshake/index.mjs` and its sibling `contracts/index.mjs` from the exact same layout on the trusted base commit (`BASE_SHA`) with `GIT_NO_REPLACE_OBJECTS=1` into a private `0700` temp directory, and fails closed if either file is missing, non-regular, or tampered.

## Verification

```sh
node --test tests/signal-codec.test.mjs
npm run verify
```
