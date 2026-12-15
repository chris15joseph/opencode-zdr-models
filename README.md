# opencode-zdr-models

[![npm](https://img.shields.io/npm/v/opencode-zdr-models)](https://www.npmjs.com/package/opencode-zdr-models)
[![CI](https://github.com/chris15joseph/opencode-zdr-models/actions/workflows/ci.yml/badge.svg)](https://github.com/chris15joseph/opencode-zdr-models/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/opencode-zdr-models)](LICENSE)

OpenCode 2 plugin that keeps only **0-day data-retention models** in `/models`.

It reads the published privacy tables for the `opencode` (Console) and
`opencode-go` catalogs, then removes every scoped model whose policy is not
`0 days`. Other providers pass through untouched.

Policies are modeled as the two published distinctions — **retaining your
data** and **training on your data** — and each has its own filter
(`hideRetaining`, default on; `hideTraining`, opt-in). When both filters are
selected, a model must pass both: the intersection, i.e. the smaller subset
of the two.

```text
/models
  ✗ GPT-6 Luna                  30 days
  ✗ Mistral Large 4             not ZDR
  ✗ Muse Spark 1.3 Contributor  trains on request data
  ✓ Kimi K3                     0 days
  ✓ GLM-5.3-Flash               0 days
  ✓ DeepSeek V4.1 Flash         0 days*
```

Removing a model from the list does not clear a default or session model that
was already selected. The plugin does not edit your config or session. Expired
ZDR claims are always removed, even when `showUnknown` is enabled.

## Install

```sh
opencode plugin add opencode-zdr-models
```

Install from Git instead of npm:

```sh
opencode plugin add github:chris15joseph/opencode-zdr-models
```

Or add it to `opencode.json(c)` yourself:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-zdr-models"]
}
```

Local checkout:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-zdr-models"]
}
```

A plugin directory under `.opencode/plugins/` also loads automatically. Do not
list the same plugin twice.

### Options

Use the object form to configure the plugin:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-zdr-models",
      "options": {
        "showUnknown": false,
        "hideRetaining": true,
        "hideTraining": false,
        "maxRetentionDays": 0,
        "refreshHours": 12,
        "providers": ["opencode", "opencode-go"],
        "verifiedZdr": [
          { "providerID": "opencode", "modelID": "mistral-large-4" }
        ]
      }
    }
  ]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `showUnknown` | `false` | Also show scoped models with no published policy. Never shows expired conditional zeros or stale snapshot zeros, and never widens `30d`, `not-zdr`, or `training`. |
| `hideRetaining` | `true` | **"Retaining your data" filter.** Hide scoped models that keep request data (anything not `0 days`, plus published training policies). Set to `false` to stop filtering on retention. |
| `hideTraining` | `false` | **"Training on your data" filter.** Hide scoped models published as training on request data, regardless of retention. Opt-in. |
| `maxRetentionDays` | `0` | Retention threshold (days) for the `hideRetaining` filter. `0` keeps the original zero-retention-only behavior; `30` also allows models whose published retention is 30 days. Only the 0-day and 30-day policies are recognized as durations: `not-zdr` (any other published duration such as 55 days, or an unpublished one) never passes at any threshold. |
| `refreshHours` | `12` | Cache TTL and refresh interval, clamped to `1..596` hours. |
| `providers` | `["opencode", "opencode-go"]` | Complete list of provider IDs to filter. Replaces the default list. |
| `verifiedZdr` | `[]` | Exact `{ providerID, modelID }` pairs covered by a confirmed ZDR/opt-out agreement. User attestation only; nothing verifies it against provider docs or your account. |

The two privacy distinctions are independent filters:

- `hideRetaining` filters on **retaining your data** (the retention axis),
  bounded by `maxRetentionDays` (default `0` — only `0 days`; set `30` to
  also allow published 30-day retention).
- `hideTraining` filters on **training on your data** (the training axis).
- When **both** are selected, a model must pass **both** filters — the
  intersection, i.e. the smaller subset of the two. With the defaults
  (`hideRetaining: true`, `hideTraining: false`) behavior is identical to
  previous releases; with neither selected no scoped model is filtered
  (expired ZDR claims are still never selectable).

Invalid option shapes produce one warning and fall back to the listed default.

## How it works

- Every policy carries **two independent distinctions** matching the
  published sources: **"retaining your data"** (the retention axis:
  `0 days` / `30 days` / not ZDR) and **"training on your data"** (the
  training axis: `true` / `false` / unstated). The Go models API's
  `go.zdr`/`go.training` flags, the docs' Model training column and privacy
  footnotes, and the Console training bullets populate them. The two
  `hideRetaining`/`hideTraining` options filter these axes independently and
  combine as an intersection (both selected = a model must pass both).
- The model transform is registered immediately with a bundled snapshot, before
  any storage or network work, so the first model list is already filtered.
- Go policies are fetched from the public
  [Go models API](https://opencode.ai/inference/go/v1/models), which publishes
  machine-readable `go.zdr`/`go.training` flags per model, plus the Go privacy
  table and its footnote bullets on the docs page (fetched for conditional
  footnotes, durations, and training statements). Console policies are fetched
  from the OpenCode Console privacy page. Data is cached for `refreshHours`.
  Cache entries older than 30 days are ignored.
- Go docs footnote training statements merge **worst-wins** over the API
  flags: when the API's `go.training` disagrees with a published docs claim
  (as it did for the Muse Spark Contributor models), the docs claim wins as
  `training: true`, so the training filter can never miss a documented
  trainer.
- The Console page publishes a catalog-wide baseline ("all models follow a
  zero-retention policy, with the following exceptions"). When the live page
  confirms that sentence, models without a published exception are zero and
  carry `training: false`; exceptions (free-model training/retention bullets and the
  OpenAI/Anthropic/Google/Mistral/xAI API families) override it.
- Each source is fetched independently. A failed or incomplete source keeps the
  last-known-good data for that provider. On Go, the API and the docs page
  complement each other: either alone still produces a complete result.
- If live data is unavailable, the bundled snapshot remains active. A snapshot
  `zero` is trusted for at most 30 days after capture. Once that window ends,
  the model is treated as expired and removed from selection until a live
  policy arrives; `showUnknown: true` does not re-enable it.
- Training dominates retention: a row marked `Yes`, `Yes*`, or opt-in training
  is hidden even when its retention cell says `0 days` (the retention filter
  never lists it, and `showUnknown` never widens it).
- Any published positive retention other than 0/30 days (7, 14, 55, 60...)
  is a known non-zero policy (`not-zdr`) and stays hidden even with
  `showUnknown`.
- Conditional `0 days*` policies are trusted only inside their published
  validity window. The Go catalog's DeepSeek entries are conditional through
  **2026-12-31**; an expired or unparseable window is expired and cannot be
  selected, even with `showUnknown: true`.
- The model list reloads only when the resolved policy set changes.

Snapshots were captured **2026-12-07** from
<https://opencode.ai/inference/go/v1/models>, <https://opencode.ai/docs/console/go#privacy>
and <https://opencode.ai/docs/console/models#privacy>.

## Provider scope

`providers` is a complete replacement list, not an extension. Only the Go
models API, the Go docs page, and the Console page are fetched, so adding
another provider without its own policy source makes its models `unknown`
(hidden by default).

Local providers (`ollama`, `lmstudio`, `llamacpp`, `vllm`, `mlx`, `localai`,
`jan`, `koboldcpp`, and common aliases) are left untouched when they are in
scope, because request data is assumed to stay on the machine. `local` and
`local-gateway` are deliberately not treated as local: they can point at remote
URLs.

Mistral is `not-zdr` by default. If you have a current, verified ZDR agreement,
attest the exact model with `verifiedZdr`; nothing is inferred from a docs link
or account state.

## Limitations

- This is a filter based on **published policy**, not a legal or technical
  guarantee. It cannot verify your region, account, provider subprocessors, or
  whether a provider changes its terms between refreshes.
- The plugin filters the model catalog only. It does not change routing inside
  a provider or inspect an already-running session.
- Model IDs and policy tables change. The snapshot is a fallback, not a
  substitute for live data.

## Development

Requires Node.js 20 or newer.

```sh
npm ci
npm run typecheck
npm test
```

The package exports raw TypeScript (`src/index.ts`); OpenCode 2.4.x transpiles
it at load. Plain Node cannot import the installed package from `node_modules`.

## License

MIT. See [LICENSE](LICENSE).
