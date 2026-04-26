# OSV Remediation Notes

Project: `deepl-mcp-server`
Date: 2026-04-26
Scanner: `osv-scanner 2.3.5` (osv-scalibr 0.4.5)
Result after remediation: **0 known vulnerabilities**.

## Baseline

Before remediation, OSV-Scanner reported vulnerable npm dependency chains rooted in direct dependencies:

- `@modelcontextprotocol/sdk@1.25.1`
- `axios@1.13.2`

Affected transitive packages included `hono`, `@hono/node-server`, `path-to-regexp`, `qs`, `ajv`, and `follow-redirects`.

## Remediation

Updated direct dependencies and regenerated `package-lock.json`:

| package | before | after |
| --- | --- | --- |
| `@modelcontextprotocol/sdk` | `^1.25.1` | `^1.29.0` |
| `axios` | `^1.13.2` | `^1.15.2` |
| `form-data` | not used | `^4.0.5` |

No `npm overrides` are required. The vulnerable transitive packages resolve to fixed versions through normal dependency resolution.

## Functional changes verified with live DeepL API

The project now exposes 24 MCP tools covering:

- Text translation, including `model_type`, billed-character reporting, context, style rules, translation memory, custom instructions, and HTML/XML tag handling
- DeepL Write rephrasing options
- v2 and v3 language metadata
- v3 multilingual glossaries
- Translation memory listing
- Style rule listing/create/get/update/delete
- Document upload/status/download translation
- DeepL Voice realtime session request/reconnect helpers
- API usage reporting

Live end-to-end testing was run with a Free DeepL key. Successful live checks included translation, batch translation, model/context translation, formality, HTML/XML tag handling, glossary create/use/delete, document upload/status/download, v3 language metadata, translation memory listing, style rule listing, and usage reporting.

Expected plan/feature limitations with the Free key:

- DeepL Write returned a Pro-plan requirement.
- Style-rule creation returned a quota/feature limitation.
- Voice session request returned a rate-limit/feature limitation.

No API key is stored in the repository. A repo search for the provided key string returned no matches.

## Verification commands and results

All run from the project root.

```bash
npm install --package-lock-only
npm run build
npm run test:live
git diff --check
osv-project-scan .
osv-scanner scan source --recursive . --format=json --verbosity=error
```

Results:

- `npm run build`: passed
- `npm run test:live`: passed, with expected Free-plan errors for restricted DeepL features
- `git diff --check`: passed
- `osv-project-scan .`: `Vulnerabilities: 0`, exit code `0`
- Raw OSV scan: `results: []`

## Remaining limitations

- `npm run test:live` requires `DEEPL_API_KEY` and consumes a small number of billable characters.
- Some DeepL API capabilities require a Pro plan or product access, so the live test records those as expected feature/plan errors when unavailable.
- Voice audio streaming is not implemented inside the MCP server; the server returns the DeepL WebSocket URL/session token for a client to stream audio directly.
