/**
 * Adaptive watch policy helpers (pure functions, no I/O).
 *
 * Used by the host half of dsh-bili-lite and unit tests. Keep this module
 * dependency-free so it can be exercised with plain `node --test`.
 */

export const WATCH_DEFAULTS = Object.freeze({
  shortMaxMin: 5,
  mediumMaxMin: 15,
  subtitleCharsPerPage: 8000,
  probeTiles: 24,
  windowTiles: 16,
  detailFramesPerBatch: 12,
})

export const WATCH_LIMITS = Object.freeze({
  shortMaxMin: Object.freeze({ min: 1, max: 14 }),
  mediumMaxMin: Object.freeze({ min: 2, max: 60 }),
  subtitleCharsPerPage: Object.freeze({ min: 2000, max: 16000 }),
  probeTiles: Object.freeze({ min: 6, max: 36 }),
  windowTiles: Object.freeze({ min: 4, max: 24 }),
  detailFramesPerBatch: Object.freeze({ min: 1, max: 12 }),
})

const FIELD_LABELS = {
  shortMaxMin: '短视频上限',
  mediumMaxMin: '中视频上限',
  subtitleCharsPerPage: '单页字幕字数',
  probeTiles: '长片联络表格数',
  windowTiles: '中片联络表格数',
  detailFramesPerBatch: '单次高清关键帧上限',
}

const FIELD_KEYS = Object.keys(WATCH_DEFAULTS)

function clampInt(value, fallback, min, max) {
  let n = Number(value)
  if (!Number.isFinite(n)) n = fallback
  n = Math.round(n)
  return Math.max(min, Math.min(max, n))
}

/** Tolerant loader normalization: clamp out-of-range values and repair the cross-field rule. */
export function normalizeWatchPrefs(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const out = {}
  for (const key of FIELD_KEYS) {
    const lim = WATCH_LIMITS[key]
    out[key] = clampInt(src[key], WATCH_DEFAULTS[key], lim.min, lim.max)
  }
  if (out.mediumMaxMin <= out.shortMaxMin) {
    out.mediumMaxMin = Math.min(WATCH_LIMITS.mediumMaxMin.max, out.shortMaxMin + 1)
  }
  return out
}

/** Strict settings save validation: rejects non-integers, out-of-range values and short>=medium. */
export function validateWatchPrefs(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: '看片设置必须是一个对象' }
  const out = {}
  for (const key of FIELD_KEYS) {
    const lim = WATCH_LIMITS[key]
    const raw = input[key]
    const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN)
    if (!Number.isInteger(n)) return { ok: false, error: FIELD_LABELS[key] + '必须是整数' }
    if (n < lim.min || n > lim.max) return { ok: false, error: FIELD_LABELS[key] + '需在 ' + lim.min + '–' + lim.max + ' 之间' }
    out[key] = n
  }
  if (out.shortMaxMin >= out.mediumMaxMin) return { ok: false, error: '短视频上限必须小于中视频上限' }
  return { ok: true, value: out }
}

/** Duration-based default tier. Exact boundaries are inclusive: <= shortMax*60 is short, <= mediumMax*60 is medium. */
export function classifyVideoTier(durationSec, watchPrefs) {
  const prefs = normalizeWatchPrefs(watchPrefs)
  const d = Math.max(0, Number(durationSec) || 0)
  if (d <= prefs.shortMaxMin * 60) return 'short'
  if (d <= prefs.mediumMaxMin * 60) return 'medium'
  return 'long'
}

/**
 * direct: short (single-pass reading, paged if needed)
 * mapped: medium with subtitles within one page (full subtitles + a contact sheet)
 * staged: long, or medium whose subtitles exceed one page (probe first, windows on demand)
 */
export function chooseWatchMode(durationSec, subtitleChars, watchPrefs) {
  const prefs = normalizeWatchPrefs(watchPrefs)
  const tier = classifyVideoTier(durationSec, prefs)
  if (tier === 'short') return { tier, mode: 'direct' }
  if (tier === 'long') return { tier, mode: 'staged' }
  const chars = Math.max(0, Number(subtitleChars) || 0)
  return { tier, mode: chars > prefs.subtitleCharsPerPage ? 'staged' : 'mapped' }
}

/** Auto background transcription is only allowed for short/medium videos (<= mediumMaxMin); long videos require an explicit audio request. */
export function shouldAutoTranscribe(durationSec, watchPrefs) {
  const prefs = normalizeWatchPrefs(watchPrefs)
  const d = Number(durationSec) || 0
  return d > 0 && d <= prefs.mediumMaxMin * 60
}

// ---------- Unicode-safe slicing & paging ----------

let _graphemeSegmenter

/** Split into extended grapheme clusters; falls back to code points if Intl.Segmenter is unavailable. */
export function splitGraphemes(text) {
  const s = String(text ?? '')
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      if (!_graphemeSegmenter) _graphemeSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' })
      const out = []
      for (const seg of _graphemeSegmenter.segment(s)) out.push(seg.segment)
      return out
    }
  } catch { /* fall through to code points */ }
  return Array.from(s)
}

/** Replace lone UTF-16 surrogates with U+FFFD so JSON.stringify never carries an unpaired escape. */
export function sanitizeWellFormed(text) {
  const s = String(text ?? '')
  if (typeof s.toWellFormed === 'function') return s.toWellFormed()
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
}

export function isWellFormedText(text) {
  const s = String(text ?? '')
  if (typeof s.isWellFormed === 'function') return s.isWellFormed()
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)
}

export function graphemeLength(text) {
  return splitGraphemes(sanitizeWellFormed(text)).length
}

/**
 * Page a string by extended grapheme clusters. `offset` is a grapheme offset
 * (not UTF-16 code units). Prefer cutting after a newline when one exists in
 * the page budget, so paragraphs/lines stay intact.
 */
export function pageText(text, maxGraphemes, offset = 0) {
  const clean = sanitizeWellFormed(text)
  const gs = splitGraphemes(clean)
  const total = gs.length
  const budget = Math.max(1, Math.round(Number(maxGraphemes) || 1))
  const start = Math.max(0, Math.min(total, Math.floor(Number(offset) || 0)))
  let end = Math.min(total, start + budget)
  if (end < total) {
    let cut = -1
    for (let i = end - 1; i >= start; i--) {
      if (gs[i] === '\n') { cut = i + 1; break }
    }
    if (cut > start) end = cut
  }
  return {
    text: sanitizeWellFormed(gs.slice(start, end).join('')),
    start, end, total,
    shownGraphemes: end - start,
    done: end >= total,
    nextOffset: end < total ? end : null,
  }
}

/** Slice a bounded grapheme window, never splitting a cluster; mainly for safe previews/labels. */
export function sliceByGrapheme(text, maxGraphemes, offset = 0) {
  return pageText(text, maxGraphemes, offset)
}

/**
 * Page an array of `{text, ...meta}` items (subtitle/ASR lines) by extended
 * grapheme budget. A single oversized line is split at grapheme boundaries and
 * carries `partial:true`; its other metadata (from/to) is preserved. `start`
 * and the returned `next` are {line,offset} in the input array.
 */
export function pageLines(items, maxGraphemes, start = {}) {
  const arr = Array.isArray(items) ? items : []
  const budget = Math.max(1, Math.round(Number(maxGraphemes) || 1))
  let i = Math.max(0, Math.floor(Number(start?.line) || 0))
  let off = Math.max(0, Math.floor(Number(start?.offset) || 0))
  const out = []
  let used = 0
  while (i < arr.length && used < budget) {
    const raw = sanitizeWellFormed(arr[i]?.text ?? '')
    const gs = splitGraphemes(raw)
    if (off >= gs.length) { i++; off = 0; continue }
    const avail = budget - used
    const take = Math.min(avail, gs.length - off)
    const chunk = sanitizeWellFormed(gs.slice(off, off + take).join(''))
    const item = { ...arr[i], text: chunk }
    if (take < gs.length - off) item.partial = true
    else delete item.partial
    out.push(item)
    used += take
    off += take
    if (off >= gs.length) { i++; off = 0 } else break
  }
  const done = i >= arr.length
  return {
    lines: out,
    next: done ? null : { line: i, offset: off },
    done,
    shownLines: out.length,
    totalLines: arr.length,
    shownGraphemes: used,
  }
}

// ---------- Opaque cursor tokens ----------

const CURSOR_PREFIX = 'blc1.'

export function encodeCursor(payload) {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeCursor(token) {
  if (typeof token !== 'string' || !token.startsWith(CURSOR_PREFIX)) return { ok: false, error: 'cursor_invalid' }
  try {
    const raw = token.slice(CURSOR_PREFIX.length)
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) return { ok: false, error: 'cursor_invalid' }
    const obj = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'cursor_invalid' }
    if (obj.v !== 1 || typeof obj.bvid !== 'string' || typeof obj.field !== 'string' || typeof obj.sourceSig !== 'string') return { ok: false, error: 'cursor_invalid' }
    return { ok: true, value: obj }
  } catch { return { ok: false, error: 'cursor_invalid' } }
}
