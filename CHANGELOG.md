# Changelog

All notable changes to `opencode-zdr-models` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-07

Restore Go-catalog filtering after the OpenCode docs redesign, and make the
Console baseline live instead of snapshot-bound.

### Fixed

- **Go catalog filtered nothing live since the docs redesign.** The docs
  redesign removed the "Model | Model ID" endpoints table from
  `docs/console/go`, so the privacy table's display names could no longer be
  mapped to model IDs and every Go policy parse came back empty. With the
  bundled snapshot past its 30-day trust window, every `opencode-go` model
  was hidden. The plugin now uses the public, unauthenticated
  [Go models API](https://opencode.ai/inference/go/v1/models) as the primary
  Go source: it publishes machine-readable `go.zdr`/`go.training` flags per
  model ID. The docs privacy table is still fetched and merged on top (worst
  signal wins), so published conditional windows — e.g. the DeepSeek footnote,
  now valid through **December 31, 2026** — can only restrict, never widen,
  the API classification. The API's display names also seed the docs-table
  name→ID map, including revision-suffixed names ("DeepSeek V4.1 Flash" ↔
  "DeepSeek V4.1 Flash 1017"); prefix matching is restricted to purely
  numeric extensions so distinct models can never alias each other.
- **Console baseline-zero models no longer depend on monthly snapshot
  releases.** The live Console page publishes a catalog-wide baseline
  ("all models follow a zero-retention policy, with the following
  exceptions"), but the live pipeline previously parsed only the exception
  bullets, so baseline models could never be re-verified live and went dark
  whenever the bundled snapshot aged out. The baseline sentence is now parsed
  live: when it is present (and not negated), scoped models without a
  published exception resolve to zero; absent or unparseable baselines fail
  closed to `unknown`. The snapshot cache version is bumped to 3 (old caches
  are ignored) and the baseline participates in the reload fingerprint.
- **Published non-zero retention durations are classified, not guessed.** Any
  documented positive retention other than 0/30 days (7, 14, 55, 60...) now
  resolves to `not-zdr` instead of `unknown`, so such models stay hidden even
  with `showUnknown: true`.
- **New API-family exceptions parsed and rule-backed.** The redesigned
  Console page adds Google APIs (up to 55 days of abuse-monitoring retention)
  and xAI APIs (30 days) bullets; `gemini-*` and `grok-*` are covered on both
  providers. This is a behavior change: Console Grok and Gemini models were
  previously snapshot-zero and are now hidden, matching the current
  published policy.
- **Bundled snapshot refreshed (2026-12-07)** from the models API and both
  pages: adds GLM-5.4, Qwen4 Max, MiniMax M4, Hy4/Hy4 flash, Step 5, LongCat
  2.5, Jev 1.14, SubQ Savant 1.4 Free, Beam Contributor; removes models no
  longer published (Kimi K2.x, MiMo V2.5, MiniMax M2.x, Hy3, LongCat 2.0,
  Step 5 Preview); Gemini 4 Argon is now `not-zdr` (55 days); the free-model
  exception list is re-synced (Tinsel/Tidepool/Seaglass Alpha Free, Iceman
  Free, SubQ Savant 1.4 Free; Pulse Alpha Free and Beam Free are no longer
  exceptions and fall back to the live catalog-wide baseline).
- Housekeeping: fixtures re-captured from the redesigned pages plus the
  models API, `@opencode/plugin` pin bumped to 2.4.5 (API surface unchanged).

## [1.0.0] - 2026-11-07

Initial public release. Published to npm as `opencode-zdr-models@1.0.0`.

### Added

- Provider-scoped retention policies for `opencode` (Console) and
  `opencode-go`; other providers are left untouched by default.
- Optional `verifiedZdr` user attestation for models where the user has a
  confirmed zero-retention/opt-out agreement.
- Bundled Console and Go snapshots with separate policy tables and snapshot
  age/footnote handling.
- CI matrix on Node 20, 22, 24, and 26 with `npm ci`, typecheck, unit tests,
  `npm pack --dry-run`, and a packed-install smoke job.
- MIT `LICENSE` (2026), `CHANGELOG.md`, `RELEASE.md`, fixture provenance, and
  package metadata (`repository`, `author`, `homepage`, `bugs`,
  `publishConfig`, `keywords`).
- Pinned `@opencode/plugin@2.2.5`, committed `package-lock.json`, and
  `engines.node >= 20`.

### Fixed

- Mistral defaults to `not-zdr`; it is hidden unless the user explicitly
  attests to a verified ZDR arrangement.
- Training now dominates retention: `training=Yes`, `Yes*`, and opt-in variants
  hide the model even when the retention cell says `0 days`.
- Live policy data is authoritative per model ID: an unclassified live row
  becomes `unknown` instead of falling back to a stale snapshot `zero`.
- Expired conditional zeros and stale snapshot zeros are marked expired and
  removed from selection, even when `showUnknown: true`.
- Negated retention text (`not zero`, `non-zero`, `does not offer zero`) no
  longer resolves to `zero`.
- The model transform is registered before network/storage work; storage and
  cache failures cannot leave the model list unfiltered.
- Corrupt or empty cached policies are rejected without discarding valid data;
  a partial docs-page failure keeps the successful page.
- Parser hardening for nested tables, row/column spans, entities, duplicate
  names, multi-value cells, section boundaries, and `Yes*` training cells.
- Package release hygiene: exact dependency pin, lockfile, strict typecheck
  config, LICENSE, CI, audit documentation, and fixture provenance.
- README refresh/caching, provider-scope, Mistral, and install claims are
  aligned with the actual behavior.
- Policy pages use the canonical `/docs/...` URLs; the old `/v2/docs/...`
  paths now redirect.

### Security

- `npm audit --omit=dev` reports 24 moderate advisories in the transitive
  `@opencode/plugin@2.2.5` install tree (publishing/sigstore/glob/minimatch
  paths). They are documented as host-provided runtime risk in `RELEASE.md`
  and are **not** claimed as fixed.
