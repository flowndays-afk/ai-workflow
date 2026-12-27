# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |
| `< 0.1.0` | No |

## Reporting a Vulnerability

Please **do not** open a public GitHub Issue for security vulnerabilities (such as trusted-ref bypasses, symlink traversal, protected-path escapes, CI sandbox escapes, or credential leaks).

Instead, report vulnerabilities privately through **GitHub Security Advisories** on this repository (`Security` tab -> `Report a vulnerability`).

Include:
- A concise description of the issue and potential impact
- Affected commit SHA or release tag
- Minimal reproduction steps (using a temporary local fixture repo if applicable)
- Any suggested fix or mitigation

## Scope & Known Limitations

- `ai-workflow` enforces policy checks strictly against the trusted default branch ref (`origin/<default>`), executes local CI gates in a scrubbed environment (`env -i` with temporary empty `HOME`), and rejects symlinks/gitlinks in managed paths.
- When multiple AI clients operate under a single shared GitHub account, GitHub metadata cannot cryptographically verify which human or agent submitted a quoted authorization (`--quote`). Such quotes serve as an audit trail only and never override Red Line 1 protected-path controls.
- See [`docs/security-model.md`](docs/security-model.md) for the full threat model and trust boundaries.

## Response Expectations

Reports are acknowledged as promptly as possible, with a goal of confirming scope and outlining a remediation plan within 7 days.
