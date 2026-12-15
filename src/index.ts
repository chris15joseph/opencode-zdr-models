/**
 * opencode-zdr-models
 *
 * Filters the model list shown by `/models` (and available to sessions) so that
 * only models whose published data-retention policy is 0 days remain.
 *
 * Policies are fetched LIVE from the OpenCode documentation and cached:
 *
 *   https://opencode.ai/docs/console/go#privacy
 *   https://opencode.ai/docs/console/models#privacy
 *
 * Startup is fail-safe and non-blocking:
 *   1. The model transform is registered immediately with the bundled snapshot.
 *   2. Cached data is applied in the background (and the list reloaded if it
 *      changes the allow-list).
 *   3. Stale/missing cache triggers a background fetch; fresh data reloads the
 *      list when it lands. Storage/network errors never remove the filter.
 *
 * Options (set in opencode.jsonc under `plugins`):
 *   - showUnknown: boolean   also list scoped models with no published policy
 *                            (default false — strict: unknown is not "0 days")
 *   - hideRetaining: boolean "retaining your data" filter: hide models that
 *                            keep request data (default true — the original
 *                            zero-retention-only behavior)
 *   - hideTraining: boolean  "training on your data" filter: hide models that
 *                            train on request data (default false, opt-in)
 *   - maxRetentionDays: number  retention threshold in days for the
 *                            "retaining your data" filter (default 0 — only
 *                            0-day models; 30 also allows published 30-day
 *                            policies; `not-zdr`/unpublished durations never
 *                            pass at any threshold)
 *   - refreshHours: number   cache TTL / refresh interval (default 12,
 *                            clamped to 1..596 hours)
 *   - providers: string[]    providers to filter (default
 *                            ["opencode", "opencode-go"]); other providers are
 *                            left untouched
 *   - verifiedZdr: {providerID, modelID}[]  user attestations for a confirmed
 *                            Mistral/other ZDR agreement. Never auto-detected.
 *
 * The two filters combine as an intersection: with both selected a model must
 * pass both (the smaller subset of the two), and with neither selected every
 * in-scope model is listed (expired ZDR claims are still never selectable).
 */

import { Plugin } from "@opencode/plugin"
import { fetchRetentionPolicies, type ProviderFetchResult } from "./fetch.ts"
import {
  DEFAULT_PROVIDERS,
  isAllowed,
  resolveRetention,
  snapshotPolicyMap,
  toPolicyMap,
  type PolicyMap,
  type ResolveOptions,
  type Retention,
  type ScopedPolicy,
} from "./retention.ts"

export const CACHE_KEY = "policies/v2"
export const CACHE_VERSION = 4
export const CACHE_MAX_AGE_MS = 30 * 86_400_000
export const MIN_REFRESH_HOURS = 1
export const MAX_REFRESH_HOURS = 596

interface Options {
  showUnknown?: boolean
  hideRetaining?: boolean
  hideTraining?: boolean
  maxRetentionDays?: number
  refreshHours?: number
  providers?: string[]
  verifiedZdr?: { providerID: string; modelID: string }[]
}

export interface ValidatedOptions {
  showUnknown: boolean
  hideRetaining: boolean
  hideTraining: boolean
  maxRetentionDays: number
  refreshHours: number
  providers: string[]
  verifiedZdr: { providerID: string; modelID: string }[]
}

interface CachedProvider {
  providerID: string
  policies: ScopedPolicy[]
  source: string
  fetchedAt: string
  complete: boolean
  /** Console only: live-confirmed catalog-wide zero-retention baseline. */
  baselineZero?: boolean
}

interface CachedPayload {
  version: number
  providers: Record<string, CachedProvider>
  fetchedAt: string
}

const RETENTIONS: readonly Retention[] = ["zero", "30d", "not-zdr", "training", "unknown"]

/** Clamp a user-supplied refresh interval into Node's safe timer range. */
export function clampRefreshHours(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 12
  return Math.min(MAX_REFRESH_HOURS, Math.max(MIN_REFRESH_HOURS, value))
}

/** Validate plugin options once; invalid values fall back with a warning. */
export function validateOptions(raw: unknown): ValidatedOptions {
  const options = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const warnings: string[] = []

  let showUnknown = false
  if (options.showUnknown !== undefined) {
    if (typeof options.showUnknown === "boolean") showUnknown = options.showUnknown
    else warnings.push(`showUnknown must be a boolean; ignoring ${JSON.stringify(options.showUnknown)}`)
  }

  // "Retaining your data" filter: default on (the original ZDR-only behavior).
  let hideRetaining = true
  if (options.hideRetaining !== undefined) {
    if (typeof options.hideRetaining === "boolean") hideRetaining = options.hideRetaining
    else warnings.push(`hideRetaining must be a boolean; ignoring ${JSON.stringify(options.hideRetaining)}`)
  }

  // "Training on your data" filter: opt-in, default off.
  let hideTraining = false
  if (options.hideTraining !== undefined) {
    if (typeof options.hideTraining === "boolean") hideTraining = options.hideTraining
    else warnings.push(`hideTraining must be a boolean; ignoring ${JSON.stringify(options.hideTraining)}`)
  }

  // Retention threshold in days (default 0 = zero-retention-only).
  let maxRetentionDays = 0
  if (options.maxRetentionDays !== undefined) {
    const value = options.maxRetentionDays
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      maxRetentionDays = value
    } else {
      warnings.push(`maxRetentionDays must be a finite number >= 0; using 0`)
    }
  }

  let refreshHours = 12
  if (options.refreshHours !== undefined) {
    const value = options.refreshHours
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      refreshHours = clampRefreshHours(value)
    } else {
      warnings.push(`refreshHours must be a finite positive number; using 12`)
    }
  }

  let providers = [...DEFAULT_PROVIDERS]
  if (options.providers !== undefined) {
    const value = options.providers
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((item) => typeof item === "string" && item.trim().length > 0)
    ) {
      providers = [...new Set(value.map((item) => (item as string).trim().toLowerCase()))]
    } else {
      warnings.push(`providers must be a non-empty string array; using ${JSON.stringify(DEFAULT_PROVIDERS)}`)
    }
  }

  let verifiedZdr: { providerID: string; modelID: string }[] = []
  if (options.verifiedZdr !== undefined) {
    const value = options.verifiedZdr
    if (Array.isArray(value)) {
      for (const item of value) {
        if (!item || typeof item !== "object") continue
        const entry = item as Record<string, unknown>
        if (typeof entry.providerID !== "string" || typeof entry.modelID !== "string") continue
        const providerID = entry.providerID.trim()
        const modelID = entry.modelID.trim()
        if (!providerID || !modelID) continue
        verifiedZdr.push({ providerID, modelID })
      }
      if (verifiedZdr.length !== value.length) {
        warnings.push("verifiedZdr entries must be non-empty {providerID, modelID} strings; invalid entries ignored")
      }
    } else {
      warnings.push("verifiedZdr must be an array; ignoring")
    }
  }

  if (warnings.length > 0) {
    console.warn(`[zdr-models] ${warnings.join("; ")}`)
  }
  return { showUnknown, hideRetaining, hideTraining, maxRetentionDays, refreshHours, providers, verifiedZdr }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function isScopedPolicy(value: unknown): value is ScopedPolicy {
  if (!isRecord(value)) return false
  if (
    typeof value.providerID !== "string" ||
    typeof value.modelID !== "string" ||
    typeof value.name !== "string" ||
    typeof value.reason !== "string" ||
    typeof value.retention !== "string" ||
    !RETENTIONS.includes(value.retention as Retention)
  ) {
    return false
  }
  // The training axis is optional but must be a boolean when present.
  return value.training === undefined || typeof value.training === "boolean"
}

function normalizedID(value: string): string {
  return value.trim().toLowerCase()
}

function isCachedProvider(value: unknown, key: string, now: number): value is CachedProvider {
  if (!isRecord(value)) return false
  if (
    typeof value.providerID !== "string" ||
    normalizedID(value.providerID) !== normalizedID(key) ||
    typeof value.source !== "string" ||
    value.source.trim().length === 0 ||
    typeof value.fetchedAt !== "string" ||
    value.complete !== true ||
    !Array.isArray(value.policies) ||
    value.policies.length === 0
  ) {
    return false
  }
  const fetched = Date.parse(value.fetchedAt)
  if (!Number.isFinite(fetched) || fetched > now || now - fetched > CACHE_MAX_AGE_MS) return false
  const providerID = normalizedID(value.providerID)
  if (value.baselineZero !== undefined && typeof value.baselineZero !== "boolean") return false
  return value.policies.every(
    (policy) => isScopedPolicy(policy) && normalizedID(policy.providerID) === providerID,
  )
}

/**
 * Validate a cached payload. Corrupt/future/too-old caches are ignored (the
 * snapshot remains active), never thrown. Individual stale/corrupt provider
 * entries are skipped so a successful provider is still usable.
 */
export function parseCachedPayload(raw: unknown, now = Date.now()): CachedPayload | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.version !== CACHE_VERSION) return undefined
  if (typeof raw.fetchedAt !== "string") return undefined
  const fetched = Date.parse(raw.fetchedAt)
  if (!Number.isFinite(fetched) || fetched > now) return undefined
  if (now - fetched > CACHE_MAX_AGE_MS) return undefined
  if (!isRecord(raw.providers)) return undefined
  const providers: Record<string, CachedProvider> = {}
  for (const [key, value] of Object.entries(raw.providers)) {
    if (!isCachedProvider(value, key, now)) continue
    providers[normalizedID(key)] = value
  }
  if (Object.keys(providers).length === 0) return undefined
  return { version: CACHE_VERSION, providers, fetchedAt: raw.fetchedAt }
}

function providerCacheFrom(result: ProviderFetchResult): CachedProvider {
  return {
    providerID: result.providerID,
    policies: result.policies,
    source: result.source,
    fetchedAt: result.fetchedAt,
    complete: result.complete,
    ...(result.baselineZero !== undefined ? { baselineZero: result.baselineZero } : {}),
  }
}

export function mergeProviderData(
  previous: Record<string, CachedProvider>,
  next: Record<string, ProviderFetchResult>,
): Record<string, CachedProvider> {
  const merged = { ...previous }
  for (const [providerID, result] of Object.entries(next)) {
    // Incomplete/empty parses never replace last-known-good provider data.
    if (result.complete && result.policies.length > 0) {
      merged[providerID] = providerCacheFrom(result)
    }
  }
  return merged
}

/** The active policy state: scoped policies plus per-provider live baselines. */
export interface ActivePolicies {
  map: PolicyMap
  baselines: ReadonlyMap<string, boolean>
}

export function buildActivePolicyMap(
  providers: Record<string, CachedProvider> | undefined,
  snapshot: PolicyMap = snapshotPolicyMap(),
): ActivePolicies {
  let active: PolicyMap = new Map()
  for (const [providerID, policies] of snapshot) {
    active.set(providerID, new Map(policies))
  }
  const baselines = new Map<string, boolean>()
  for (const [providerID, provider] of Object.entries(providers ?? {})) {
    if (!provider.complete || provider.policies.length === 0) continue
    const live = toPolicyMap(provider.policies)
    if (providerID === "opencode") {
      // The live Console parse carries the exception bullets. When the page
      // still publishes the catalog-wide zero baseline, keep the snapshot
      // baseline entries as offline fallback and let live exceptions override
      // them; resolution also consults the live baseline flag.
      const base = active.get(providerID) ?? new Map<string, ScopedPolicy>()
      const merged = new Map(base)
      for (const [key, policy] of live.get(providerID) ?? []) merged.set(key, policy)
      active.set(providerID, merged)
      if (provider.baselineZero === true) baselines.set(providerID, true)
    } else if (providerID === "opencode-go") {
      // The Go models API plus privacy table is exhaustive. Models absent
      // from a complete live result must not inherit a stale snapshot zero.
      active.set(providerID, live.get(providerID) ?? new Map())
    } else {
      active.set(providerID, live.get(providerID) ?? new Map())
    }
  }
  return { map: active, baselines }
}

function policyFingerprint(active: ActivePolicies): string {
  const parts: string[] = []
  const map = active.map
  const providers = [...map.keys()].sort()
  for (const provider of providers) {
    const policies = [...(map.get(provider)?.entries() ?? [])].sort(([a], [b]) => a.localeCompare(b))
    for (const [key, policy] of policies) {
      parts.push(`${provider}/${key}=${policy.retention}:${policy.training ?? ""}@${policy.validUntil ?? ""}`)
    }
  }
  const baselines = [...active.baselines.entries()]
    .filter(([, value]) => value)
    .map(([provider]) => provider)
    .sort()
  parts.push(`baselines=${baselines.join(",")}`)
  return parts.join("|")
}

function toStorageJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value))
}

export default Plugin.define({
  id: "zdr-models",
  async setup(ctx) {
    const options = validateOptions(ctx.options)
    const refreshMs = options.refreshHours * 3_600_000
    const resolveOptions: ResolveOptions = {
      providers: options.providers,
      verifiedZdr: options.verifiedZdr,
    }

    const snapshot = snapshotPolicyMap()
    let active: ActivePolicies = { map: snapshot, baselines: new Map() }
    let providerData: Record<string, CachedProvider> = {}
    let lastFingerprint = policyFingerprint(active)
    let disposed = false
    let inFlight: Promise<boolean> | undefined
    let abortController: AbortController | undefined
    let registration: Awaited<ReturnType<typeof ctx.model.transform>> | undefined

    // Register the filter BEFORE any storage/network await. The snapshot is
    // the safe default, so the user is never left unfiltered while loading.
    registration = await ctx.model.transform((editor) => {
      for (const model of editor.list()) {
        const policy = resolveRetention(model.providerID, model.id, active.map, {
          ...resolveOptions,
          baselines: active.baselines,
        })
        // Both filters must pass (intersection = the smaller subset).
        if (
          !isAllowed(policy, {
            showUnknown: options.showUnknown,
            hideRetaining: options.hideRetaining,
            hideTraining: options.hideTraining,
            maxRetentionDays: options.maxRetentionDays,
          })
        ) {
          editor.remove(model.providerID, model.id)
        }
      }
    })

    async function reloadIfChanged(next: ActivePolicies): Promise<boolean> {
      const fingerprint = policyFingerprint(next)
      if (fingerprint === lastFingerprint) return false
      active = next
      lastFingerprint = fingerprint
      if (!disposed) {
        try {
          await ctx.model.reload()
        } catch (error) {
          console.error("[zdr-models] model reload failed:", error)
        }
      }
      return true
    }

    async function readCache(): Promise<CachedPayload | undefined> {
      try {
        const raw = await ctx.storage.get(CACHE_KEY)
        const parsed = parseCachedPayload(raw)
        if (!parsed) {
          if (raw !== undefined) {
            console.warn("[zdr-models] ignoring invalid/stale policy cache")
          }
          return undefined
        }
        return parsed
      } catch (error) {
        console.error("[zdr-models] policy cache read failed:", error)
        return undefined
      }
    }

    async function writeCache(payload: CachedPayload): Promise<void> {
      if (disposed) return
      try {
        await ctx.storage.set(CACHE_KEY, toStorageJson(payload) as never)
      } catch (error) {
        // A cache write failure must not discard live data.
        console.error("[zdr-models] policy cache write failed:", error)
      }
    }

    async function load(force: boolean): Promise<boolean> {
      if (inFlight) return inFlight
      inFlight = (async () => {
        let changed = false
        let cached: CachedPayload | undefined
        try {
          cached = await readCache()
        } catch (error) {
          console.error("[zdr-models] cache load failed:", error)
        }

        if (cached && !force) {
          providerData = { ...cached.providers }
          const next = buildActivePolicyMap(providerData, snapshot)
          changed = (await reloadIfChanged(next)) || changed
          const ageHours = Math.max(0, (Date.now() - Date.parse(cached.fetchedAt)) / 3_600_000)
          console.log(
            `[zdr-models] using cached policies (${ageHours.toFixed(1)} h old, sources: ${
              Object.values(cached.providers)
                .filter((provider) => provider.complete)
                .map((provider) => provider.source)
                .join(", ") || "none"
            })`,
          )
          if (Date.now() - Date.parse(cached.fetchedAt) < refreshMs) {
            return changed
          }
        }

        if (disposed) return changed
        const controller = new AbortController()
        abortController = controller
        try {
          const result = await fetchRetentionPolicies(fetch, 10_000, controller.signal)
          if (disposed) return changed
          providerData = mergeProviderData(providerData, result.providers)
          const next = buildActivePolicyMap(providerData, snapshot)
          changed = (await reloadIfChanged(next)) || changed

          if (Object.values(result.providers).some((provider) => provider.complete)) {
            const payload: CachedPayload = {
              version: CACHE_VERSION,
              providers: providerData,
              fetchedAt: result.fetchedAt,
            }
            await writeCache(payload)
          }
          const sources = Object.values(result.providers)
            .filter((provider) => provider.complete)
            .map((provider) => provider.source)
          const failures = Object.values(result.providers)
            .filter((provider) => !provider.complete)
            .map((provider) => `${provider.providerID}: ${provider.error ?? "incomplete parse"}`)
          console.log(
            `[zdr-models] refreshed policies from ${sources.join(", ") || "snapshot (no live source)"}${
              failures.length > 0 ? `; failed: ${failures.join("; ")}` : ""
            }`,
          )
        } catch (error) {
          console.error("[zdr-models] live fetch failed; keeping last policy data:", error)
        } finally {
          if (abortController === controller) abortController = undefined
        }
        return changed
      })().finally(() => {
        inFlight = undefined
      })
      return inFlight
    }

    // Background hydration/refresh: setup has already registered the filter.
    void load(false).catch((error) => {
      console.error("[zdr-models] background policy load failed:", error)
    })

    // Policies can change daily: refresh while the session is open. The timer
    // is clamped and an in-flight guard prevents overlapping fetches.
    const timer = setInterval(() => {
      void load(true).catch((error) => {
        console.error("[zdr-models] refresh failed:", error)
      })
    }, refreshMs)
    timer.unref?.()

    return async () => {
      disposed = true
      clearInterval(timer)
      abortController?.abort()
      try {
        await registration?.dispose()
      } catch {
        // Best-effort cleanup.
      }
    }
  },
})
