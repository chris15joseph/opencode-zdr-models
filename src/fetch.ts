/**
 * Live data pipeline for retention policies.
 *
 * The published sources carry TWO independent distinctions, which this
 * pipeline keeps separate on every policy:
 *
 * - "retaining your data"  -> the `retention` axis (`zdr` flag, the "Data
 *   retention" column, retention bullets).
 * - "training on your data" -> the `training` axis (`go.training` flag, the
 *   "Model training" column, training bullets), recorded as
 *   `ScopedPolicy.training`.
 *
 * Fetches and parses the published privacy data:
 *
 * - https://opencode.ai/inference/go/v1/models (public models API)
 *   Go catalog: machine-readable `go.zdr`/`go.training` flags per model ID,
 *   plus the display-name map used to key the docs table.
 * - https://opencode.ai/docs/console/go#privacy
 *   Go catalog: "Model | Data retention" table and conditional footnotes,
 *   merged over the API (worst signal wins).
 * - https://opencode.ai/docs/console/models#privacy
 *   Console catalog: the catalog-wide zero-retention baseline sentence plus
 *   per-model exception bullets. The docs endpoints table ("Model | Model ID
 *   | ...") maps display names to stable model IDs. Names are never
 *   fabricated into IDs when no mapping exists.
 *
 * Each provider is fetched independently, so one source failing does not
 * discard the other provider's successful data. Each provider result reports
 * `complete`; an empty parse is not complete and must not replace a previous
 * cache entry. On Go, the docs page failing alone keeps a complete API-based
 * result; the API failing alone keeps a complete docs-based result.
 */

import {
  type Retention,
  type ScopedPolicy,
  policyExpiry,
  toPolicyMap,
  worstRetention,
} from "./retention.ts"

export const GO_PAGE_URL = "https://opencode.ai/docs/console/go"
export const CONSOLE_PAGE_URL = "https://opencode.ai/docs/console/models"
/**
 * Public, unauthenticated models API for the Go catalog. Since the docs
 * redesign moved per-model IDs into the Console app, this endpoint is the
 * authoritative machine-readable source for Go model IDs and their published
 * privacy flags (`go.zdr`, `go.training`, `go.limited_regions`).
 */
export const GO_MODELS_API_URL = "https://opencode.ai/inference/go/v1/models"

export interface ProviderFetchResult {
  providerID: string
  policies: ScopedPolicy[]
  source: string
  fetchedAt: string
  /** True only when the page was fetched and at least one policy parsed. */
  complete: boolean
  error?: string
  /**
   * Console only: the live page confirms a catalog-wide zero-retention
   * baseline ("all models ... with the following exceptions"). Models without
   * an exception policy then resolve to zero instead of unknown.
   */
  baselineZero?: boolean
}

export interface FetchResult {
  providers: Record<string, ProviderFetchResult>
  sources: string[]
  fetchedAt: string
  complete: boolean
}

// ---------------------------------------------------------------------------
// HTML helpers
// ---------------------------------------------------------------------------

interface Tag {
  name: string
  closing: boolean
  start: number
  end: number
}

/** Read the next `<...>` tag, respecting quoted attributes and comments. */
function readTag(html: string, start: number): Tag | undefined {
  if (html[start] !== "<") return undefined
  const next = html[start + 1]
  // A bare "<" (for example "a < b") is text, not an opening tag.
  if (!next || !/[a-zA-Z/!?]/.test(next)) return undefined
  if (html.startsWith("<!--", start)) {
    const close = html.indexOf("-->", start + 4)
    return {
      name: "!--",
      closing: false,
      start,
      end: close < 0 ? html.length : close + 3,
    }
  }
  let quote: string | undefined
  let i = start + 1
  for (; i < html.length; i++) {
    const ch = html[i]
    if (quote) {
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ">") break
  }
  if (i >= html.length) return undefined
  const body = html.slice(start + 1, i).trim()
  const closing = body.startsWith("/")
  const name = body.replace(/^\//, "").match(/^[a-zA-Z0-9:-]+/)?.[0]?.toLowerCase() ?? ""
  return { name, closing, start, end: i + 1 }
}

/** Find the matching `</table>` for an opening table tag. */
function matchingTableEnd(html: string, contentStart: number): { start: number; end: number } {
  let depth = 1
  let i = contentStart
  while (i < html.length) {
    const lt = html.indexOf("<", i)
    if (lt < 0) break
    const tag = readTag(html, lt)
    if (!tag) {
      i = lt + 1
      continue
    }
    if (tag.name === "table") {
      depth += tag.closing ? -1 : 1
      if (depth === 0) return { start: tag.start, end: tag.end }
    }
    i = tag.end
  }
  return { start: html.length, end: html.length }
}

interface Cell {
  html: string
  rowspan: number
  colspan: number
}

function parseCellAttributes(tagText: string): { rowspan: number; colspan: number } {
  const span = (name: string) => {
    const match = tagText.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']?(\\d+)`, "i"))
    const value = match ? Number(match[1]) : 1
    return Number.isFinite(value) && value > 0 ? Math.min(value, 100) : 1
  }
  return { rowspan: span("rowspan"), colspan: span("colspan") }
}

/**
 * Find the end of a cell, ignoring nested tables and nested cells.
 *
 * Missing `</td>`/`</th>` are legal HTML: the next cell opening tag implicitly
 * closes the current one, so return its start without consuming it.
 */
function findCellEnd(html: string, contentStart: number): { contentEnd: number; end: number } {
  let cellDepth = 1
  let tableDepth = 0
  let i = contentStart
  while (i < html.length) {
    const lt = html.indexOf("<", i)
    if (lt < 0) break
    const tag = readTag(html, lt)
    if (!tag) {
      i = lt + 1
      continue
    }
    if (!tag.name) {
      i = tag.end
      continue
    }
    if (tag.name === "table") {
      tableDepth += tag.closing ? -1 : 1
      if (tableDepth < 0) return { contentEnd: tag.start, end: tag.start }
      i = tag.end
      continue
    }
    if (tableDepth === 0 && (tag.name === "td" || tag.name === "th")) {
      if (!tag.closing) {
        if (cellDepth === 1) {
          // The next cell starts here; do not consume its opening tag.
          return { contentEnd: tag.start, end: tag.start }
        }
        cellDepth++
      } else {
        cellDepth--
        if (cellDepth === 0) return { contentEnd: tag.start, end: tag.end }
      }
    }
    i = tag.end
  }
  return { contentEnd: html.length, end: html.length }
}

function parseCells(rowHtml: string): Cell[] {
  const cells: Cell[] = []
  let i = 0
  while (i < rowHtml.length) {
    const lt = rowHtml.indexOf("<", i)
    if (lt < 0) break
    const tag = readTag(rowHtml, lt)
    if (!tag) {
      i = lt + 1
      continue
    }
    if (!tag.closing && (tag.name === "td" || tag.name === "th")) {
      const opening = rowHtml.slice(tag.start, tag.end)
      const { contentEnd, end } = findCellEnd(rowHtml, tag.end)
      const { rowspan, colspan } = parseCellAttributes(opening)
      cells.push({ html: rowHtml.slice(tag.end, contentEnd), rowspan, colspan })
      i = end
      continue
    }
    i = tag.end
  }
  return cells
}

/** Parse a `<tr>` at depth 0 into cells, expanding rowspan/colspan. */
function parseTableRows(inner: string): string[][] {
  const occupied = new Map<string, string>()
  let rowIndex = 0
  let i = 0
  while (i < inner.length) {
    const lt = inner.indexOf("<", i)
    if (lt < 0) break
    const tag = readTag(inner, lt)
    if (!tag) {
      i = lt + 1
      continue
    }
    if (tag.name === "tr" && !tag.closing) {
      // Find this row's end at table depth 1. Missing `</tr>` is legal HTML:
      // the next `<tr>` opening implicitly closes the current row.
      let depth = 1
      let j = tag.end
      let rowEnd = inner.length
      while (j < inner.length) {
        const next = inner.indexOf("<", j)
        if (next < 0) break
        const rowTag = readTag(inner, next)
        if (!rowTag) {
          j = next + 1
          continue
        }
        if (!rowTag.name) {
          j = rowTag.end
          continue
        }
        if (rowTag.name === "table") {
          depth += rowTag.closing ? -1 : 1
          if (depth <= 0) {
            rowEnd = rowTag.start
            j = rowTag.start
            break
          }
          j = rowTag.end
          continue
        }
        if (depth === 1 && rowTag.name === "tr") {
          rowEnd = rowTag.start
          // Consume an explicit close; leave an implicit next row to be
          // parsed by the outer loop.
          j = rowTag.closing ? rowTag.end : rowTag.start
          break
        }
        j = rowTag.end
      }
      const cells = parseCells(inner.slice(tag.end, rowEnd))
      let col = 0
      for (const cell of cells) {
        col = 0
        while (occupied.has(`${rowIndex},${col}`)) col++
        const text = stripTags(cell.html)
        for (let r = rowIndex; r < rowIndex + cell.rowspan; r++) {
          for (let c = col; c < col + cell.colspan; c++) {
            occupied.set(`${r},${c}`, text)
          }
        }
      }
      rowIndex++
      i = j
      continue
    }
    if (tag.name === "table") {
      // Skip nested table content; it is not part of the outer grid.
      const close = matchingTableEnd(inner, tag.end)
      i = close.end
      continue
    }
    i = tag.end
  }

  let maxRow = -1
  for (const key of occupied.keys()) {
    const row = Number(key.slice(0, key.indexOf(",")))
    if (row > maxRow) maxRow = row
  }
  const rows: string[][] = []
  for (let r = 0; r <= maxRow; r++) {
    const row: string[] = []
    for (let c = 0; ; c++) {
      const value = occupied.get(`${r},${c}`)
      if (value === undefined) break
      row.push(value)
    }
    rows.push(row)
  }
  return rows
}

/** Extract every top-level `<table>` from HTML as a matrix of cell texts. */
export function extractTables(html: string): string[][][] {
  const clean = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
  const tables: string[][][] = []
  let i = 0
  while (i < clean.length) {
    const lt = clean.indexOf("<", i)
    if (lt < 0) break
    const tag = readTag(clean, lt)
    if (!tag) {
      i = lt + 1
      continue
    }
    if (tag.name === "table" && !tag.closing) {
      const close = matchingTableEnd(clean, tag.end)
      const rows = parseTableRows(clean.slice(tag.end, close.start))
      if (rows.length > 0) tables.push(rows)
      i = close.end
      continue
    }
    i = tag.end
  }
  return tables
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  middot: "·",
  bull: "•",
  times: "×",
  divide: "÷",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  pound: "£",
  cent: "¢",
  sect: "§",
  deg: "°",
  plusmn: "±",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
}

/**
 * Decode entities in a single pass. Single-pass decoding is deliberate:
 * `&amp;lt;` becomes `&lt;`, not `<`, avoiding double-decoding.
 */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code =
        body[1]?.toLowerCase() === "x"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10)
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code)
        } catch {
          return whole
        }
      }
      return whole
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

/** Strip tags (respecting quoted attributes), decode entities, collapse space. */
export function stripTags(html: string): string {
  let out = ""
  let i = 0
  while (i < html.length) {
    const lt = html.indexOf("<", i)
    if (lt < 0) {
      out += html.slice(i)
      break
    }
    out += html.slice(i, lt)
    const tag = readTag(html, lt)
    if (!tag) {
      out += "<"
      i = lt + 1
      continue
    }
    // Comments are not text content.
    if (tag.name === "!--") {
      out += " "
      i = tag.end
      continue
    }
    // Block-level tags act as separators so adjacent cells do not merge words.
    if (
      tag.name === "" ||
      /^(br|hr|p|div|li|tr|td|th|thead|tbody|tfoot|caption|h[1-6]|section|article|ul|ol|dl|dt|dd|blockquote|pre|table)$/.test(
        tag.name,
      )
    ) {
      out += " "
    }
    i = tag.end
  }
  return decodeEntities(out).replace(/\s+/g, " ").trim()
}

// ---------------------------------------------------------------------------
// Table parsing
// ---------------------------------------------------------------------------

/** Normalize a display name into a comparison key ("GLM-5.3-Flash" == "GLM 5.3 Flash"). */
export function nameKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\(.*?\)/g, "")
    .replace(/[^a-z0-9]/g, "")
}

/** Build display-name -> model-ID map from a "Model | Model ID | ..." table. */
export function parseNameToIdMap(
  tables: string[][][],
  seed?: ReadonlyMap<string, string>,
): Map<string, string> {
  const map = new Map<string, string>(seed ? [...seed] : [])
  const ambiguous = new Set<string>()
  const nameHeaders = new Set(["model", "modelname", "name", "displayname", "display"])
  const idHeaders = new Set(["modelid", "id", "slug", "modelslug", "modelidslug"])
  for (const rows of tables) {
    for (let headerIndex = 0; headerIndex < Math.min(rows.length, 5); headerIndex++) {
      const header = rows[headerIndex]?.map(nameKey) ?? []
      const nameIdx = header.findIndex((cell) => nameHeaders.has(cell))
      const idIdx = header.findIndex((cell) => idHeaders.has(cell))
      if (nameIdx < 0 || idIdx < 0 || nameIdx === idIdx) continue
      for (const row of rows.slice(headerIndex + 1)) {
        const name = row[nameIdx]?.trim()
        const id = row[idIdx]?.trim().toLowerCase()
        if (!name || !id) continue
        if (!/^[a-z0-9][a-z0-9._:-]*$/i.test(id) || id.includes("http")) continue
        const key = nameKey(name)
        if (!key) continue
        const existing = map.get(key)
        if (existing && existing !== id) {
          // A duplicate display name with two IDs is unsafe to guess. Drop it
          // so rows that depend on the mapping are skipped rather than
          // silently assigned to the wrong model.
          ambiguous.add(key)
          map.delete(key)
          continue
        }
        if (!ambiguous.has(key)) map.set(key, id)
      }
      break
    }
  }
  return map
}

/**
 * Resolve a privacy-table display name to a model ID.
 *
 * Exact name-key match first. As last resorts (in order): a seed entry keyed
 * by the display name without its trailing revision digits (the Go catalog
 * publishes "DeepSeek V4.1 Flash 1017" for the "DeepSeek V4.1 Flash" privacy
 * row), then a unique prefix match whose extension is purely numeric — so a
 * genuinely different model such as "GPT 6 Luna Decision" can never alias a
 * shorter row like "GPT 6 Luna".
 */
function toID(name: string, nameToId: Map<string, string>): string | undefined {
  const key = nameKey(name)
  const exact = nameToId.get(key)
  if (exact) return exact
  if (key.length < 8) return undefined
  let match: string | undefined
  for (const [candidate, id] of nameToId) {
    if (candidate.length <= key.length || !candidate.startsWith(key)) continue
    // Only a trailing revision number may extend a display name.
    if (!/^\d{2,}$/.test(candidate.slice(key.length))) continue
    if (match !== undefined && match !== id) return undefined
    match = id
  }
  return match
}

function dedupePolicies(policies: readonly ScopedPolicy[]): ScopedPolicy[] {
  return [...toPolicyMap(policies).values()].flatMap((provider) => [...provider.values()])
}

/**
 * Negated training phrases: a published no-training statement ("not used for
 * training"). Checked before any affirmative signal so a privacy baseline is
 * not misread as training.
 */
const TRAINING_NEGATION =
  /\bnot\s+(?:be\s+)?used\s+(?:to\s+)?(?:improve|train)|\bnot\s+used\s+for\s+(?:model\s+)?(?:training|improvement)|\bno\s+training\b/

/** Affirmative training signals (only consulted when no negation is present). */
const TRAINING_AFFIRMATIVE =
  /\b(?:may|can|might|will)\s+(?:be\s+)?(?:retained\s+(?:and\s+)?)?(?:be\s+)?used\s+(?:to\s+)?(?:improve|train)\b|\bused\s+to\s+(?:improve|train)\b|\bused\s+for\s+(?:model\s+)?(?:training|improvement)\b|\bpermission\s+to\s+use\s+your\s+prompts\b[\s\S]{0,120}\b(?:train|improve)\b|\btrain\s+(?:future|our|the)\s+models?\b/

/**
 * Whether free text carries an affirmative training signal. Negated phrases
 * ("not used for training") are explicitly excluded so a privacy baseline is
 * not misread as training.
 */
function hasTrainingSignal(text: string): boolean {
  const value = text.toLowerCase()
  if (TRAINING_NEGATION.test(value)) return false
  return TRAINING_AFFIRMATIVE.test(value)
}

/**
 * The "training on your data" axis for free text: `true`/`false` when the
 * text publishes it, `undefined` when unstated. This is deliberately
 * independent of retention classification: an NVIDIA-style "logged ... to
 * improve" policy keeps its `not-zdr` retention while still carrying
 * `training: true`.
 */
function trainingSignalFromText(text: string): boolean | undefined {
  const value = text.toLowerCase()
  if (TRAINING_NEGATION.test(value)) return false
  if (TRAINING_AFFIRMATIVE.test(value)) return true
  // "Your use is logged ... to improve NVIDIA products and services" is a
  // published training exception even though it never says "used to train".
  if (/\blog(?:ged|s)?\b[\s\S]{0,160}\bimprove\b/.test(value)) return true
  return undefined
}

/**
 * Classify a "Data retention" table cell.
 *
 * Every recognized signal is considered and the most restrictive wins:
 * `training` > `not-zdr`/`unknown` > `30d` > `zero`. A multi-value cell such as
 * "0 days, 30 days" therefore becomes `30d`, and any published positive
 * retention other than 0/30 days (7/14/55/60...) fails closed as `not-zdr`.
 */
export function classifyRetentionCell(cell: string): Retention | undefined {
  const text = stripTags(cell).toLowerCase()
  if (!text) return undefined

  if (hasTrainingSignal(text)) return "training"

  // Negation must be checked before any positive "zero" match.
  if (
    /\bnot\s+(?:an?\s+)?(?:0\s*[- ]?\s*days?|zero)(?:[- ](?:data[- ])?retention)?\b|\b(?:no|never|without)\s+(?:an?\s+)?(?:0\s*[- ]?\s*days?|zero)(?:[- ](?:data[- ])?retention)?\b|\bnon[- ]?zero\b|\bnot\s+zdr\b|\bzero[- ](?:data[- ])?retention\s+(?:is\s+)?not\b|\bdoes(?:n't| not)\s+(?:offer|provide|support)\s+(?:zero|0\s*[- ]?(?:days?|retention))\b/.test(
      text,
    )
  ) {
    return "not-zdr"
  }

  const dayValues = [...text.matchAll(/(\d+)\s*[- ]?\s*(?:days?|d)\b/g)].map((match) =>
    Number(match[1]),
  )
  if (dayValues.length > 0) {
    const max = Math.max(...dayValues)
    if (max === 0) return "zero"
    if (max === 30) return "30d"
    // Any other published positive retention (7/14/55/60 days...) is a known
    // non-zero policy, not an unknown one: the endpoint provably retains
    // data, so the model must stay hidden even with `showUnknown`.
    return "not-zdr"
  }

  if (/\bzero[- ](?:data[- ])?retention\b|\bzero\s+days?\b/.test(text)) return "zero"
  if (/\bnot\s+zdr\b/.test(text)) return "not-zdr"
  if (/retained|retention|logged|trial|\blog\b|not used for training|limited use|abuse monitoring/.test(text)) {
    return "not-zdr"
  }
  return undefined
}

/** Classify a "Model training" table cell. Any `Yes*` variant dominates. */
export function classifyTrainingCell(cell: string): Retention | undefined {
  const text = stripTags(cell).toLowerCase().trim()
  if (!text) return undefined
  if (/^yes\b/.test(text)) return "training"
  if (/^(?:true|used|opt[- ]in)\b/.test(text)) return "training"
  return undefined
}

/**
 * The "training on your data" axis for a training-table cell: `true` for any
 * `Yes*` variant, `false` for published negatives ("No", "Not used"), and
 * `undefined` when the cell is empty or unrecognised (fails closed).
 */
function trainingCellSignal(cell: string): boolean | undefined {
  const text = stripTags(cell).toLowerCase().trim()
  if (!text) return undefined
  if (classifyTrainingCell(text) === "training") return true
  if (/^(?:no|none|not used|not trained|never|false)\b/.test(text)) return false
  return undefined
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function conditionalFromFootnote(
  html: string,
  name: string,
  cell: string,
): { validUntil?: string; conditions?: string } {
  if (!cell.includes("*")) return {}
  const plain = stripTags(html)
  const lowerPlain = plain.toLowerCase()
  const candidates = [
    name,
    name.replace(/\s*\(.*?\)\s*/g, "").trim(),
    name.split(/\s+/)[0] ?? name,
  ].filter((candidate) => candidate.length > 0)
  let index = -1
  for (const candidate of candidates) {
    index = lowerPlain.indexOf(`${candidate.toLowerCase()}:`)
    if (index >= 0) break
  }
  if (index < 0) return { conditions: "conditional zero; footnote not found" }
  const snippet = plain.slice(index, index + 500)
  const dateMatch = snippet.match(/valid through\s+([A-Za-z]+ \d{1,2}, \d{4})/i)
  const sentences = snippet.split(/(?<=\.)\s+/)
  const first = sentences[0]?.slice(0, 300) ?? snippet.slice(0, 300)
  if (!dateMatch) return { conditions: `${first} (validity window not found)` }
  const parsed = Date.parse(dateMatch[1])
  // Keep the published date-only form so the resolver can treat it as
  // "valid through the end of that day". The conditions text includes the
  // validity sentence, not just the first one.
  const windowSentence = sentences.find((sentence) => sentence.includes(dateMatch[1]))
  const conditions =
    windowSentence && windowSentence !== sentences[0]
      ? `${first} ${windowSentence}`.slice(0, 400)
      : first
  return {
    conditions,
    validUntil: Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : undefined,
  }
}

export interface ParseOptions {
  /** Injectable clock for deterministic conditional-footnote tests. */
  now?: number
  /**
   * Seed display-name -> model-ID map (typically from the Go models API) used
   * when the docs page no longer publishes its own endpoints table.
   */
  nameToId?: ReadonlyMap<string, string>
}

/**
 * Parse the Go privacy table: "Model | Model training | Data retention".
 * Training dominates retention on the retention axis (the row collapses to
 * `training`), while the training axis (`ScopedPolicy.training`) is recorded
 * separately. Names are converted to model IDs through the endpoints table;
 * rows without a mapping are skipped rather than guessed.
 */
export function parseGoPrivacy(html: string, options: ParseOptions = {}): ScopedPolicy[] {
  const tables = extractTables(html)
  const nameToId = parseNameToIdMap(tables, options.nameToId)
  const policies: ScopedPolicy[] = []
  const now = options.now ?? Date.now()
  const today = new Date(now).toISOString().slice(0, 10)

  // Footnote bullets next to the privacy table publish per-model training
  // terms ("permission to use your prompts ... to train", "No data training").
  // They are merged worst-wins (`true` dominates) so a stale API flag can
  // never contradict a published docs training claim.
  const footnoteTraining = new Map<string, boolean>()
  for (const item of listItems(html)) {
    const sep = item.indexOf(":")
    if (sep <= 0) continue
    const subject = item.slice(0, sep).trim()
    if (!subject) continue
    const signal = trainingSignalFromText(item.slice(sep + 1))
    if (signal === undefined) continue
    const key = nameKey(subject)
    if (footnoteTraining.get(key) === true) continue
    footnoteTraining.set(key, signal)
  }

  for (const rows of tables) {
    for (let headerIndex = 0; headerIndex < Math.min(rows.length, 5); headerIndex++) {
      const header = rows[headerIndex]?.map(nameKey) ?? []
      const modelIdx = header.findIndex((cell) => cell === "model")
      const trainingIdx = header.findIndex(
        (cell) => cell === "modeltraining" || cell === "training",
      )
      const retentionIdx = header.findIndex(
        (cell) => cell === "dataretention" || cell === "retention",
      )
      if (modelIdx < 0 || retentionIdx < 0) continue

      for (const row of rows.slice(headerIndex + 1)) {
        const name = row[modelIdx]?.trim()
        if (!name || /^(?:model|modelname|name)$/.test(nameKey(name))) continue
        const trainingRaw = trainingIdx >= 0 ? (row[trainingIdx] ?? "").trim() : ""
        const retentionRaw = (row[retentionIdx] ?? "").trim()
        if (!trainingRaw && !retentionRaw) continue

        const id = toID(name, nameToId)
        if (!id) continue

        const trainingAxis = trainingCellSignal(trainingRaw)
        const retentionClass = classifyRetentionCell(retentionRaw)
        // Training is a known fact and dominates any retention cell, including
        // an unclassified one. Unknown retention alone still fails closed.
        let final: Retention =
          trainingAxis === true || retentionClass === "training"
            ? "training"
            : (retentionClass ?? "unknown")
        const bulletSignal = footnoteTraining.get(nameKey(name))
        const training =
          final === "training" || bulletSignal === true ? true : (trainingAxis ?? bulletSignal)
        const conditional = conditionalFromFootnote(html, name, retentionRaw)
        if (final === "zero" && retentionRaw.includes("*")) {
          const validUntil = conditional.validUntil
          const expiry = validUntil ? policyExpiry(validUntil) : Number.NaN
          if (!Number.isFinite(expiry) || expiry < now) {
            // A conditional zero without a current validity window is not safe
            // to treat as unconditional.
            final = "unknown"
          }
        }
        const reasonParts = [
          `Go privacy table (live ${today}): training="${trainingRaw || "?"}", retention="${retentionRaw || "?"}"`,
        ]
        if (conditional.conditions) reasonParts.push(conditional.conditions)
        if (bulletSignal !== undefined) {
          reasonParts.push(`docs footnote training statement: trains=${bulletSignal}`)
        }
        if (trainingAxis === true && retentionClass !== "training") {
          reasonParts.push("training dominates retention")
        }
        if (final === "unknown" && retentionRaw.includes("*")) {
          reasonParts.push("conditional zero is expired or its validity window is unknown; fail-closed")
        } else if (final === "unknown") {
          reasonParts.push("value could not be classified; fail-closed")
        }

        policies.push({
          providerID: "opencode-go",
          modelID: id,
          name,
          retention: final,
          training,
          reason: reasonParts.join("; "),
          source: "live",
          validUntil: conditional.validUntil,
          conditions: conditional.conditions,
        })
      }
      break
    }
  }
  return dedupePolicies(policies)
}

/**
 * Validate the public Go models API payload.
 *
 * Each item carries the model `id`, its display `name`, and a `go` object with
 * the two published privacy flags: `zdr` (retains none of your data ->
 * "retaining your data" axis) and `training` (trains on request data ->
 * "training on your data" axis). Both are recorded on the policy. Items
 * without parseable `id`/`name` are skipped entirely; items with `id`/`name`
 * but unparseable flags still contribute to the display-name map but get no
 * policy (they fail closed as `unknown` during resolution).
 */
/**
 * Strip a trailing revision-number token from a display name before keying it
 * ("DeepSeek V4.1 Flash 1017" -> "DeepSeek V4.1 Flash"). Names ending in a
 * short version digit ("Gemini Embedding 2") are left alone: only 3-4 digit
 * revision suffixes are stripped, and the base name must remain non-trivial.
 */
function baseName(name: string): string {
  const stripped = name.replace(/\s+\d{3,4}$/, "").trim()
  return stripped.length >= 6 && stripped !== name ? stripped : ""
}

export function parseGoModelsApi(
  text: string,
  options: ParseOptions = {},
): { policies: ScopedPolicy[]; nameToId: Map<string, string> } {
  const now = options.now ?? Date.now()
  const today = new Date(now).toISOString().slice(0, 10)
  const policies: ScopedPolicy[] = []
  const nameToId = new Map<string, string>()

  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    return { policies, nameToId }
  }
  if (!isApiRecord(root) || !Array.isArray(root.data)) return { policies, nameToId }

  for (const item of root.data) {
    if (!isApiRecord(item)) continue
    const id = typeof item.id === "string" ? item.id.trim().toLowerCase() : ""
    const name = typeof item.name === "string" ? item.name.trim() : ""
    if (!id || !name) continue
    if (!/^[a-z0-9][a-z0-9._:-]*$/.test(id)) continue
    const key = nameKey(name)
    const existing = nameToId.get(key)
    if (existing && existing !== id) continue
    if (key) nameToId.set(key, id)
    const base = baseName(name)
    const baseKey = base ? nameKey(base) : ""
    if (baseKey && baseKey !== key) {
      const existingBase = nameToId.get(baseKey)
      if (!existingBase) nameToId.set(baseKey, id)
    }

    const go = isApiRecord(item.go) ? item.go : undefined
    const zdr = typeof go?.zdr === "boolean" ? go.zdr : undefined
    const training = typeof go?.training === "boolean" ? go.training : undefined
    if (zdr === undefined && training === undefined) continue

    // Retention axis from `zdr` ("retaining your data"); a published training
    // signal collapses the retention cell so a trainer can never read as zero.
    const retention: Retention = training === true ? "training" : zdr === true ? "zero" : "not-zdr"
    const regionLimited = go?.limited_regions === true
    const reasonParts = [
      `Go models API (live ${today}): id="${id}", zdr=${String(zdr)}, training=${String(training)}`,
    ]
    if (regionLimited) reasonParts.push("published as region-limited; workspace region settings apply")
    policies.push({
      providerID: "opencode-go",
      modelID: id,
      name,
      retention,
      training,
      reason: reasonParts.join("; "),
      source: "live",
    })
  }
  return { policies: dedupePolicies(policies), nameToId }
}

function isApiRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

const API_FAMILIES: Record<string, string> = {
  openai: "gpt",
  anthropic: "claude",
  mistral: "mistral",
  google: "gemini",
  xai: "grok",
}

function consoleRetention(
  text: string,
  family?: string,
): { retention: Retention; training?: boolean } {
  // Retention classification is unchanged: training wording in the bullet
  // collapses to the `training` retention (dominant, never selectable by the
  // retention filter), while the training axis is recorded separately.
  if (hasTrainingSignal(text)) return { retention: "training", training: true }

  const classified = classifyRetentionCell(text)
  const training = trainingSignalFromText(text)
  if (classified) return { retention: classified, training }

  // The Mistral bullet only says data is retained under Mistral's policy; it
  // never promises ZDR, so the family default is not-zdr.
  if (family === "mistral") return { retention: "not-zdr", training }
  return { retention: "unknown", training }
}

function looksLikeModelSubject(subject: string): boolean {
  if (subject.length === 0 || subject.length > 80) return false
  if (/https?:|\/|\?|@/.test(subject)) return false
  if (/^\d{1,2}:\d{2}/.test(subject)) return false
  if (/^(for|learn|see|note|read|visit|by|with|during|peak)\b/i.test(subject)) return false
  return /^[A-Za-z0-9][A-Za-z0-9 .,'()&+_-]*$/.test(subject)
}

/** Bound the Console privacy block at `id="privacy"` and the next `<h2>`. */
function privacySection(html: string): string {
  const idMatch = /\bid\s*=\s*["']privacy["']/i.exec(html)
  let afterStart: string
  if (idMatch) {
    afterStart = html.slice(idMatch.index)
    // The id may sit on the heading itself or on a wrapping `<section>`.
    // For a wrapper, skip its first heading before looking for the next one.
    const firstH2 = afterStart.search(/<h2\b/i)
    if (firstH2 >= 0 && !afterStart.slice(0, firstH2).includes("<")) {
      const headingClose = afterStart.indexOf("</h2", firstH2)
      if (headingClose >= 0) {
        const headingEnd = afterStart.indexOf(">", headingClose)
        if (headingEnd >= 0) afterStart = afterStart.slice(headingEnd + 1)
      }
    }
  } else {
    const heading = /<h2\b[^>]*>\s*(?:Data\s+)?Privacy(?:\s+and\s+[^<]*)?\s*<\/h2>/i.exec(html)
    if (!heading) return ""
    afterStart = html.slice(heading.index + heading[0].length)
  }
  let section = afterStart
  const nextHeading = afterStart.search(/<h2\b/i)
  if (nextHeading >= 0) section = afterStart.slice(0, nextHeading)
  const boundary = section.search(/<\/(?:article|aside|footer|main)>/i)
  if (boundary >= 0) section = section.slice(0, boundary)
  return section
}

/** Extract `<li>` bodies, tolerating a missing `</li>` (legal HTML). */
function listItems(section: string): string[] {
  const items: string[] = []
  const pattern = /<li\b[^>]*>([\s\S]*?)(?:<\/li\s*>|(?=<li\b)|(?=<\/ul\s*>)|$)/gi
  for (const match of section.matchAll(pattern)) {
    if (match[1] !== undefined) items.push(stripTags(match[1]))
  }
  return items
}

/**
 * Parse the Console privacy section exception bullets.
 *
 * The section is bounded at `id="privacy"` and the next `<h2>`, so bullets in
 * later documentation sections cannot create fake policies. API-family bullets
 * become provider-scoped family policies; unclassified model bullets become
 * `unknown` (fail closed) instead of being silently dropped.
 *
 * The section also publishes a catalog-wide baseline ("all models follow a
 * zero-retention policy ... with the following exceptions"). When that
 * sentence is present, `baselineZero` is true and resolution may treat scoped
 * models without an exception policy as baseline zero. A page that no longer
 * publishes the claim fails closed (`baselineZero: false`).
 */
export interface ConsolePrivacyResult {
  policies: ScopedPolicy[]
  baselineZero: boolean
}

function consoleBaselineZero(section: string): boolean {
  const text = stripTags(section).toLowerCase()
  if (!/following\s+exceptions?/.test(text)) return false
  // Inspect only the sentence that claims zero-retention. A negated claim
  // ("we do not follow a zero-retention policy") never confirms the baseline;
  // the live sentence's "do not ... training" is a training negation, not a
  // claim negation.
  const claim = text.split(/(?<=\.)\s+/).find((sentence) => /zero[- ]retention/.test(sentence))
  if (!claim) return false
  if (/\b(?:not|never|no\s+longer)\b[^.]*?(?:follow|offer|provide|apply|enforce|have)\b[^.]*?zero[- ]retention/.test(claim)) {
    return false
  }
  return /\b(?:follow|have|use|apply|enforce|provide|offer)\b[^.]{0,80}zero[- ]retention/.test(claim)
}

export function parseConsolePrivacy(
  html: string,
  options: ParseOptions = {},
): ConsolePrivacyResult {
  const tables = extractTables(html)
  const nameToId = parseNameToIdMap(tables, options.nameToId)
  const policies: ScopedPolicy[] = []
  const now = options.now ?? Date.now()
  const today = new Date(now).toISOString().slice(0, 10)

  const section = privacySection(html)
  const bullets = listItems(section)

  for (const bullet of bullets) {
    const sep = bullet.indexOf(":")
    if (sep <= 0) continue
    const subject = bullet.slice(0, sep).trim()
    const rest = bullet.slice(sep + 1).trim()

    const apiFamily = subject.match(/^(OpenAI|Anthropic|Mistral|Google|xAI)\s+(?:APIs?|endpoints?)\b/i)
    if (apiFamily) {
      const familyName = apiFamily[1].toLowerCase()
      const family = API_FAMILIES[familyName]
      if (!family) continue
      const { retention, training } = consoleRetention(rest, family)
      policies.push({
        providerID: "opencode",
        modelID: "*",
        family,
        name: subject,
        retention,
        training,
        reason: `Console privacy section (live ${today}): "${rest.slice(0, 200)}"`,
        source: "live",
      })
      continue
    }

    if (!looksLikeModelSubject(subject)) continue
    const id = toID(subject, nameToId)
    // Never fabricate an ID from the display name. Without the endpoints
    // table mapping we cannot safely apply a live policy to a catalog ID.
    if (!id) continue

    const { retention, training } = consoleRetention(rest)
    policies.push({
      providerID: "opencode",
      modelID: id,
      name: subject,
      retention,
      training,
      reason: `Console privacy section (live ${today}): "${rest.slice(0, 200)}"${retention === "unknown" ? "; bullet could not be classified, fail-closed" : ""}`,
      source: "live",
    })
  }

  const baselineZero = consoleBaselineZero(section)
  // The baseline sentence publishes the no-training half too ("do not use
  // your data for model training, with the following exceptions"): bullets
  // without their own training statement inherit `training: false`.
  const withTrainingAxis = baselineZero
    ? policies.map((policy) => (policy.training === undefined ? { ...policy, training: false } : policy))
    : policies
  return { policies: dedupePolicies(withTrainingAxis), baselineZero }
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

interface RawResponse {
  ok: true
  text: string
  fetchedAt: string
}

interface RawFailure {
  ok: false
  error: string
  fetchedAt: string
}

/**
 * Fetch one URL with a hard per-attempt deadline.
 *
 * `Promise.race` is deliberate: even a `fetchImpl` that ignores its abort
 * signal cannot hang the caller past the deadline. The external signal is
 * raced too, so cleanup aborts in-flight work immediately. Parsing is left to
 * the caller so one provider can combine several raw sources.
 */
async function fetchRaw(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RawResponse | RawFailure> {
  const fetchedAt = new Date().toISOString()
  const controller = new AbortController()
  const attemptTimeout =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(timeoutMs, 60_000)
      : 10_000

  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined

  const failure = (error: unknown): RawFailure => ({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    fetchedAt,
  })

  if (signal?.aborted) {
    controller.abort()
    return failure(new Error("aborted"))
  }

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error(`timed out after ${attemptTimeout}ms`))
    }, attemptTimeout)
  })

  const aborted = new Promise<never>((_, reject) => {
    if (!signal) return
    onAbort = () => {
      controller.abort()
      reject(new Error("aborted"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })

  const work = (async () => {
    const response = await fetchImpl(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`${url} returned ${response.status}`)
    return response.text()
  })()

  try {
    const text = await Promise.race([work, timeout, aborted])
    return { ok: true, text, fetchedAt }
  } catch (error) {
    return failure(error)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener("abort", onAbort)
  }
}

function failureResult(
  providerID: string,
  source: string,
  raw: RawFailure,
  error?: string,
): ProviderFetchResult {
  return {
    providerID,
    policies: [],
    source,
    fetchedAt: raw.fetchedAt,
    complete: false,
    error: error ?? raw.error,
  }
}

/**
 * Combine the Go sources into one provider result.
 *
 * The models API is the primary source: it publishes machine-readable
 * `go.zdr`/`go.training` flags per model ID. The docs privacy table is merged
 * on top (worst signal wins) so published conditional windows — such as the
 * DeepSeek footnote's monthly ZDR agreement — can only restrict, never widen,
 * the API's classification. The API's display names also seed the docs table's
 * name-to-ID mapping, which the redesigned docs page no longer ships itself.
 */
async function fetchGoProvider(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderFetchResult> {
  const [apiRaw, pageRaw] = await Promise.all([
    fetchRaw(GO_MODELS_API_URL, fetchImpl, timeoutMs, signal),
    fetchRaw(GO_PAGE_URL, fetchImpl, timeoutMs, signal),
  ])

  let apiPolicies: ScopedPolicy[] = []
  let nameToId = new Map<string, string>()
  const errors: string[] = []
  if (apiRaw.ok) {
    const parsed = parseGoModelsApi(apiRaw.text, { now: Date.now() })
    apiPolicies = parsed.policies
    nameToId = parsed.nameToId
    if (apiPolicies.length === 0) errors.push(`${GO_MODELS_API_URL} parsed zero policies`)
  } else {
    errors.push(`${GO_MODELS_API_URL}: ${apiRaw.error}`)
  }

  let pagePolicies: ScopedPolicy[] = []
  if (pageRaw.ok) {
    pagePolicies = parseGoPrivacy(pageRaw.text, { now: Date.now(), nameToId })
    if (pagePolicies.length === 0) errors.push(`${GO_PAGE_URL} parsed zero policies`)
  } else {
    errors.push(`${GO_PAGE_URL}: ${pageRaw.error}`)
  }

  const policies = mergeGoPolicies(pagePolicies, apiPolicies)
  const complete = policies.length > 0
  return {
    providerID: "opencode-go",
    policies,
    source: apiPolicies.length > 0 ? GO_MODELS_API_URL : GO_PAGE_URL,
    fetchedAt: (apiRaw.ok ? apiRaw.fetchedAt : pageRaw.ok ? pageRaw.fetchedAt : apiRaw.fetchedAt),
    complete,
    ...(complete ? {} : { error: errors.join("; ") || "parsed zero policies" }),
  }
}

/**
 * Merge the API's coarse retention classification with the docs row's
 * published duration.
 *
 * The API's `zdr` flag distinguishes only zero vs non-zero retention; the
 * docs publish the duration. When one side says `not-zdr` (retains,
 * duration unstated) and the other publishes exactly 30 days, both agree
 * the data is retained and the published duration is the precise truth —
 * this is precision, not widening, and it is what `maxRetentionDays`
 * evaluates against. A docs claim of `zero` against an API non-zero signal
 * IS a widening and never survives (worst wins), as does a dominant
 * training signal.
 */
function mergeRetention(api: Retention, doc: Retention): Retention {
  if ((api === "not-zdr" && doc === "30d") || (api === "30d" && doc === "not-zdr")) return "30d"
  return worstRetention(api, doc) ?? api
}

/**
 * Merge docs-table policies with API policies per model ID.
 *
 * Docs rows carry the richer published detail (durations, conditional
 * windows); the API is the authoritative zero/non-zero and training
 * classification. The worst signal wins on everything except the
 * not-zdr/30-day pair, where the published duration is the precise truth,
 * and a conditional window only survives when the merged classification
 * is still zero.
 */
function mergeGoPolicies(
  pagePolicies: readonly ScopedPolicy[],
  apiPolicies: readonly ScopedPolicy[],
): ScopedPolicy[] {
  const byId = new Map<string, ScopedPolicy>()
  for (const policy of pagePolicies) byId.set(policy.modelID, policy)
  const merged: ScopedPolicy[] = []
  for (const api of apiPolicies) {
    const doc = byId.get(api.modelID)
    byId.delete(api.modelID)
    if (!doc) {
      merged.push(api)
      continue
    }
    const retention = mergeRetention(api.retention, doc.retention)
    const training =
      api.training === true || doc.training === true
        ? true
        : (doc.training ?? api.training)
    const zeroish = retention === "zero"
    merged.push({
      ...doc,
      retention,
      training,
      source: "live",
      reason: `${api.reason}; ${doc.reason}`,
      ...(zeroish ? { validUntil: doc.validUntil, conditions: doc.conditions } : {}),
    })
  }
  for (const policy of byId.values()) merged.push(policy)
  return dedupePolicies(merged)
}

async function fetchConsoleProvider(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderFetchResult> {
  const raw = await fetchRaw(CONSOLE_PAGE_URL, fetchImpl, timeoutMs, signal)
  if (!raw.ok) return failureResult("opencode", CONSOLE_PAGE_URL, raw)
  const { policies, baselineZero } = parseConsolePrivacy(raw.text, { now: Date.now() })
  const complete = policies.length > 0
  return {
    providerID: "opencode",
    policies,
    source: CONSOLE_PAGE_URL,
    fetchedAt: raw.fetchedAt,
    complete,
    ...(complete ? {} : { error: "page parsed zero policies" }),
    ...(complete && baselineZero ? { baselineZero: true } : {}),
  }
}

/**
 * Fetch the live policy sources independently: the Go models API plus the Go
 * docs page for `opencode-go`, and the Console docs page for `opencode`. A
 * failure on one source is reported in that provider's `error` field and does
 * not discard the other provider's data. An empty parse is `complete: false`.
 */
export async function fetchRetentionPolicies(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
  signal?: AbortSignal,
): Promise<FetchResult> {
  const settled = await Promise.allSettled([
    fetchGoProvider(fetchImpl, timeoutMs, signal),
    fetchConsoleProvider(fetchImpl, timeoutMs, signal),
  ])

  const providerIDs = ["opencode-go", "opencode"]
  const providers: Record<string, ProviderFetchResult> = {}
  for (const [index, item] of settled.entries()) {
    const providerID = providerIDs[index]
    if (item.status === "fulfilled") {
      providers[providerID] = item.value
    } else {
      providers[providerID] = {
        providerID,
        policies: [],
        source: "",
        fetchedAt: new Date().toISOString(),
        complete: false,
        error: item.reason instanceof Error ? item.reason.message : String(item.reason),
      }
    }
  }
  const sources = Object.values(providers)
    .filter((provider) => provider.complete)
    .map((provider) => provider.source)
  return {
    providers,
    sources,
    fetchedAt: new Date().toISOString(),
    complete: providerIDs.every((providerID) => providers[providerID]?.complete === true),
  }
}
