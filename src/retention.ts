/**
 * Data-retention policy model for OpenCode Console and OpenCode Go models.
 *
 * LIVE DATA: `fetch.ts` downloads and parses the privacy tables from
 * https://opencode.ai/docs/console/go#privacy and
 * https://opencode.ai/docs/console/models#privacy. This module contains the
 * types, the pure resolution logic, and a bundled snapshot used only when live
 * data and the cache are unavailable.
 *
 * Policies are SCOPED BY PROVIDER. The OpenCode Console docs describe the
 * `opencode` provider; the Go docs describe `opencode-go`. Other providers are
 * untouched by default because there is no evidence that these policies apply
 * to them. See `DEFAULT_PROVIDERS`.
 *
 * Policies carry TWO independent distinctions, matching the published API
 * and docs:
 *
 * - "retaining your data"  -> the `retention` axis (`Retention` below): how
 *   long request data is kept.
 * - "training on your data" -> the `training` axis (`ScopedPolicy.training`,
 *   `ResolvedRetention.training`): whether request data trains the model.
 *
 * Retention statuses (the "retaining your data" axis):
 * - "zero"     data retention is 0 days (zero data retention). Model is listed.
 * - "30d"      requests are retained for 30 days. Model is hidden.
 * - "not-zdr"  the endpoint retains request data (for a published duration or
 *              under a provider policy). Model is hidden.
 * - "training" a training signal was published but retention was not stated
 *              separately (sources collapse a dominant training signal here,
 *              so a training model can never be mistaken for zero). Model is
 *              hidden by the retention filter.
 * - "unknown"  no published/usable policy found. Hidden by default (strict),
 *              configurable via `showUnknown`.
 *
 * The training axis is `true` (trains on your data), `false` (published
 * no-training), or `undefined` (unstated -> fails closed unless
 * `showUnknown`). The two filters (`hideRetaining`, `hideTraining`) are
 * combined as an intersection: with both selected a model must pass both.
 */

export type Retention = "zero" | "30d" | "not-zdr" | "training" | "unknown"

/** A policy bound to one provider/model pair. */
export interface ScopedPolicy {
  providerID: string
  modelID: string
  name: string
  retention: Retention
  /**
   * The "training on your data" axis, kept separate from retention:
   * `true` = published training signal, `false` = published no-training
   * signal, absent = unstated (fails closed when the training filter runs).
   */
  training?: boolean
  /** Human-readable justification quoting the source cells/bullet. */
  reason: string
  /** "live" or "snapshot". Used for freshness/diagnostic decisions. */
  source?: "live" | "snapshot"
  /** ISO timestamp/date after which a conditional zero policy is void. */
  validUntil?: string
  /** Extra published conditions (region, agreement, footnote text). */
  conditions?: string
  /**
   * Optional API-family wildcard. When set, `modelID` is "*" and the policy
   * applies to model IDs starting with `<family>-` (or equal to `<family>`).
   */
  family?: string
}

/** provider -> normalized model ID (or `family:<family>`) -> policy. */
export type PolicyMap = Map<string, Map<string, ScopedPolicy>>

export interface ResolvedRetention {
  retention: Retention
  /**
   * Resolved "training on your data" axis: `true`/`false` when a source (or
   * the catalog-wide baseline) published it, `undefined` when unstated.
   */
  training?: boolean
  reason: string
  /**
   * False when this provider is outside the configured scope (or is a local
   * provider). Unscoped models are always allowed through untouched.
   */
  scoped: boolean
  policy?: ScopedPolicy
  /**
   * True when the policy was a zero-retention claim that has expired or is
   * based on a stale bundled snapshot. Expired claims are never selectable,
   * even with `showUnknown`.
   */
  expired?: boolean
}

export interface ResolveOptions {
  /** Providers this plugin filters. Defaults to Console + Go. */
  providers?: readonly string[]
  /** User attestations that a specific provider/model has a ZDR agreement. */
  verifiedZdr?: readonly { providerID: string; modelID: string }[]
  /**
   * Per-provider catalog-wide baselines confirmed from live data (Console:
   * "all models follow a zero-retention policy, with the following
   * exceptions"). A scoped model without any published policy on a
   * baseline-true provider resolves to zero; otherwise it stays unknown.
   */
  baselines?: ReadonlyMap<string, boolean>
  /** Injectable clock for tests. */
  now?: number
}

export const DEFAULT_PROVIDERS: readonly string[] = ["opencode", "opencode-go"]

/** Bundled snapshot capture date (ISO). */
export const SNAPSHOT_CAPTURED_AT = "2026-12-07"

/**
 * Snapshot entries older than this are not trusted to permit a model. They
 * still hide models (the safe direction), but a stale `zero` becomes `unknown`.
 */
export const SNAPSHOT_MAX_AGE_DAYS = 30

/**
 * Explicit local-provider allowlist.
 *
 * Locality is an assumption about the endpoint, not a security guarantee: a
 * provider named `local` can point at a remote base URL. Only well-known local
 * runtimes are listed here, and the README documents the assumption. Aliases
 * with underscores/hyphens are included because provider IDs are user-defined.
 * Deliberately excluded: `local` and `local-gateway` are arbitrary names and
 * can be configured with a remote base URL.
 */
export const LOCAL_PROVIDERS = new Set([
  "ollama",
  "ollama-local",
  "ollama_local",
  "lmstudio",
  "lm-studio",
  "lm_studio",
  "llamacpp",
  "llama.cpp",
  "llama_cpp",
  "vllm",
  "mlx",
  "localai",
  "jan",
  "koboldcpp",
])

/**
 * Family rules applied when no explicit provider-scoped policy exists.
 *
 * These encode documented API-level exceptions only. Rules are provider
 * scoped so an OpenCode policy cannot leak to OpenRouter or a custom gateway.
 * `training` carries the "training on your data" axis where the published
 * terms state it (API-family and Mistral terms do not train; Muse contributor
 * endpoints and NVIDIA trial endpoints are published training exceptions).
 */
export const FAMILY_RULES: readonly {
  providers: readonly string[]
  pattern: RegExp
  retention: Retention
  training?: boolean
  reason: string
}[] = [
  {
    providers: ["opencode", "opencode-go"],
    pattern: /^gpt-/,
    retention: "30d",
    training: false,
    reason: "OpenAI APIs retain requests for 30 days (console/models#privacy, console/go#privacy)",
  },
  {
    providers: ["opencode", "opencode-go"],
    pattern: /^claude-/,
    retention: "30d",
    training: false,
    reason: "Anthropic APIs retain requests for 30 days (console/models#privacy, console/go#privacy)",
  },
  {
    providers: ["opencode", "opencode-go"],
    pattern: /^grok-/,
    retention: "30d",
    training: false,
    reason:
      "xAI requests retained 30 days (console/models#privacy xAI APIs bullet; console/go#privacy Grok rows)",
  },
  {
    providers: ["opencode", "opencode-go"],
    pattern: /^gemini-/,
    retention: "not-zdr",
    training: false,
    reason:
      "Google APIs retain requests up to 55 days for abuse monitoring (console/models#privacy Google APIs bullet; console/go#privacy Gemini 4 Argon row)",
  },
  {
    providers: ["opencode-go"],
    pattern: /^muse-/,
    retention: "not-zdr",
    training: true,
    reason: "Go privacy table: Muse contributor endpoints are Not ZDR and train on request data",
  },
  {
    providers: ["opencode"],
    pattern: /^mistral-/,
    retention: "not-zdr",
    training: false,
    reason:
      "Console privacy exception: Mistral inputs are not used for training, but data is retained under Mistral's Data Retention Policy; ZDR requires an opt-in/verified agreement",
  },
  {
    providers: ["opencode"],
    pattern: /^nemotron-/,
    retention: "not-zdr",
    training: true,
    reason: "Console privacy: NVIDIA free endpoints are trial-only and log use for security/product improvement",
  },
]

const RETENTION_RANK: Record<Retention, number> = {
  zero: 0,
  "30d": 1,
  "not-zdr": 2,
  training: 3,
  unknown: 4,
}

/** Return the more restrictive of two retention signals. */
export function worstRetention(...values: (Retention | undefined)[]): Retention | undefined {
  let worst: Retention | undefined
  for (const value of values) {
    if (!value) continue
    if (!worst || RETENTION_RANK[value] > RETENTION_RANK[worst]) worst = value
  }
  return worst
}

function normalizeID(id: string): string {
  return id.trim().toLowerCase()
}

function policyKey(policy: ScopedPolicy): string {
  return policy.family ? `family:${policy.family.toLowerCase()}` : normalizeID(policy.modelID)
}

function generatedSource(policy: ScopedPolicy): "live" | "snapshot" {
  return policy.source ?? (policy.reason.includes("snapshot") ? "snapshot" : "live")
}

/** Convert a list of policies into a provider-scoped lookup map. */
export function toPolicyMap(policies: readonly ScopedPolicy[]): PolicyMap {
  const map: PolicyMap = new Map()
  for (const input of policies) {
    const policy: ScopedPolicy = {
      ...input,
      providerID: normalizeID(input.providerID),
      modelID: input.family ? "*" : normalizeID(input.modelID),
      source: generatedSource(input),
    }
    const providerKey = policy.providerID
    let providerMap = map.get(providerKey)
    if (!providerMap) {
      providerMap = new Map()
      map.set(providerKey, providerMap)
    }
    const key = policyKey(policy)
    const existing = providerMap.get(key)
    // Conflicting duplicate rows fail closed: keep the worst signal on each
    // axis (retention severity, and `training: true` dominating).
    const retention = existing
      ? (worstRetention(existing.retention, policy.retention) ?? policy.retention)
      : policy.retention
    const training =
      existing?.training === true || policy.training === true
        ? true
        : (existing?.training ?? policy.training)
    if (!existing || retention !== existing.retention || training !== existing.training) {
      providerMap.set(key, { ...(existing ?? policy), ...policy, retention, training })
    }
  }
  return map
}

/** Build the bundled snapshot map (Console + Go kept separate). */
export function snapshotPolicyMap(): PolicyMap {
  return toPolicyMap([...CONSOLE_POLICIES, ...GO_POLICIES])
}

/** Whether the bundled snapshot is still within its freshness window. */
export function snapshotIsFresh(now = Date.now()): boolean {
  const captured = policyExpiry(SNAPSHOT_CAPTURED_AT)
  return Number.isFinite(captured) && now - captured <= SNAPSHOT_MAX_AGE_DAYS * 86_400_000
}

/**
 * Parse a policy validity value. Date-only values mean "valid through the end
 * of that day" (UTC), not "expires at 00:00 UTC"; the docs phrase these as
 * "valid through November 30".
 */
export function policyExpiry(value: string): number {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(`${value}T23:59:59.999Z`)
  return Date.parse(value)
}

function expired(policy: ScopedPolicy, now: number): boolean {
  if (!policy.validUntil) return false
  const until = policyExpiry(policy.validUntil)
  return !Number.isFinite(until) || until < now
}

/**
 * Resolve the "training on your data" axis for a stored policy: a collapsed
 * `training` retention (sources publish training without a separate retention
 * statement) is a training signal by definition and can never be overridden
 * by a stray `training: false`; otherwise the explicit flag wins.
 */
export function trainingSignal(policy: Pick<ScopedPolicy, "training" | "retention">): boolean | undefined {
  if (policy.retention === "training") return true
  return typeof policy.training === "boolean" ? policy.training : undefined
}

function staleSnapshotZero(policy: ScopedPolicy, now: number): boolean {
  return policy.source === "snapshot" && policy.retention === "zero" && !snapshotIsFresh(now)
}

function findPolicy(
  providerMap: ReadonlyMap<string, ScopedPolicy> | undefined,
  modelID: string,
) {
  if (!providerMap) return undefined
  const id = normalizeID(modelID)
  const exact = providerMap.get(id)
  if (exact) return exact
  for (const policy of providerMap.values()) {
    if (!policy.family) continue
    if (id === policy.family || id.startsWith(`${policy.family}-`)) return policy
  }
  return undefined
}

/**
 * Resolve the data-retention policy for one provider/model pair.
 *
 * Order:
 *   1. Provider scope: providers outside `options.providers` are untouched.
 *   2. Local providers are untouched (request data stays on the machine).
 *   3. User-attested `verifiedZdr` entries resolve to zero.
 *   4. Provider-scoped live/snapshot policy (exact, then API-family wildcard).
 *   5. Provider-scoped family rules.
 *   6. "unknown" (hidden unless `showUnknown`).
 */
export function resolveRetention(
  providerID: string,
  modelID: string,
  policies?: PolicyMap,
  options: ResolveOptions = {},
): ResolvedRetention {
  const provider = normalizeID(providerID)
  const providers = (options.providers ?? DEFAULT_PROVIDERS).map(normalizeID)
  if (!providers.includes(provider)) {
    return {
      retention: "unknown",
      scoped: false,
      reason: `provider "${providerID}" is not in the configured provider scope; left untouched`,
    }
  }
  if (LOCAL_PROVIDERS.has(provider)) {
    return {
      retention: "zero",
      scoped: false,
      reason: `local provider "${providerID}" is assumed to keep request data on this machine`,
    }
  }

  const verified = options.verifiedZdr?.find(
    (entry) =>
      normalizeID(entry.providerID) === provider && normalizeID(entry.modelID) === normalizeID(modelID),
  )
  if (verified) {
    return {
      retention: "zero",
      training: false,
      scoped: true,
      reason:
        "user-attested verified ZDR agreement (`verifiedZdr`); not auto-detected from provider or docs",
    }
  }

  const now = options.now ?? Date.now()
  const policySource = policies ?? SNAPSHOT_MAP
  const policy = findPolicy(policySource.get(provider), modelID)
  if (policy) {
    if (expired(policy, now)) {
      return {
        retention: "unknown",
        training: trainingSignal(policy),
        scoped: true,
        policy,
        expired: true,
        reason: `published policy expired${policy.validUntil ? ` on ${policy.validUntil}` : ""}: ${policy.reason}`,
      }
    }
    if (staleSnapshotZero(policy, now)) {
      return {
        retention: "unknown",
        training: trainingSignal(policy),
        scoped: true,
        policy,
        expired: true,
        reason: `bundled snapshot is older than ${SNAPSHOT_MAX_AGE_DAYS} days; refusing to reuse a stale zero: ${policy.reason}`,
      }
    }
    return {
      retention: policy.retention,
      training: trainingSignal(policy),
      scoped: true,
      policy,
      reason: policy.reason,
    }
  }

  const id = normalizeID(modelID)
  for (const rule of FAMILY_RULES) {
    if (!rule.providers.map(normalizeID).includes(provider)) continue
    if (rule.pattern.test(id)) {
      return {
        retention: rule.retention,
        training: rule.training,
        scoped: true,
        reason: rule.reason,
      }
    }
  }

  // A live-confirmed catalog-wide baseline (Console) means models without a
  // published exception are zero by the provider's own policy statement. The
  // baseline sentence also publishes the no-training half ("do not use your
  // data for model training, with the following exceptions").
  if (options.baselines?.get(provider) === true) {
    return {
      retention: "zero",
      training: false,
      scoped: true,
      reason:
        "published privacy baseline (live): all models follow a zero-retention policy with published exceptions, and no exception covers this model",
    }
  }

  return {
    retention: "unknown",
    scoped: true,
    reason: `no published retention policy for "${modelID}" on "${providerID}" (console/go#privacy)`,
  }
}

/** Filter selection for `isAllowed`: the two axes are combined as an intersection. */
export interface AllowOptions {
  /** Widen scoped models with no published policy (both axes treat unstated as unknown). */
  showUnknown: boolean
  /**
   * "Retaining your data" filter: hide models that keep request data
   * (`30d`, `not-zdr`, dominant training). Defaults to `true` — the
   * plugin's original zero-retention-only behavior.
   */
  hideRetaining?: boolean
  /**
   * "Training on your data" filter: hide models published as training on
   * request data. Defaults to `false` (opt-in).
   */
  hideTraining?: boolean
  /**
   * Retention threshold for the "retaining your data" filter, in days
   * (default 0 = the original zero-retention-only behavior). Only the
   * published 0-day and 30-day policies are recognized as durations: a
   * `not-zdr` policy (a non-0/30 duration such as 55 days, or an
   * unpublished one) can never be confirmed `<= maxRetentionDays` and stays
   * hidden at any threshold.
   */
  maxRetentionDays?: number
}

/**
 * Whether a model with this policy may appear in the model list.
 *
 * Each selected filter must pass (intersection = the smaller subset of the
 * two): `hideRetaining` checks the retention axis, `hideTraining` checks the
 * training axis, and with both selected a model must satisfy both. With
 * neither selected every in-scope model passes (expired claims are still
 * never selectable). `options` may be a bare boolean for `showUnknown`.
 */
export function isAllowed(policy: ResolvedRetention, options: boolean | AllowOptions): boolean {
  const opts: AllowOptions = typeof options === "boolean" ? { showUnknown: options } : options
  const showUnknown = opts.showUnknown === true
  const hideRetaining = opts.hideRetaining !== false
  const hideTraining = opts.hideTraining === true
  const maxRetentionDays =
    typeof opts.maxRetentionDays === "number" &&
    Number.isFinite(opts.maxRetentionDays) &&
    opts.maxRetentionDays >= 0
      ? opts.maxRetentionDays
      : 0

  // Only an explicit out-of-scope/local marker bypasses filtering.
  if (policy.scoped === false) return true
  // An expired ZDR claim is not "unknown": it must never be selectable, even
  // when the user opts into showing models without a published policy.
  if (policy.expired === true) return false

  const trains = trainingSignal(policy)

  // "Retaining your data" axis, bounded by the published retention threshold.
  if (hideRetaining) {
    // A 30-day policy only passes when the threshold allows it (default 0).
    if (policy.retention === "30d" && maxRetentionDays < 30) return false
    // `not-zdr` is a non-0/30 duration (e.g. 55 days) or an unpublished one:
    // it can never be confirmed <= the threshold, at any threshold value.
    if (policy.retention === "not-zdr") return false
    // A dominant training signal is a known policy, never an unknown one:
    // showUnknown never widens it (training dominates retention).
    if (policy.retention === "training") return false
    if (policy.retention === "unknown" && (!showUnknown || trains === true)) return false
  }

  // "Training on your data" axis.
  if (hideTraining) {
    if (trains === true) return false
    if (trains === undefined && !showUnknown) return false
  }

  return true
}

// ---------------------------------------------------------------------------
// Bundled snapshot
// ---------------------------------------------------------------------------

function consolePolicy(
  modelID: string,
  name: string,
  retention: Retention,
  reason: string,
  extra: Partial<ScopedPolicy> = {},
): ScopedPolicy {
  return {
    providerID: "opencode",
    modelID,
    name,
    retention,
    reason,
    source: "snapshot",
    ...extra,
  }
}

function goPolicy(
  modelID: string,
  name: string,
  retention: Retention,
  reason: string,
  extra: Partial<ScopedPolicy> = {},
): ScopedPolicy {
  return {
    providerID: "opencode-go",
    modelID,
    name,
    retention,
    reason,
    source: "snapshot",
    ...extra,
  }
}

const CONSOLE_CAPTURED = `snapshot ${SNAPSHOT_CAPTURED_AT} (console/models#privacy)`
const GO_CAPTURED = `snapshot ${SNAPSHOT_CAPTURED_AT} (console/go#privacy)`

/**
 * OpenCode Console snapshot.
 *
 * Console privacy baseline (re-verified 2026-12-07): "Our providers follow a
 * zero-retention policy and do not use your data for model training, with the
 * following exceptions:". The baseline is now resolved live (catalog-wide) and
 * this enumeration covers the docs endpoints table as an offline fallback.
 *
 * Excluded from the enumeration because a published family exception governs
 * them: `gpt-*`/`claude-*` (30 days), `gemini-*` (Google APIs, up to 55 days),
 * `mistral-*` (not ZDR by default), `grok-*` (xAI APIs, 30 days), and
 * `nemotron-*` (NVIDIA trial endpoints log use). An exact snapshot zero must
 * never shadow those family rules.
 */
export const CONSOLE_POLICIES: readonly ScopedPolicy[] = [
  // OpenAI / Anthropic API exceptions (enumerated per model; family rules
  // cover future IDs). Published as retention-only: no training exception.
  ...["gpt-6.2-astra","gpt-6.2-sol","gpt-6-astra","gpt-6-sol","gpt-6.1-sol","gpt-6-luna","gpt-5.6-sol","gpt-5.6-terra","gpt-5.6-luna","gpt-5.5","gpt-5.5-pro","gpt-5.4","gpt-5.4-pro","gpt-5.4-mini","gpt-5.4-nano","gpt-5.3-codex","gpt-5.3-codex-spark","gpt-5.2","gpt-5.2-codex","gpt-5.1","gpt-5.1-codex","gpt-5.1-codex-max","gpt-5.1-codex-mini","gpt-5","gpt-5-codex","gpt-5-nano"].map((id) =>
    consolePolicy(id, id, "30d", `OpenAI API exception, 30 days (${CONSOLE_CAPTURED})`, { training: false }),
  ),
  ...["claude-fable-5-2","claude-fable-5-1","claude-fable-5","claude-opus-5-5","claude-opus-5","claude-opus-4-8","claude-opus-4-7","claude-opus-4-6","claude-opus-4-5","claude-sonnet-5-5","claude-sonnet-5","claude-sonnet-4-6","claude-sonnet-4-5","claude-haiku-5-5","claude-haiku-4-5"].map((id) =>
    consolePolicy(id, id, "30d", `Anthropic API exception, 30 days (${CONSOLE_CAPTURED})`, { training: false }),
  ),

  // Free-model exceptions from the live bullets. Training exceptions carry
  // `training: true`; retention-only exceptions carry `training: false`.
  consolePolicy("big-pickle", "Big Pickle", "training", `Console free-model exception: collected data may be used to improve the model (${CONSOLE_CAPTURED})`, { training: true }),
  consolePolicy("tidepool-alpha-free", "Tidepool Alpha Free", "training", `Console free-model exception: collected data is retained and used to improve the model (${CONSOLE_CAPTURED})`, { training: true }),
  consolePolicy("seaglass-alpha-free", "Seaglass Alpha Free", "training", `Console free-model exception: collected data is retained and used to improve the model (${CONSOLE_CAPTURED})`, { training: true }),
  consolePolicy("iceman-free", "Iceman Free", "training", `Console free-model exception: collected data is retained and used to improve the model (${CONSOLE_CAPTURED})`, { training: true }),
  consolePolicy("flint-40b-free", "Flint 40B Free", "training", `Console free-model exception: training plus 30-day retention; training dominates (${CONSOLE_CAPTURED})`, { training: true }),
  consolePolicy("tinsel-alpha-free", "Tinsel Alpha Free", "30d", `Console free-model exception: not used for training, retained for 30 days (${CONSOLE_CAPTURED})`, { training: false }),
  consolePolicy("subq-savant-1.4-free", "SubQ Savant 1.4 Free", "not-zdr", `Console free-model exception: not used for training, but requests are retained and may be reviewed for misuse (${CONSOLE_CAPTURED})`, { training: false }),
  ...["nemotron-3.5-lightning-free","nemotron-3.5-super-vl-free"].map((id) =>
    consolePolicy(id, id, "not-zdr", `Console privacy exception: NVIDIA trial endpoint logs use for security and product improvement (${CONSOLE_CAPTURED})`, { training: true }),
  ),

  // Baseline-zero catalog models (docs endpoints table minus exceptions and
  // family-covered prefixes). The baseline publishes no-training too.
  ...["amazon-ergo-1.0","bge-m3","codestral-embed","cohere-embed-v5-fast","cohere-embed-v5-pro","deepseek-v4-pro","deepseek-v4.1-flash","deepseek-v4.1-flash-free","deepseek-v4.1-flash-ultra-fast","glm-5.3","glm-5.3-flash","hy4-flash-free","jev-1.13","jev-1.13-free","jev-1.14","kimi-k2.5","kimi-k2.6","kimi-k3","kimi-k3.1-pro","mimo-v2.6-flash-free","minimax-m2.5","minimax-m2.7","minimax-m3","muse-ember-1.0","muse-spark-1.2","muse-spark-1.3","muse-wonder-1.0","qwen3-embedding-8b","qwen3.5-plus","qwen3.6-plus","qwen3.8-flash","qwen3.8-max","text-embedding-3-large","text-embedding-3-small","voyage-4","voyage-code-4"].map((id) =>
    consolePolicy(id, id, "zero", `Console privacy baseline: zero retention, no training exception listed (${CONSOLE_CAPTURED})`, { training: false }),
  ),

  // Family-level Console exceptions, also usable when the catalog adds variants.
  consolePolicy("*", "OpenAI APIs", "30d", `Console privacy exception: OpenAI requests retained for 30 days (${CONSOLE_CAPTURED})`, { family: "gpt", training: false }),
  consolePolicy("*", "Anthropic APIs", "30d", `Console privacy exception: Anthropic requests retained for 30 days (${CONSOLE_CAPTURED})`, { family: "claude", training: false }),
  consolePolicy("*", "Mistral APIs", "not-zdr", `Console privacy exception: Mistral is not ZDR by default (${CONSOLE_CAPTURED})`, { family: "mistral", training: false }),
]

/**
 * OpenCode Go snapshot. Sources: the public models API (`go.zdr`/`go.training`
 * per model) and the docs privacy table. Models absent from both are treated
 * as unknown (fail closed), not as zero. The Go privacy table is exhaustive;
 * a complete live result replaces the snapshot entirely.
 */
export const GO_POLICIES: readonly ScopedPolicy[] = [
  ...["grok-4.7","gpt-6-luna","gpt-5.6-luna","claude-haiku-5-5"].map((id) =>
    goPolicy(id, id, "30d", `Go privacy table: 30 days (${GO_CAPTURED})`, { training: false }),
  ),
  // Beam retains 30 days AND trains: the two axes stay separate.
  goPolicy("beam-contributor", "beam-contributor", "30d", `Go privacy table: 30 days; published footnote grants permission to train on prompts and completions (${GO_CAPTURED})`, { training: true }),
  ...["glm-5.3-flash","glm-5.4","glm-5.3","kimi-k3.1-pro","kimi-k3","longcat-2.5","mimo-v2.6-pro","mimo-v2.6-flash","qwen4-max","qwen3.8-max","qwen3.8-flash","qwen3.7-plus","minimax-m4","minimax-m3.1-flash","minimax-m3","hy4","hy4-flash","step-5","jev-1.14"].map((id) =>
    goPolicy(id, id, "zero", `Go privacy table and models API: 0 days, no training (${GO_CAPTURED})`, { training: false }),
  ),
  goPolicy("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "zero", `Go privacy table: 0 days*; footnote requires the Global region and a current ZDR agreement valid through December 31, 2026 (${GO_CAPTURED})`, { training: false, validUntil: "2026-12-31", conditions: "Global region; ZDR agreement renewed monthly" }),
  goPolicy("deepseek-v4-pro", "DeepSeek V4 Pro", "zero", `Go privacy table: 0 days*; footnote requires the Global region and a current ZDR agreement valid through December 31, 2026 (${GO_CAPTURED})`, { training: false, validUntil: "2026-12-31", conditions: "Global region; ZDR agreement renewed monthly" }),
  ...["muse-spark-1.3-contributor","muse-spark-1.2-contributor","iceman-contributor-free"].map((id) =>
    goPolicy(id, id, "not-zdr", `Go privacy table: Not ZDR; trains on request data (${GO_CAPTURED})`, { training: true }),
  ),
  goPolicy("subq-savant-1.4-free", "SubQ Savant 1.4 Free", "not-zdr", `Go privacy table: Not ZDR; requests are retained and may be reviewed for misuse (${GO_CAPTURED})`, { training: false }),
  goPolicy("gemini-4-argon", "Gemini 4 Argon", "not-zdr", `Go privacy table: retained up to 55 days for abuse monitoring (${GO_CAPTURED})`, { training: false }),
]

/** Snapshot lookup used when callers do not pass an explicit policy map. */
const SNAPSHOT_MAP = snapshotPolicyMap()
