# Test fixture provenance

These fixtures are repository-only test inputs. They are excluded from the npm
package by the `files` allowlist in `package.json`.

| File | Source URL | Captured (UTC) | Used by |
| --- | --- | --- | --- |
| `console-go.html` | https://opencode.ai/docs/console/go | 2026-12-07 | `test/parser.test.ts`, `test/retention.test.ts` |
| `console-models.html` | https://opencode.ai/docs/console/models | 2026-12-07 | `test/parser.test.ts`, `test/retention.test.ts` |
| `go-models-api.json` | https://opencode.ai/inference/go/v1/models | 2026-12-07 | `test/parser.test.ts`, `test/retention.test.ts` |
| `expired-footnote.html` | Derived from the docs Go page (synthetic expired ZDR footnote) | 2026-11-02 | `test/parser.test.ts` |

Notes:

- The 2026-12-07 Go capture reflects the docs redesign: the privacy table is
  now "Model / Data retention" (no "Model training" column) and the
  "Model | Model ID" endpoints table is gone — per-model IDs moved to the
  Console app and the public `go/v1/models` API, which publishes
  `go.zdr`/`go.training` per model and is captured as `go-models-api.json`.
- The 2026-12-07 Console capture adds the Google APIs (55 days) and xAI APIs
  (30 days) exception bullets and the refreshed free-model lineup; the
  DeepSeek footnote's ZDR agreement is valid through December 31, 2026.
- `expired-footnote.html` is a deliberately altered copy used to prove that an
  expired conditional `0 days*` policy fails closed. It is not a live capture.
- The fixtures are public OpenCode documentation HTML and the unauthenticated
  models API JSON only. They contain no API keys, account data, or other
  secrets. Do not add captured pages that include credentials or private
  account information.
- Refresh a fixture only from the URLs above and update the capture date in the
  same commit. Do not hand-edit the live captures: parser tests should fail when
  the published structure changes, prompting a deliberate parser/snapshot
  review.

Host baseline: OpenCode 2.4.5 / `@opencode/plugin` 2.4.5.

## Re-capturing

```sh
curl -fsSL https://opencode.ai/docs/console/go \
  -o test/fixtures/console-go.html
curl -fsSL https://opencode.ai/docs/console/models \
  -o test/fixtures/console-models.html
curl -fsSL https://opencode.ai/inference/go/v1/models \
  -o test/fixtures/go-models-api.json
npm test
```

Record the new capture date above. If a page layout change causes test
failures, update the parser expectations in `test/parser.test.ts` and
`test/retention.test.ts` together with the fixture so the provenance stays
traceable.
