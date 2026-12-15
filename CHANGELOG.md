# Changelog

All notable changes to `opencode-zdr-models` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.1] - 2026-12-14

### Added

- **`maxRetentionDays` option (default `0`)** — retention threshold in days
  for the `hideRetaining` filter. `0` keeps the original
  zero-retention-only behavior; `30` also allows models whose published
  retention is 30 days. Only the published 0-day and 30-day policies are
  recognized as durations: `not-zdr` (any other published duration such as
  Google's 55 days, or an unpublished one) can never be confirmed within the
  threshold and stays hidden at any value. Invalid values warn and fall
  back to `0`.

### Changed

- **Go docs durations refine the API's coarse `zdr` flag.** When the API
  says a model retains data (`zdr: false`, duration unstated) and the Go
  docs privacy row publishes exactly `30 days`, the merged classification
  is now `30d` — both sides agree the data is retained, so the published
  duration is precision, not widening. This is what `maxRetentionDays`
  evaluates, so the 30-day OpenAI/Anthropic/xAI models classify the same
  way on both providers. A docs `0 days` claim against an API non-zero
  signal still never survives (worst wins), and training still dominates.

### Security

- **`@opencode/plugin` force-bumped `2.4.5` → `2.5.1`** via
  `npm audit fix --force` (the plain fix changed nothing): all 3 critical
  advisories (`cross-spawn` Windows command/argument injection) and the
  dependent high/moderate paths are cleared — 17 vulnerabilities
  (13 moderate, 1 high, 3 critical) → 16 (15 moderate, 1 high), all
  upstream "No fix available" (`glob`/`minimatch`/`tar` in the transitive
  pacote/npm install stack, host-provided and never exercised by this
  plugin). Functionality on the new pin verified by the full test matrix and
  a live fetch/resolve smoke; the CI pack smoke pin check now tracks
  `2.5.1`. Details in `RELEASE.md`.

## [1.2.0] - 2026-12-14

Model policies now carry the two published privacy distinctions as separate
axes, with an opt-in filter for the training axis.

### Added

- **Two-axis policy format.** Every policy records *"retaining your data"*
  (the existing retention axis) and *"training on your data"* (the new
  `training` field: `true`, `false`, or unstated) separately, matching the Go
  models API's `go.zdr`/`go.training` flags, the docs' Model training column
  and privacy footnotes, and the Console training bullets. `true`/`false`
  travel through the cache, the resolution result, and the reload
  fingerprint.
- **`hideTraining` option (opt-in, default `false`)** — hide scoped models
  published as training on request data, independent of retention. Unstated
  training fails closed unless `showUnknown` is enabled, and a published
  training signal is never widened by `showUnknown`.
- **`hideRetaining` option (default `true`)** — the existing
  zero-retention-only behavior as an explicit toggle. The two filters
  combine as an intersection: with both selected a model must pass both (the
  smaller subset of the two); with neither selected no scoped model is
  filtered (expired ZDR claims remain never selectable). The defaults
  reproduce previous behavior exactly.
- The Console catalog-wide baseline now also publishes its no-training half:
  exception-free policies and API-family bullets inherit `training: false`.
  `verifiedZdr` attestations carry `training: false`; NVIDIA trial endpoints
  carry `training: true`.

### Fixed

- **Go docs footnote training statements merge worst-wins over the API
  flags.** The Go API's `go.training` flag disagrees with the published docs
  for the Muse Spark Contributor models (flagged upstream in
  anomalyco/opencode#70857): the API reports `false` while the docs
  footnotes still grant permission to train. The footnote statements are now
  parsed and a published `true` always dominates, so the training filter can
  never miss a documented trainer.
- Snapshot cache version bumped to 4: caches written without the training
  axis are ignored and refetched instead of failing closed until the next
  refresh.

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
