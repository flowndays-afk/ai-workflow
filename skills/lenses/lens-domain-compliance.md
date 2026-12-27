# Domain & Compliance Review Lens

> Mandatory checklist for R3/CRITICAL changes and single-vendor self-reviews. Inspect only the current diff and its direct impact.

1. **Domain & Locale Rules**: Verify compliance with project-specific conventions defined in the host repository rules and configuration (spelling, formatting, regulatory constraints, naming).
2. **User-Facing Copy & Localization Purity**: Keep UI text strictly in the active locale with no mixed languages, no leaked internal engineering terms (internal tokens, cache keys, table names, state-machine identifiers), and no false official-affiliation claims.
3. **Privacy & Ephemeral Data Handling**: Do not persist raw user media, sensitive documents, or PII beyond explicit user consent; redact personal data and credentials from logs, telemetry, and error payloads; never expose non-public secrets to client bundles.
4. **Policy & Quota Enforcement**: Keep optional high-risk or metered capabilities opt-in and default-off; enforce limits, permissions, and consent gates on the server side rather than trusting client state.
5. **UI & Accessibility Basics**: When UI changes are present, verify thumb-friendly touch targets, readable input sizing that avoids unwanted mobile zoom, and complete loading, empty, and error states.
6. **Non-Applicable Items**: Mark irrelevant items `N/A` explicitly without filler; any blocking violation requires `[REVIEW:FIX:N]`.
