// dsh-bili-lite —— host half
// 轻量 B 站“看片”插件：3 个只读工具 + 侧边栏 UI 的同源接口 + 归档/缓存管理。
// 取数来自随附的第三方 MIT 组件（许可见 python/LICENSE-bilibili-mcp.txt 与 LICENSE-c1overzz.txt）。
// 设计见项目档案《dsh-bili-lite：B站轻量看片插件设计》。
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync, copyFileSync, appendFileSync, unlinkSync, renameSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { loadHostDeps } from './lib/hostdeps.mjs'
import { loginStart, loginPoll, saveCredential, renderQrPng, hardenDir } from './lib/login.mjs'
import { randomUUID, createHash } from 'node:crypto'
import { bootstrapVenv, checkVenvReady, readSetupState } from './lib/bootstrap.mjs'
import {
  WATCH_DEFAULTS, WATCH_LIMITS, normalizeWatchPrefs, validateWatchPrefs,
  classifyVideoTier, chooseWatchMode, shouldAutoTranscribe, pageText, pageLines, sliceByGrapheme, splitGraphemes,
  graphemeLength, sanitizeWellFormed, isWellFormedText, encodeCursor, decodeCursor,
} from './lib/watch-policy.mjs'
import {
  defaultBriefPresets, normalizeBriefPresets, validateBriefPresets, BRIEF_PRESET_LIMITS,
} from './lib/brief-presets.mjs'

const execFileP = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const MARK = '___BILI_JSON___'

export const name = 'dsh-bili-lite'
export const inject = ['webServer', 'tools', 'sessionController']

const hostDeps = await loadHostDeps()
const defineTool = hostDeps.defineTool

// Portable defaults: ~/.dsh-bili-lite/{cache,archive}; env vars win, then an optional
// ~/.dsh-bili-lite/paths.json (never shipped) can point cache/archive elsewhere.
const HOME_DIR = homedir()
const BASE_DIR = join(HOME_DIR, '.dsh-bili-lite')
function readPathOverrides() {
  try {
    const j = JSON.parse(readFileSync(join(BASE_DIR, 'paths.json'), 'utf8'))
    return { cache: typeof j?.cache === 'string' ? j.cache : '', archive: typeof j?.archive === 'string' ? j.archive : '' }
  } catch { return { cache: '', archive: '' } }
}
const _PATH_OVERRIDES = readPathOverrides()
const CACHE = process.env.DSH_BILI_LITE_CACHE || _PATH_OVERRIDES.cache || join(BASE_DIR, 'cache')
const ARCHIVE_ROOT = process.env.DSH_BILI_LITE_ARCHIVE || _PATH_OVERRIDES.archive || join(BASE_DIR, 'archive')
const PY_SRC = join(HERE, 'python')
const PY_DIR = join(CACHE, 'python')
const VENV_PY = join(CACHE, 'venv', 'Scripts', 'python.exe')
const PREFS_FILE = join(CACHE, 'prefs.json')
const RUNTIME_STATE = join(CACHE, 'venv-setup.json')
const AUTH_DIR = join(CACHE, 'auth')
const AUTH_FILE = join(AUTH_DIR, 'bili_credential.json')
const TMP = join(CACHE, 'tmp')
const THUMBS = join(CACHE, 'thumbs')
const TRANS = join(CACHE, 'transcripts')
const FRAMES = join(CACHE, 'frames')
const STATE = join(CACHE, 'state')
const VIDEOS = join(ARCHIVE_ROOT, 'videos')
const LOG = join(CACHE, 'dsh-bili-lite.log')

const TTL_MS = { tmp: 24 * 3600e3, transcripts: 7 * 24 * 3600e3, frames: 7 * 24 * 3600e3, thumbs: 30 * 24 * 3600e3 }
const CACHE_BUDGET = 500 * 1024 * 1024
const HAM_THRESHOLD = 8
const KW_AUDIO = ['纯享', '助眠', '电台', 'asmr']
const DEFAULT_FRAME_PREFS = { minFrames: 4, maxFrames: 8 }
const FRAME_LIMITS = { minLow: 1, minHigh: 12, maxLow: 1, maxHigh: 24 }
function normalizeFramePrefs(input) {
  const src = input && typeof input === 'object' ? input : {}
  let min = Math.round(Number(src.minFrames))
  let max = Math.round(Number(src.maxFrames))
  if (!Number.isFinite(min)) min = DEFAULT_FRAME_PREFS.minFrames
  if (!Number.isFinite(max)) max = DEFAULT_FRAME_PREFS.maxFrames
  min = Math.max(FRAME_LIMITS.minLow, Math.min(FRAME_LIMITS.minHigh, min))
  max = Math.max(FRAME_LIMITS.maxLow, Math.min(FRAME_LIMITS.maxHigh, max))
  if (min > max) max = min
  return { minFrames: min, maxFrames: max }
}
function validateFramePrefs(input) {
  const b = input && typeof input === 'object' ? input : {}
  const min = Number(b.minFrames); const max = Number(b.maxFrames)
  if (!Number.isInteger(min) || !Number.isInteger(max)) return { ok: false, error: '取帧数量必须是整数' }
  if (min < FRAME_LIMITS.minLow || min > FRAME_LIMITS.minHigh) return { ok: false, error: '最少取帧数需在 1–12 之间' }
  if (max < FRAME_LIMITS.maxLow || max > FRAME_LIMITS.maxHigh) return { ok: false, error: '最多取帧数需在 1–24 之间' }
  if (min > max) return { ok: false, error: '最少取帧数不能大于最多取帧数' }
  return { ok: true, value: { minFrames: min, maxFrames: max } }
}
function loadPrefs() {
  let raw = {}
  try { raw = JSON.parse(readFileSync(PREFS_FILE, 'utf8')) || {} } catch { raw = {} }
  let watchSrc = raw?.watch ?? raw?.watchPrefs
  // v0.1.1 migration: the old default of 6 HD frames made long drama viewing too sparse; bump only the untouched old default.
  if (watchSrc && typeof watchSrc === 'object' && raw.watchVersion !== 2 && Number(watchSrc.detailFramesPerBatch) === 6) {
    watchSrc = { ...watchSrc, detailFramesPerBatch: WATCH_DEFAULTS.detailFramesPerBatch }
  }
  return {
    frame: normalizeFramePrefs(raw),
    watch: normalizeWatchPrefs(watchSrc),
    presets: normalizeBriefPresets(raw?.briefPresets),
  }
}
function savePrefs(frame, watch, presets) {
  mkdirSync(CACHE, { recursive: true })
  let resolvedPresets = presets
  if (resolvedPresets === undefined) {
    try { resolvedPresets = JSON.parse(readFileSync(PREFS_FILE, 'utf8'))?.briefPresets } catch { resolvedPresets = undefined }
  }
  const payload = {
    ...normalizeFramePrefs(frame),
    watch: normalizeWatchPrefs(watch),
    watchVersion: 2,
    briefPresets: normalizeBriefPresets(resolvedPresets),
    updatedAt: new Date().toISOString(),
  }
  const tmp = PREFS_FILE + '.tmp-' + process.pid + '-' + Date.now()
  writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
  try { renameSync(tmp, PREFS_FILE) } catch (e) { try { unlinkSync(tmp) } catch { } ; throw e }
}

function log(msg) {
  try {
    mkdirSync(CACHE, { recursive: true })
    let s = String(msg)
    // never let a credential value reach the log file
    try {
      const c = JSON.parse(readFileSync(AUTH_FILE, 'utf8'))
      for (const k of ['sessdata', 'bili_jct', 'buvid3', 'dedeuserid']) { const v = String(c[k] || ''); if (v.length > 6) s = s.split(v).join('***') }
    } catch { }
    appendFileSync(LOG, new Date().toISOString() + ' ' + s + '\n')
  } catch { }
}

function ensureLayout() {
  for (const d of [CACHE, PY_DIR, AUTH_DIR, TMP, THUMBS, TRANS, FRAMES, STATE, VIDEOS]) mkdirSync(d, { recursive: true })
  for (const f of ['runner.py', 'mcp_server.py', 'requirements.txt']) {
    const src = join(PY_SRC, f); const dst = join(PY_DIR, f)
    try {
      if (!existsSync(dst) || !readFileSync(src).equals(readFileSync(dst))) copyFileSync(src, dst)
    } catch (e) { log('sync python failed: ' + e.message) }
  }
  // credential directory: only the current user may enter; remove any stale QR images
  try { hardenDir(AUTH_DIR) } catch { }
  try { for (const f of readdirSync(AUTH_DIR)) if (/^qr.*\.png$/i.test(f)) unlinkSync(join(AUTH_DIR, f)) } catch { }
}

// First-run runtime setup: reuse DSH's bundled Python to create a private venv in
// the cache dir and install the small set of pip requirements. Runs at most once
// per process; tool calls made while it is still installing get a friendly hint.
const runtime = { status: existsSync(VENV_PY) ? 'checking' : 'missing', promise: null, error: '' }
function runtimeSetupHint() {
  const st = runtime.status
  if (st === 'installing') return '运行环境正在准备中（首次使用自动安装 Python 依赖，约 210 MB，通常 1–3 分钟），请稍后重试。'
  if (st === 'error') return '运行环境准备失败：' + (runtime.error || 'unknown') + '。可在 DSH 日志或缓存目录查看 venv-setup.json，或设置环境变量 DSH_BILI_LITE_PYTHON 指向 Python 3.9+ 后重试。'
  return '运行环境尚未就绪，正在准备，请稍后重试。'
}
function ensureRuntime() {
  if (runtime.promise) return runtime.promise
  if (checkVenvReady(VENV_PY)) { runtime.status = 'ready'; return null }
  runtime.status = 'installing'
  log('runtime setup started')
  runtime.promise = bootstrapVenv({ cacheRoot: CACHE, pythonSrcDir: PY_DIR, stateFile: RUNTIME_STATE, logFn: (m) => log(m) })
    .then((r) => {
      if (r.ok) { runtime.status = 'ready'; runtime.error = '' } else { runtime.status = 'error'; runtime.error = String(r.error || 'unknown') }
    })
    .catch((e) => { runtime.status = 'error'; runtime.error = String(e?.message || e) })
    .finally(() => { runtime.promise = null })
  return runtime.promise
}

function friendlyAuthError(s) {
  const t = String(s || '')
  if (/未登录|bili_login|请先登录|扫码登录/.test(t)) return '需要登录：请在侧边栏「轻量看B站 → 设置」里扫码登录'
  return safeSlice(t, 300)
}

function normBvid(raw) {
  const s = String(raw || '').trim()
  const m = /BV[0-9A-Za-z]{10}/.exec(s)
  return m ? m[0] : ''
}

function parseMarker(stdout) {
  const lines = String(stdout || '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]
    if (l.startsWith(MARK)) { try { return JSON.parse(l.slice(MARK.length)) } catch { return null } }
  }
  return null
}

async function runPy(cmd, args, timeoutMs = 180000) {
  if (!existsSync(VENV_PY) || runtime.status === 'missing' || runtime.status === 'checking' || runtime.status === 'installing' || runtime.status === 'error') {
    if (runtime.status === 'missing' || runtime.status === 'checking' || runtime.status === 'error') {
      if (!runtime.promise) { ensureRuntime().catch(() => { }) }
    }
    if (!existsSync(VENV_PY) || !checkVenvReady(VENV_PY)) return { ok: false, error: runtimeSetupHint() }
    runtime.status = 'ready'
  }
  try {
    const { stdout } = await execFileP(VENV_PY, [join(PY_DIR, 'runner.py'), cmd, JSON.stringify(args || {})], {
      env: { ...process.env, BILI_CRED_FILE: AUTH_FILE, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      timeout: timeoutMs, maxBuffer: 96 * 1024 * 1024, windowsHide: true,
    })
    const r = parseMarker(stdout)
    if (!r) return { ok: false, error: 'no result from python: ' + safeTail(stdout || '', 300) }
    return r
  } catch (e) {
    const out = parseMarker(e.stdout || '')
    if (out) return out
    return { ok: false, error: 'python failed: ' + safeSlice(e.message || String(e), 300) + ' ' + safeTail(e.stderr || '', 300) }
  }
}

function hamHex(a, b) {
  try { let x = BigInt('0x' + a) ^ BigInt('0x' + b); let n = 0; while (x) { n += Number(x & 1n); x >>= 1n } return n } catch { return 64 }
}

// Build candidate timestamps for auto frame sampling. Prefer visual change points,
// then top up with evenly spaced timestamps when there are fewer change points than
// requested (so a short/quiet video still yields the user's minimum count).
function pickAutoFrameTimes(changeTimes, duration, targetCount, extra = 2) {
  const target = Math.max(1, Math.min(24, Math.round(Number(targetCount)) || 1))
  const want = Math.min(24, target + Math.max(0, extra))
  const ct = [...new Set((Array.isArray(changeTimes) ? changeTimes : []).map(Number).filter((t) => Number.isFinite(t) && t >= 0))].sort((a, b) => a - b)
  let picks = []
  if (ct.length > want) for (let i = 0; i < want; i++) picks.push(ct[Math.round(i * (ct.length - 1) / (want - 1))])
  else picks = [...ct]
  const dur = Number(duration) || 0
  if (dur > 0 && picks.length < want) {
    const step = dur / (want + 1)
    const gap = Math.max(0.35, step * 0.3)
    for (let i = 1; i <= want && picks.length < want; i++) {
      const t = Math.round(i * step * 10) / 10
      if (t <= 0 || t >= dur) continue
      if (picks.some((x) => Math.abs(Number(x) - t) < gap)) continue
      picks.push(t)
    }
  }
  const uniq = [...new Set(picks.map((x) => Math.round(Number(x) * 10) / 10).filter(Number.isFinite))].sort((a, b) => a - b)
  if (uniq.length > want) {
    const out = []
    for (let i = 0; i < want; i++) out.push(uniq[Math.round(i * (uniq.length - 1) / (want - 1))])
    return out
  }
  return uniq
}

// ---------- text paging helpers ----------
function hashText(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16)
}
function subtitleSourceSig(lines) {
  const arr = Array.isArray(lines) ? lines : []
  return hashText(JSON.stringify(arr.map((l) => ({ from: l?.from, to: l?.to, text: String(l?.text ?? '') }))))
}
function graphemeCountOfLines(lines) {
  let n = 0
  for (const ln of Array.isArray(lines) ? lines : []) n += graphemeLength(ln?.text ?? '')
  return n
}
function asrSourceSig(segments) {
  return hashText(JSON.stringify((Array.isArray(segments) ? segments : []).map((s) => ({ from: s?.from, to: s?.to, text: String(s?.text ?? '') }))))
}
function normalizeAsrSegments(segments) {
  return (Array.isArray(segments) ? segments : []).map((s) => ({ from: s?.from, to: s?.to, text: sanitizeWellFormed(s?.text ?? '') }))
}
function pageMeta({ shownChars, totalChars, done, shownLines, totalLines, shownSegments, totalSegments }) {
  const p = { shownChars, totalChars, done }
  if (shownLines !== undefined) { p.shownLines = shownLines; p.totalLines = totalLines }
  if (shownSegments !== undefined) { p.shownSegments = shownSegments; p.totalSegments = totalSegments }
  return p
}
function safeSlice(s, n) {
  const gs = splitGraphemes(sanitizeWellFormed(String(s ?? '')))
  return gs.slice(0, Math.max(1, Math.floor(Number(n) || 1))).join('')
}
function safeTail(s, n) {
  const gs = splitGraphemes(sanitizeWellFormed(String(s ?? '')))
  return gs.slice(-Math.max(1, Math.round(Number(n) || 1))).join('')
}

// ---------- archive ----------
function slugTitle(t) {
  const s = sliceByGrapheme(sanitizeWellFormed(String(t || 'untitled')).replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim(), 20).text
  return s || 'untitled'
}
function monthKey(d = new Date()) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
}
function safeSid(sid) { return String(sid || 'default').replace(/[^A-Za-z0-9_-]/g, '_') }
// each session's watched videos live under its own folder: videos/<sessionId>/<YYYY-MM>/<bvid>_<title>/
function sessionVideos(sid) { return join(VIDEOS, safeSid(sid)) }
function findArchiveDir(sessionId, bvid) {
  const root = sessionVideos(sessionId)
  let months = []
  try { months = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { return null }
  for (const m of months) {
    let dirs = []
    try { dirs = readdirSync(join(root, m), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { continue }
    for (const d of dirs) if (d.startsWith(bvid + '_')) return { dir: join(root, m, d), month: m }
  }
  return null
}
function readMeta(dir) { try { return JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) } catch { return null } }
function listArchives() {
  const out = []
  let sessions = []
  try { sessions = readdirSync(VIDEOS, { withFileTypes: true }).filter((e) => e.isDirectory() && !/^\d{4}-\d{2}$/.test(e.name)).map((e) => e.name) } catch { return out }
  for (const sid of sessions) {
    let months = []
    try { months = readdirSync(join(VIDEOS, sid), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { continue }
    for (const m of months) {
      let dirs = []
      try { dirs = readdirSync(join(VIDEOS, sid, m), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { continue }
      for (const d of dirs) {
        const dir = join(VIDEOS, sid, m, d)
        try { const meta = readMeta(dir); if (meta && meta.bvid) out.push({ month: m, dir, meta, sessionId: sid }) } catch { }
      }
    }
  }
  return out
}

function ensureArchive(basic, audioFirst, visualOk, sessionId) {
  const bvid = normBvid(basic.bvid)
  if (!bvid) throw new Error('bilibili returned an invalid bvid')
  let found = findArchiveDir(sessionId, bvid)
  let dir, month
  if (found) { dir = found.dir; month = found.month } else {
    month = monthKey()
    dir = join(sessionVideos(sessionId), month, bvid + '_' + slugTitle(basic.title))
    mkdirSync(dir, { recursive: true })
  }
  const now = new Date().toISOString()
  const old = readMeta(dir) || {}
  // if the visual scan failed this time, keep a previous audio-first verdict instead of downgrading it
  let af = audioFirst || { value: false, reasons: [] }
  if (!af.value && old.audioFirst && old.audioFirst.value && !visualOk) af = old.audioFirst
  const meta = {
    bvid, title: basic.title || old.title || '', url: 'https://www.bilibili.com/video/' + bvid,
    up: basic.author || '', duration: basic.duration || 0, tname: basic.tname || '', month,
    sessionId: String(sessionId || ''), sessionTitle: old.sessionTitle || '',
    firstSeen: old.firstSeen || now, lastSeen: now,
    audioFirst: af,
    thumb: old.thumb || '', thumbMime: old.thumbMime || '',
  }
  try { writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8') } catch (e) { log('write meta failed ' + e.message) }
  return { dir, month, meta, hasBrief: existsSync(join(dir, 'brief.md')) }
}

function saveThumb(bvid, img, sessionId) {
  try {
    if (!img || !img.data) return
    for (const f of readdirSync(THUMBS)) if (f.startsWith(bvid + '.')) { try { unlinkSync(join(THUMBS, f)) } catch { } }
    const ext = /png/i.test(img.mimeType || '') ? '.png' : /webp/i.test(img.mimeType || '') ? '.webp' : '.jpg'
    const name = bvid + ext
    writeFileSync(join(THUMBS, name), Buffer.from(img.data, 'base64'))
    const found = findArchiveDir(sessionId, bvid)
    if (found) {
      const meta = readMeta(found.dir) || {}
      meta.thumb = name; meta.thumbMime = img.mimeType || 'image/jpeg'
      writeFileSync(join(found.dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
    }
  } catch (e) { log('save thumb failed ' + e.message) }
}

function writeTranscript(bvid, data) {
  try { writeFileSync(join(TRANS, bvid + '.json'), JSON.stringify({ at: Date.now(), ...data }), 'utf8') } catch { }
}
function readTranscript(bvid) {
  try { return JSON.parse(readFileSync(join(TRANS, bvid + '.json'), 'utf8')) } catch { return null }
}

// ---------- audio-first ----------
// B 站音乐区主分区 tid=3；常见音乐子分区：28 原创音乐、29 音乐现场、30 音乐综合、31 翻唱、59 演奏、130 音乐综合、193 MV、194 音乐讲座、243 乐评盘点
const MUSIC_TIDS = new Set([3, 28, 29, 30, 31, 59, 130, 193, 194, 243])
function decideAudioFirst(basic, visual) {
  const reasons = []
  const d = Number(basic.duration) || 0
  const visualOk = visual && Number(visual.sampled) > 0 && visual.error === undefined
  if (visualOk && visual.changes < 3 && d > 300) reasons.push(`换画面 ${visual.changes} 次（<3）且时长 ${Math.round(d)}s（>300s）`)
  const tid = Number(basic.tid) || 0
  const tname = String(basic.tname || '')
  const tparent = String(basic.tparent || '')
  if (MUSIC_TIDS.has(tid) || /音乐|翻唱|演奏/.test(tname) || tparent === '音乐') reasons.push('分区：' + (tname || tparent || '音乐区') + ' (tid ' + tid + ')')
  const hay = [basic.title, basic.description, (basic.tags || []).join(' ')].join(' ').toLowerCase()
  for (const kw of KW_AUDIO) if (hay.includes(kw)) reasons.push('关键词：' + kw)
  return { value: reasons.length > 0, reasons, visualOk }
}

// ---------- cleanup ----------
function walkFiles(dir, out = []) {
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walkFiles(p, out); else { try { const s = statSync(p); out.push({ path: p, size: s.size, mtimeMs: s.mtimeMs }) } catch { } }
    }
  } catch { }
  return out
}

function cleanupNow() {
  const now = Date.now()
  const res = { tmp: 0, transcripts: 0, frames: 0, thumbs: 0, evicted: 0, errors: 0 }
  try { for (const f of walkFiles(TMP)) if (now - f.mtimeMs > TTL_MS.tmp) { try { rmSync(f.path, { force: true }); res.tmp++ } catch { res.errors++ } } } catch { }
  try {
    for (const f of readdirSync(TRANS)) {
      try { const p = join(TRANS, f); if (now - statSync(p).mtimeMs > TTL_MS.transcripts) { unlinkSync(p); res.transcripts++ } } catch { res.errors++ }
    }
  } catch { }
  try {
    for (const d of readdirSync(FRAMES)) {
      try { const p = join(FRAMES, d); if (now - statSync(p).mtimeMs > TTL_MS.frames) { rmSync(p, { recursive: true, force: true }); res.frames++ } } catch { res.errors++ }
    }
  } catch { }
  try {
    for (const f of readdirSync(THUMBS)) {
      try { const p = join(THUMBS, f); if (now - statSync(p).mtimeMs > TTL_MS.thumbs) { unlinkSync(p); res.thumbs++ } } catch { res.errors++ }
    }
  } catch { }
  // budget
  try {
    const pool = [...walkFiles(THUMBS), ...walkFiles(TRANS), ...walkFiles(FRAMES)]
    let total = pool.reduce((a, b) => a + b.size, 0)
    if (total > CACHE_BUDGET) {
      pool.sort((a, b) => a.mtimeMs - b.mtimeMs)
      const target = CACHE_BUDGET * 0.8
      for (const f of pool) { if (total <= target) break; try { rmSync(f.path, { force: true }); total -= f.size; res.evicted++ } catch { } }
    }
  } catch { }
  log('cleanup ' + JSON.stringify(res))
  return res
}

// ---------- tools ----------
const textOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
}
const imageOutput = {
  schema: { type: 'object', properties: {}, additionalProperties: true },
  render: (_args, value) => {
    const src = value && typeof value === 'object' ? value : { value }
    const { image, images, ...rest } = src
    const parts = [{ type: 'text', text: JSON.stringify(rest, null, 2) }]
    const refs = [...(image ? [image] : []), ...(Array.isArray(images) ? images : [])]
    for (const ref of refs) parts.push({ type: 'image', attachment: ref })
    return parts
  },
}

const CUT = { desc: 2000, comment: 300, subtitle: 20000 }
const BRIEF_GUIDANCE = { section: 'dsh-bili-lite-brief', order: 'MCP_SERVERS', text: '【dsh-bili-lite 简报约定】看过视频后，请调用 bili_brief 写一份给人看的简报。不要硬套固定模板：可先调用 bili_brief(bvid)（不带 markdown）查看可用的简报格式预设，挑一个适合这条视频的 preset；也可以不选 preset，按自己的理解自由写。搞笑/娱乐/音乐短视频就写笑点、氛围或推荐，不要硬把段子拆成手法论文；剧情/知识/教程等有相应价值时再用对应预设。引用原话请带时间戳；没看全、没听清、字幕/转写可能错字要如实说明；不要编造没看到的画面或没听到的声音。' }

export function apply(ctx) {
  ensureLayout()
  const loadedPrefs = loadPrefs()
  let framePrefs = loadedPrefs.frame
  let watchPrefs = loadedPrefs.watch
  let briefPresets = loadedPrefs.presets
  ensureRuntime()
  cleanupNow()
  const authState = { loggedIn: null, username: '', uid: '' } // null = unknown; username/uid filled by checkAuth()
  async function checkAuth() {
    if (!existsSync(AUTH_FILE)) { authState.loggedIn = false; authState.username = ''; authState.uid = ''; return { loggedIn: false, username: '', uid: '', detail: '未登录' } }
    const r = await runPy('whoami', {})
    const raw = String(r.text || '')
    let j = null; try { j = JSON.parse(raw) } catch { }
    const ok = !!(j && j.logged_in === true)
    authState.loggedIn = ok
    authState.username = ok ? String(j.username || '') : ''
    authState.uid = ok ? String(j.uid || '') : ''
    return { loggedIn: ok, username: authState.username, uid: authState.uid, detail: safeSlice(raw.replace(/bili_login/g, '面板扫码登录'), 300) || String(r.error || '') }
  }
  let cleanupTimer = null
  try { cleanupTimer = setInterval(() => { try { cleanupNow() } catch { } }, 24 * 3600e3); cleanupTimer.unref?.() } catch { }
  // if a credential is already on disk, resolve the account nickname/uid shortly after startup (cached in authState)
  if (existsSync(AUTH_FILE)) { try { const t = setTimeout(() => { checkAuth().catch(() => { }) }, 1500); t.unref?.() } catch { } }
  // diagnostic: which local speech-to-text providers does the Host expose? (logged once)
  try { const t = setTimeout(() => { try { const st = ctx.get('speechToText'); if (st?.snapshot) { const s = st.snapshot(); log('speechToText providers: ' + JSON.stringify(s.providers.map((p) => ({ id: String(p.id), name: p.name, location: p.location, phase: p.preparation?.phase })))) } else log('speechToText service not available') } catch (e) { log('speechToText probe failed: ' + (e?.message || e)) } }, 3000); t.unref?.() } catch { }

  // Background/incremental ASR: bili_video returns immediately; audio pages can be read as they become ready.
  const ASR_VERSION = 2
  const asrJobs = new Map()
  function readAsrCache(bvid) {
    try {
      const c = JSON.parse(readFileSync(join(TRANS, bvid + '.asr.json'), 'utf8'))
      if (c && c.text != null && c.v === ASR_VERSION && (Date.now() - Number(c.at || 0)) < TTL_MS.transcripts) return c
    } catch { }
    return null
  }
  function readPartialAsr(bvid) {
    try {
      const c = JSON.parse(readFileSync(join(TRANS, bvid + '.asr.partial.json'), 'utf8'))
      if (c && c.v === ASR_VERSION && Array.isArray(c.segments) && (Date.now() - Number(c.at || 0)) < TTL_MS.transcripts) return c
    } catch { }
    return null
  }
  function writePartialAsr(bvid, job) {
    try {
      writeFileSync(join(TRANS, bvid + '.asr.partial.json'), JSON.stringify({ v: ASR_VERSION, partial: true, at: Date.now(), bvid, seconds: job.seconds || 0, segments: job.segments, text: job.text || '', done: job.done || 0, total: job.total || 0 }), 'utf8')
    } catch { }
  }
  function probeAsrProvider() {
    const service = ctx.get ? ctx.get('speechToText') : null
    if (!service || typeof service.snapshot !== 'function') return { status: 'unavailable', engine: 'none', reason: '宿主 speechToText 服务不可用：请在 DSH 开启语音输入（本机 SenseVoice）' }
    let snap; try { snap = service.snapshot() } catch (e) { return { status: 'error', engine: 'none', error: '读取语音服务状态失败：' + safeSlice(String(e?.message || e), 200) } }
    const providers = Array.isArray(snap?.providers) ? snap.providers : []
    const locals = providers.filter((p) => p.location === 'host-local' || p.location === 'local')
    const p = locals.find((x) => /sensevoice/i.test(String(x.id))) || locals[0] || null
    if (!p) return { status: 'unavailable', engine: 'none', reason: '没有已注册的本机语音识别 provider：请在 DSH「模型管理 → 语音识别」确认本机 SenseVoice 已启用' }
    const phase = p.preparation?.phase || 'unprepared'
    if (phase === 'failed') return { status: 'error', engine: 'sensevoice', phase, error: '语音模型准备失败：' + safeSlice(String(p.preparation?.message || 'unknown'), 200) }
    if (phase === 'unavailable') return { status: 'unavailable', engine: 'sensevoice', phase, reason: '本机语音识别不可用：' + String(p.preparation?.reason || '') }
    if (!['ready', 'standby', 'waking'].includes(phase)) {
      if (['unprepared', 'cancelled'].includes(phase) || !p.preparation) { try { service.prepare(String(p.id)) } catch (e) { return { status: 'error', engine: 'sensevoice', error: '启动语音模型准备失败：' + safeSlice(String(e?.message || e), 200) } } }
      const prep = p.preparation || {}
      return { status: 'preparing', engine: 'sensevoice', providerId: String(p.id), provider: p.name || '', phase: prep.phase || phase, note: '本机语音识别模型尚未就绪（首次约需下载 239MB）；已请求宿主开始准备，稍后再看 audio。', ...(prep.totalBytes ? { progress: { doneBytes: prep.completedBytes || 0, totalBytes: prep.totalBytes } } : {}) }
    }
    return { status: 'ready', service, p }
  }
  function asrPublic(job) {
    return {
      status: job.state === 'done' ? 'ok' : job.state === 'error' ? 'error' : 'preparing', engine: 'sensevoice-small', source: 'local-asr',
      providerId: String(job.p?.id || ''), provider: job.p?.name || 'SenseVoiceSmall',
      progress: { done: Number(job.done) || 0, total: Number(job.total) || 0, state: job.state, phase: job.phase || 'transcribing' },
      ...(job.error ? { error: job.error } : {}),
      note: '本机 SenseVoiceSmall 识别（DSH speechToText）；按静音切成约 7–12 秒的段，时间戳为段级；歌词/歌声可能错词。',
    }
  }
  async function runAsrWorker(job, bvid) {
    let meta = null
    try {
      job.phase = 'getting_audio'
      const r = await runPy('audio_chunks', { bvid }, 360000)
      if (!r.ok) throw new Error('取音频/解码失败：' + safeSlice(String(r.error || 'unknown'), 200))
      meta = JSON.parse(r.text || '{}')
      const chunks = Array.isArray(meta.chunks) ? meta.chunks : []
      if (!chunks.length) throw new Error('音频切段为空')
      job.seconds = Number(meta.seconds) || 0
      job.total = chunks.length
      job.phase = 'transcribing'
      const startAt = Math.min(Number(job.done) || 0, chunks.length)
      for (let i = startAt; i < chunks.length; i++) {
        const ch = chunks[i]
        const buf = readFileSync(ch.path)
        const spec = job.service.resolve({ audio: new Uint8Array(buf), providerId: job.p.id, language: 'auto' })
        const tr = await job.service.transcribe(spec, AbortSignal.timeout(180000))
        const text = String(tr?.text || '').trim()
        if (text) { job.segments.push({ from: ch.from, to: ch.to, text }); job.texts.push(text) }
        job.done = i + 1
        job.text = job.texts.join('\n')
        if (job.done === 1 || job.done % 10 === 0 || job.done === chunks.length) writePartialAsr(bvid, job)
      }
      job.state = 'done'
      try {
        writeFileSync(join(TRANS, bvid + '.asr.json'), JSON.stringify({ v: ASR_VERSION, at: Date.now(), bvid, engine: 'sensevoice-small', seconds: job.seconds, segments: job.segments, text: job.text }), 'utf8')
        try { unlinkSync(join(TRANS, bvid + '.asr.partial.json')) } catch { }
      } catch { }
    } catch (e) {
      job.state = 'error'
      job.error = safeSlice(String(e?.message || e), 300)
      writePartialAsr(bvid, job)
    } finally {
      if (meta?.dir) { try { rmSync(meta.dir, { recursive: true, force: true }) } catch { } }
    }
  }
  function ensureAsrJob(bvid) {
    const cache = readAsrCache(bvid)
    if (cache) return { kind: 'cache', cache }
    const existing = asrJobs.get(bvid)
    if (existing) return { kind: 'job', job: existing }
    const prov = probeAsrProvider()
    if (prov.status !== 'ready') return { kind: 'status', value: prov }
    const partial = readPartialAsr(bvid) || {}
    const segments = Array.isArray(partial.segments) ? partial.segments : []
    const job = {
      state: 'running', phase: 'transcribing', done: Number(partial.done) || 0, total: Number(partial.total) || 0,
      segments: [...segments], texts: segments.map((s) => String(s?.text || '')), text: partial.text || '', seconds: partial.seconds || 0,
      service: prov.service, p: prov.p, startedAt: Date.now(), error: '',
    }
    asrJobs.set(bvid, job)
    runAsrWorker(job, bvid).catch(() => { })
    return { kind: 'job', job }
  }
  function asrCompactStatus(bvid) {
    const res = ensureAsrJob(bvid)
    if (res.kind === 'status') return { ...res.value, source: 'local-asr' }
    if (res.kind === 'cache') {
      return { status: 'ok', engine: 'sensevoice-small', source: 'local-asr', ready: true, totalSegments: (res.cache.segments || []).length, totalChars: graphemeLength(res.cache.text || ''), cached: true, note: '本机语音转写已就绪；可调用 bili_look 的 audio 读取（自动分页）。' }
    }
    const job = res.job
    return { ...asrPublic(job), ...(job.state === 'done' ? { ready: true } : { note: job.state === 'error' ? job.error : '正在后台转写本机语音（已转 ' + (job.done || 0) + '/' + (job.total || 0) + ' 段）；可先看画面，稍后再调用 bili_look 的 audio 获取已转部分。' }) }
  }
  function getAudioPage(bvid, range = null) {
    const hasRange = Array.isArray(range) && range.length === 2 && Number.isFinite(Number(range[0])) && Number.isFinite(Number(range[1]))
    const rng = hasRange ? [Number(range[0]), Number(range[1])] : null
    const scoped = (lines) => (rng ? lines.filter((s) => Number(s.to) >= rng[0] && Number(s.from) <= rng[1]) : lines)
    const res = ensureAsrJob(bvid)
    if (res.kind === 'status') return { ...res.value, source: 'local-asr' }
    if (res.kind === 'cache') {
      const c = res.cache
      return packAudioFirstPage({ status: 'ok', engine: 'sensevoice-small', providerId: 'sensevoice-local', provider: 'SenseVoiceSmall', seconds: c.seconds, segments: c.segments || [], text: c.text || '', cached: true, note: '本机 SenseVoiceSmall 识别（DSH speechToText）；按静音切成约 7–12 秒的段，时间戳为段级；歌词/歌声可能错词。' }, bvid, rng)
    }
    const job = res.job
    if (job.state === 'error') return { ...asrPublic(job), status: 'error', error: job.error || '语音识别失败' }
    if (job.state === 'done') {
      const full = { status: 'ok', engine: 'sensevoice-small', providerId: String(job.p.id), provider: job.p.name || 'SenseVoiceSmall', seconds: job.seconds, segments: job.segments, text: job.text, note: '本机 SenseVoiceSmall 识别（DSH speechToText）；按静音切成约 7–12 秒的段，时间戳为段级；歌词/歌声可能错词。' }
      return packAudioFirstPage(full, bvid, rng)
    }
    if (job.segments.length) {
      const full = normalizeAsrSegments(job.segments)
      const all = scoped(full)
      const totalChars = graphemeCountOfLines(all)
      const page = pageLines(all, watchPrefs.subtitleCharsPerPage, { line: 0, offset: 0 })
      return {
        ...asrPublic(job), status: 'ok', partial: true, ...(rng ? { range: rng } : {}), segments: page.lines, text: page.lines.map((s) => s.text).join('\n'),
        page: pageMeta({ shownChars: graphemeCountOfLines(page.lines), totalChars, done: page.done, shownSegments: page.lines.length, totalSegments: all.length }),
        note: '本机语音转写仍在后台进行（已转 ' + (job.done || 0) + '/' + (job.total || 0) + ' 段）；以上是目前已转好的部分' + (rng ? '（只列所选时间段）' : '') + '，稍后再调用 audio 可取到更多（部分结果暂不提供 nextCursor）。',
      }
    }
    return { ...asrPublic(job), status: 'preparing', ...(rng ? { range: rng } : {}), note: '正在后台转写本机语音（已转 ' + (job.done || 0) + '/' + (job.total || 0) + ' 段）；可先看画面，稍后再调用 bili_look 的 audio。' }
  }

  // Wake/obtain the Agent object for a session so a forwarded user message can be queued (same route whalemeeting uses).
  async function ensureAgentFor(sid) {
    try {
      const agents = ctx.get ? ctx.get('agents') : ctx.agents
      if (agents && typeof agents.get === 'function') { const a = agents.get(sid); if (a) return a }
      const sc = ctx.sessionController || (ctx.get ? ctx.get('sessionController') : null)
      if (sc && typeof sc.resume === 'function') { const a = await sc.resume(sid); if (a) return a }
      if (agents && typeof agents.resume === 'function') { const h = await agents.resume({ resumeSessionId: sid }); return (h && h.agent) ? h.agent : h }
    } catch (e) { log('ensureAgentFor failed: ' + (e?.message || e)) }
    return null
  }

  const disposers = []
  const specs = []
  const attached = new Map() // sessionId -> tool disposers
  const keyLocks = new Map() // `${sid}|${bvid}` -> promise chain; serializes state/额度 updates across concurrent tool calls
  async function withKeyLock(key, fn) {
    const prev = keyLocks.get(key) || Promise.resolve()
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const chained = prev.catch(() => { }).then(() => gate)
    keyLocks.set(key, chained)
    await prev.catch(() => { })
    try { return await fn() } finally {
      release()
      if (keyLocks.get(key) === chained) keyLocks.delete(key)
    }
  }
  ctx.effect(() => () => { if (cleanupTimer) { clearInterval(cleanupTimer); cleanupTimer = null } for (const d of disposers.splice(0)) { try { d() } catch { } } for (const sid of [...attached.keys()]) detachAgent(sid) }, 'dsh-bili-lite: dispose')
  const tool = (spec) => { specs.push(spec) }

  function readStateFile(sid, bvid) {
    try { return JSON.parse(readFileSync(join(STATE, sid + '_' + bvid + '.json'), 'utf8')) || {} } catch { return {} }
  }
  function writeStateFile(sid, bvid, state) {
    try { writeFileSync(join(STATE, sid + '_' + bvid + '.json'), JSON.stringify(state), 'utf8') } catch { }
  }

  function packAudioFirstPage(audio, bvid, range = null) {
    if (!audio || audio.status !== 'ok' || !Array.isArray(audio.segments)) return audio
    const full = normalizeAsrSegments(audio.segments)
    const sourceSig = asrSourceSig(full)
    const all = Array.isArray(range) && range.length === 2 ? full.filter((s) => Number(s.to) >= Number(range[0]) && Number(s.from) <= Number(range[1])) : full
    const totalChars = graphemeCountOfLines(all)
    const page = pageLines(all, watchPrefs.subtitleCharsPerPage, { line: 0, offset: 0 })
    const shownChars = graphemeCountOfLines(page.lines)
    const out = {
      ...audio, source: 'local-asr',
      ...(Array.isArray(range) && range.length === 2 ? { range: [Number(range[0]), Number(range[1])] } : {}),
      segments: page.lines,
      text: page.lines.map((s) => s.text).join('\n'),
      truncated: !page.done,
      page: pageMeta({ shownChars, totalChars, done: page.done, shownSegments: page.lines.length, totalSegments: all.length }),
    }
    if (page.next) out.nextCursor = encodeCursor({ v: 1, bvid, field: 'transcript', sourceSig, ...(Array.isArray(range) && range.length === 2 ? { range: [Number(range[0]), Number(range[1])] } : {}), line: page.next.line, offset: page.next.offset })
    if (Array.isArray(range) && range.length === 2 && !all.length) out.note = '这个时间段里没有转写内容（口播可能很少或只有音乐）；转写文本只覆盖有语音的片段。'
    return out
  }

  async function saveImagesForModel(images, exec) {
    const attachments = ctx.get('attachments'); const llm = ctx.get('llm')
    let canImage = false
    if (attachments?.saveImages && llm?.resolveModelInfo) {
      try {
        const routed = exec?.agent?.session?.requestHeader?.()?.config
        const provider = routed?.provider ?? exec?.agent?.options?.provider
        const model = routed?.model ?? exec?.agent?.options?.model
        const info = await llm.resolveModelInfo(provider, model, exec?.signal)
        canImage = Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
      } catch { canImage = false }
    }
    if (!canImage) return { ok: false, reason: '当前模型不支持图片输入或 attachments/llm 服务不可用' }
    try {
      const refs = await attachments.saveImages((images || []).map((x) => ({ data: Buffer.isBuffer(x.data) ? x.data : Buffer.from(x.data, 'base64'), mediaType: x.mediaType || x.mimeType || 'image/jpeg' })))
      return { ok: true, refs }
    } catch (e) { return { ok: false, reason: 'saveImages failed: ' + safeSlice(String(e?.message || e), 200) } }
  }

  function markSubtitlePage(st, range, pageDone, opts = {}) {
    if (!st.watch || typeof st.watch !== 'object') st.watch = {}
    const w = st.watch
    const key = String(opts.sourceSig || '') + ':' + Number(opts.startLine || 0) + ':' + Number(opts.startOffset || 0)
    if (Array.isArray(range) && range.length === 2) {
      w.windowSubtitlePagesRead = (Number(w.windowSubtitlePagesRead) || 0) + 1
      const b = (Array.isArray(w.batches) ? w.batches : []).find((x) => x.from === range[0] && x.to === range[1])
      if (b) {
        if (!Array.isArray(b.pageKeys)) b.pageKeys = []
        if (!b.pageKeys.includes(key)) { b.pageKeys.push(key); b.subtitlePages = (Number(b.subtitlePages) || 0) + 1 }
        if (pageDone) b.subtitleDone = true
      }
    } else {
      if (!Array.isArray(w.subtitlePageKeys)) w.subtitlePageKeys = []
      if (!w.subtitlePageKeys.includes(key)) { w.subtitlePageKeys.push(key); w.subtitlePagesRead = (Number(w.subtitlePagesRead) || 0) + 1 }
      if (opts.sourceSig) w.lastSubtitleSig = String(opts.sourceSig)
      if (pageDone) w.subtitleComplete = true
    }
    w.updatedAt = new Date().toISOString()
  }

  // Continue any model-visible text page from its opaque cursor. Never falls back to a fresh first page.
  async function continueCursor(cur, bvid, sid) {
    const budget = watchPrefs.subtitleCharsPerPage
    const stale = (what) => ({ ok: false, bvid, code: 'cursor_stale', error: 'cursor_stale：' + what + '缓存已变化或不存在，请重新调用 bili_video / 重新获取下一页。' })
    if (cur.field === 'subtitle') {
      const cached = readTranscript(bvid)
      const sub = cached?.subtitle
      if (!sub || sub.status !== 'ok' || !Array.isArray(sub.lines)) return stale('字幕')
      const all = sub.lines
      const srcSig = subtitleSourceSig(all)
      if (cur.sourceSig !== srcSig) return stale('字幕')
      let range = null
      let lines = all
      if (Array.isArray(cur.range) && cur.range.length === 2) {
        const a = Number(cur.range[0]); const b = Number(cur.range[1])
        if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b <= a) return { ok: false, bvid, code: 'cursor_invalid', error: 'cursor_invalid：范围无效' }
        range = [a, b]
        lines = all.filter((l) => Number(l.to) >= a && Number(l.from) <= b)
      }
      const startLine = Number(cur.line); const startOffset = Number(cur.offset)
      if (!Number.isInteger(startLine) || !Number.isInteger(startOffset) || startLine < 0 || startOffset < 0 || startLine > lines.length) return { ok: false, bvid, code: 'cursor_invalid', error: 'cursor_invalid：分页位置无效' }
      const page = pageLines(lines, budget, { line: startLine, offset: startOffset })
      const totalChars = graphemeCountOfLines(lines)
      const shownChars = graphemeCountOfLines(page.lines)
      const nextCursor = page.next ? encodeCursor({ v: 1, bvid, field: 'subtitle', sourceSig: srcSig, range, line: page.next.line, offset: page.next.offset }) : null
      const subOut = {
        status: 'ok', lang: sub.lang || '', lineCount: lines.length, totalLines: lines.length, totalChars,
        lines: page.lines, truncated: !page.done,
        page: pageMeta({ shownChars, totalChars, done: page.done, shownLines: page.lines.length, totalLines: lines.length }),
      }
      if (nextCursor) subOut.nextCursor = nextCursor
      const st = readStateFile(sid, bvid)
      markSubtitlePage(st, range, page.done, { sourceSig: srcSig, startLine, startOffset })
      if (!range) {
        st.textNextCursor = nextCursor
        if (page.done) st.textSig = srcSig
      }
      writeStateFile(sid, bvid, st)
      return { ok: true, bvid, continued: { field: 'subtitle' }, subtitle: subOut }
    }
    if (cur.field === 'desc') {
      const cached = readTranscript(bvid)
      if (typeof cached?.description !== 'string') return stale('简介')
      const full = cached.description
      if (cur.sourceSig !== hashText(full)) return stale('简介')
      const off = Number(cur.offset)
      if (!Number.isInteger(off) || off < 0) return { ok: false, bvid, code: 'cursor_invalid', error: 'cursor_invalid：分页位置无效' }
      const page = pageText(full, CUT.desc, off)
      const nextCursor = page.nextOffset !== null ? encodeCursor({ v: 1, bvid, field: 'desc', sourceSig: hashText(full), offset: page.nextOffset }) : null
      return {
        ok: true, bvid,
        continued: { field: 'desc', text: page.text, page: pageMeta({ shownChars: page.shownGraphemes, totalChars: page.total, done: page.done }), ...(nextCursor ? { nextCursor } : {}) },
      }
    }
    if (cur.field === 'comment') {
      const cached = readTranscript(bvid)
      const items = Array.isArray(cached?.comments) ? cached.comments : null
      const idx = Number(cur.index)
      if (!items || !Number.isInteger(idx) || idx < 0 || idx >= items.length) return stale('热评')
      const c = items[idx]
      const full = sanitizeWellFormed(String(c?.content ?? c?.text ?? ''))
      if (cur.sourceSig !== hashText(full)) return stale('热评')
      const off = Number(cur.offset)
      if (!Number.isInteger(off) || off < 0) return { ok: false, bvid, code: 'cursor_invalid', error: 'cursor_invalid：分页位置无效' }
      const page = pageText(full, CUT.comment, off)
      const nextCursor = page.nextOffset !== null ? encodeCursor({ v: 1, bvid, field: 'comment', index: idx, sourceSig: hashText(full), offset: page.nextOffset }) : null
      return {
        ok: true, bvid,
        continued: {
          field: 'comment', index: idx, user: sanitizeWellFormed(c?.user || ''), like: c?.like || 0, rcount: c?.reply_count ?? c?.rcount ?? 0,
          text: page.text, page: pageMeta({ shownChars: page.shownGraphemes, totalChars: page.total, done: page.done }),
          ...(nextCursor ? { nextCursor } : {}),
        },
      }
    }
    if (cur.field === 'transcript') {
      let c = null
      try { c = JSON.parse(readFileSync(join(TRANS, bvid + '.asr.json'), 'utf8')) } catch { }
      if (!c || !Array.isArray(c.segments)) return stale('语音转写')
      const all = normalizeAsrSegments(c.segments)
      const srcSig = asrSourceSig(all)
      if (cur.sourceSig !== srcSig) return stale('语音转写')
      let range = null
      let scoped = all
      if (Array.isArray(cur.range) && cur.range.length === 2) {
        const a = Number(cur.range[0]); const b = Number(cur.range[1])
        if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b <= a) return { ok: false, bvid, code: 'cursor_invalid', error: 'cursor_invalid：范围无效' }
        range = [a, b]
        scoped = all.filter((s) => Number(s.to) >= a && Number(s.from) <= b)
      }
      const startLine = Number(cur.line); const startOffset = Number(cur.offset)
      if (!Number.isInteger(startLine) || !Number.isInteger(startOffset) || startLine < 0 || startOffset < 0 || startLine > scoped.length) return { ok: false, bvid, code: 'cursor_invalid', error: 'cursor_invalid：分页位置无效' }
      const page = pageLines(scoped, budget, { line: startLine, offset: startOffset })
      const totalChars = graphemeCountOfLines(scoped)
      const shownChars = graphemeCountOfLines(page.lines)
      const nextCursor = page.next ? encodeCursor({ v: 1, bvid, field: 'transcript', sourceSig: srcSig, ...(range ? { range } : {}), line: page.next.line, offset: page.next.offset }) : null
      const audio = {
        status: 'ok', engine: c.engine || 'sensevoice-small', source: 'local-asr', seconds: c.seconds, cached: true,
        ...(range ? { range } : {}),
        segments: page.lines, text: page.lines.map((s) => s.text).join('\n'), truncated: !page.done,
        page: pageMeta({ shownChars, totalChars, done: page.done, shownSegments: page.lines.length, totalSegments: scoped.length }),
        note: '本机 SenseVoiceSmall 识别（DSH speechToText）；按静音切成约 7–12 秒的段，时间戳为段级；歌词/歌声可能错词。',
      }
      if (nextCursor) audio.nextCursor = nextCursor
      const st = readStateFile(sid, bvid)
      st.usage = st.usage && typeof st.usage === 'object' ? st.usage : {}
      st.usage.audioPages = (Number(st.usage.audioPages) || 0) + 1
      st.usage.audioSegments = (Number(st.usage.audioSegments) || 0) + page.lines.length
      if (range) st.usage.audioRanges = (Number(st.usage.audioRanges) || 0) + 1
      writeStateFile(sid, bvid, st)
      return { ok: true, bvid, continued: { field: 'transcript' }, audio }
    }
    return { ok: false, bvid, code: 'cursor_invalid', error: 'cursor_invalid：未知的分页字段' }
  }

  // ---- tool 1: bili_video ----
  tool({
    name: 'bili_video',
    description: '看一个 B 站视频：标题/UP/时长/简介/热评/封面，能读到字幕就给可读字幕（长文字自动分页，带 nextCursor 就用 bili_look(bvid, cursor=nextCursor) 继续读）；没有字幕时，短/中视频会自动在后台尝试本机语音转写；长视频默认不自动转写整段，确需听写时再用 bili_look 的 audio。想看画面或听转写用 bili_look。看完后用 bili_brief 写一份给人看的简报：可先调用 bili_brief(bvid) 看可用预设，也可自由写。',
    guidance: BRIEF_GUIDANCE,
    parameters: {
      bvid: { type: 'string', description: 'BV 号（或视频链接）' },
    },
    output: imageOutput,
    async execute(args, exec) {
      const bvid = normBvid(args?.bvid)
      if (!bvid) return { ok: false, error: '需要 BV 号（形如 BV1xxxxxxxxx）或含 BV 号的链接' }
      const sid = String(exec?.agent?.id || '')
      const r = await runPy('overview', { bvid, comments: 12 })
      if (!r.ok) return { ok: false, error: safeSlice(r.error || '取数失败', 300) }
      let data
      try { data = JSON.parse(r.text) } catch { return { ok: false, error: 'overview 返回无法解析' } }
      const basic = data.basic || {}
      basic.bvid = normBvid(basic.bvid) || bvid
      const visual = data.visual || {}
      const visualOk = Number(visual.sampled) > 0 && visual.error === undefined
      const audioFirst = decideAudioFirst(basic, visual)
      const cmRaw = data.comments || { items: [] }
      const rawDesc = sanitizeWellFormed(basic.description || '')
      const rawComments = Array.isArray(cmRaw.items) ? cmRaw.items.slice(0, 12) : []
      const rawSub = data.subtitle || { status: 'none', lines: [] }
      const rawSubLines = rawSub.status === 'ok' && Array.isArray(rawSub.lines) ? rawSub.lines : []
      const subTotalChars = graphemeCountOfLines(rawSubLines)
      const rawSubSig = rawSub.status === 'ok' ? subtitleSourceSig(rawSubLines) : ''
      const arch = ensureArchive(basic, audioFirst, visualOk, sid)
      writeTranscript(bvid, { subtitle: data.subtitle || null, visual, duration: basic.duration || 0, description: rawDesc, comments: rawComments })

      let coverImage = null
      let coverNote = ''
      try {
        const cv = await runPy('cover', { bvid })
        if (cv.ok && cv.images && cv.images[0]) {
          saveThumb(bvid, cv.images[0], sid)
          const ai = await saveImagesForModel([{ data: cv.images[0].data, mediaType: cv.images[0].mimeType || 'image/jpeg' }], exec)
          if (ai.ok) { coverImage = ai.refs[0]; coverNote = '封面图见附件' }
          else coverNote = '封面已存为侧边栏缩略图，但当前模型不支持图片输入或附件服务不可用，未随本次返回'
        } else coverNote = '封面未取到'
      } catch (e) { coverNote = '封面未取到' }

      let subOut
      if (rawSub.status === 'ok' && rawSubLines.length) {
        const page = pageLines(rawSubLines, watchPrefs.subtitleCharsPerPage, { line: 0, offset: 0 })
        const nextCursor = page.next ? encodeCursor({ v: 1, bvid, field: 'subtitle', sourceSig: rawSubSig, range: null, line: page.next.line, offset: page.next.offset }) : null
        subOut = {
          status: 'ok', lang: rawSub.lang || '', source: 'bilibili', lineCount: rawSubLines.length, totalLines: rawSubLines.length, totalChars: subTotalChars,
          lines: page.lines, truncated: !page.done,
          page: pageMeta({ shownChars: page.shownGraphemes, totalChars: subTotalChars, done: page.done, shownLines: page.lines.length, totalLines: rawSubLines.length }),
          sourceNote: '来源：B站接口字幕，可能是自动转写；方言（如粤语）/唱歌/多人声可能不准。可用 bili_look 的 audio 对照本机语音转写，或用高清画面核对烧录字幕。',
          ...(nextCursor ? { nextCursor } : {}),
        }
      } else if (rawSub.status === 'login_required') subOut = { status: 'login_required', lines: [], note: '需要登录：请在侧边栏「轻量看B站 → 设置」里扫码登录' }
      else if (rawSub.status === 'error') subOut = { status: 'error', error: sanitizeWellFormed(rawSub.error || 'subtitle failed') }
      else subOut = { status: 'none', lines: [], note: '该视频没有现成字幕轨' }

      const items = rawComments.map((c, i) => {
        const full = sanitizeWellFormed(String(c.content ?? c.text ?? ''))
        const pg = pageText(full, CUT.comment, 0)
        const item = { user: sanitizeWellFormed(c.user || ''), text: pg.text, like: c.like || 0, rcount: c.reply_count ?? c.rcount ?? 0 }
        if (!pg.done) {
          item.page = pageMeta({ shownChars: pg.shownGraphemes, totalChars: pg.total, done: false })
          item.nextCursor = encodeCursor({ v: 1, bvid, field: 'comment', index: i, sourceSig: hashText(full), offset: pg.nextOffset })
        }
        return item
      })
      const descPage = pageText(rawDesc, CUT.desc, 0)
      const descNextCursor = descPage.nextOffset !== null
        ? encodeCursor({ v: 1, bvid, field: 'desc', sourceSig: hashText(rawDesc), offset: descPage.nextOffset })
        : null

      try {
        const st0 = readStateFile(sid, bvid)
        st0.textSig = subOut.status === 'ok' ? rawSubSig : null
        st0.textNextCursor = subOut.nextCursor || null
        writeStateFile(sid, bvid, st0)
      } catch { }

      let audio = null
      if (rawSub.status === 'none') {
        if (shouldAutoTranscribe(Number(basic.duration || 0), watchPrefs)) {
          try { audio = asrCompactStatus(bvid) } catch (e) { audio = { status: 'error', error: safeSlice(String(e?.message || e), 200) } }
        } else {
          const c = readAsrCache(bvid)
          audio = c
            ? { status: 'ok', engine: 'sensevoice-small', source: 'local-asr', ready: true, totalSegments: (c.segments || []).length, totalChars: graphemeLength(c.text || ''), cached: true, note: '已有本机语音转写缓存；可调用 bili_look 的 audio 读取（自动分页）。' }
            : { status: 'not_started', engine: 'sensevoice-small', note: '这条较长（超过 ' + watchPrefs.mediumMaxMin + ' 分钟）且没有现成字幕；默认不会自动转写整段。可以先看画面，确需语音转写时再调用 bili_look 的 audio（后台分段进行，不阻塞当前回合）。' }
        }
      }
      const hint = audio && audio.status === 'not_started'
        ? '这条较长且没有现成字幕，不会自动转写整段；可以先看画面，确需语音转写时再用 bili_look 的 audio。看完后可用 bili_brief 写一份给人看的简报（可选预设或自由写）。'
        : audio && audio.status === 'preparing'
        ? '没有现成字幕；已在后台尝试本机语音转写（可先看画面，稍后用 bili_look 的 audio 读已转部分/进度）。看完后可用 bili_brief 写一份给人看的简报（可选预设或自由写）。'
        : '想看画面或听转写用 bili_look（文字长时按返回的 nextCursor 继续读）。看完后用 bili_brief 写一份给人看的简报：可先调用 bili_brief(bvid) 看可选预设，也可自由写。'
      return {
        ok: true, bvid, title: sanitizeWellFormed(basic.title || ''), up: sanitizeWellFormed(basic.author || ''), duration: basic.duration || 0,
        tname: basic.tname || '', tparent: basic.tparent || '', tid: basic.tid ?? null, stats: basic.stat || {}, tags: basic.tags || [],
        desc: descPage.text,
        ...(descNextCursor ? { descPage: { ...pageMeta({ shownChars: descPage.shownGraphemes, totalChars: descPage.total, done: false }), nextCursor: descNextCursor } } : {}),
        subtitle: subOut,
        topComments: items,
        commentsError: cmRaw.error ? friendlyAuthError(cmRaw.error) : null,
        ...(audio ? { audio } : {}),
        ...(coverImage ? { image: coverImage } : {}),
        cover: { attached: !!coverImage, note: coverNote },
        archive: { dir: arch.dir, hasBrief: arch.hasBrief, briefFile: join(arch.dir, 'brief.md'), sessionId: sid },
        hint,
      }
    },
  })

  // ---- tool 2: bili_look ----
  tool({
    name: 'bili_look',
    description: '接着看/听一个 B 站视频。默认给画面：短视频给少量互不相同的关键帧，中/长视频给一张带时间码的联络表。长片/手书如果值得细看，可以分几段用 from/to 看更密的联络表（例如 15–20 分钟一段），再多轮用 at 取高清帧（每轮最多按设置上限，默认 12 个）；不要只凭一张全片表和几张图就当作看完整部画面。可指定：want:["frames"] 看高清关键帧、["contact"] 看联络表、["subtitle"] 读字幕、["audio"] 听/读本机语音转写（无字幕的短/中片会自动后台转写；长片默认不自动，确需时显式请求；若返回 preparing/部分结果，先做别的，不要反复轮询等它跑完）；at:[秒数...] 看指定时刻；cursor 继续读上一页文字；from/to 只看某一段。有 nextCursor 就继续传回直到 done。',
    guidance: BRIEF_GUIDANCE,
    parameters: {
      bvid: { type: 'string', description: 'BV 号（或视频链接）' },
      want: { type: 'array', items: { type: 'string', enum: ['frames', 'contact', 'audio', 'subtitle'] }, description: '可选：想要的内容；不传默认给当前视频合适的画面' },
      at: { type: 'array', items: { type: 'number' }, description: '想看清的时刻（秒），单次最多按设置里的“单次高清关键帧上限”（默认 12，上限 12；可在设置里调低）' },
      num: { type: 'number', description: '自动取帧的目标张数（受设置页取帧数量范围约束）；一般不传' },
      cursor: { type: 'string', description: '继续读上一页文字：传回上一页的 nextCursor' },
      from: { type: 'number', description: '可选：只看这段的起点（秒）' },
      to: { type: 'number', description: '可选：只看这段的终点（秒，须大于 from）' },
    },
    output: imageOutput,
    async execute(args, exec) {
      const bvid = normBvid(args?.bvid)
      if (!bvid) return { ok: false, error: '需要 BV 号或含 BV 号的链接' }
      const sessionId = String(exec?.agent?.id || 'default')
      if (args?.cursor !== undefined && args?.cursor !== null) {
        if (typeof args.cursor !== 'string' || !args.cursor.trim()) return { ok: false, code: 'cursor_invalid', error: 'cursor 必须是非空字符串' }
        const dec = decodeCursor(args.cursor.trim())
        if (!dec.ok) return { ok: false, code: 'cursor_invalid', error: '无法解析这个 cursor，请重新从上一页结果获取 nextCursor' }
        if (dec.value.bvid !== bvid) return { ok: false, code: 'cursor_invalid', error: '这个 cursor 不属于当前视频' }
        return await continueCursor(dec.value, bvid, sessionId)
      }
      const rawAt = args?.at
      let explicitAt = false; let at
      if (rawAt !== undefined && rawAt !== null) {
        if (!Array.isArray(rawAt)) return { ok: false, code: 'invalid_at', error: 'at 必须是秒数数组' }
        if (rawAt.length > watchPrefs.detailFramesPerBatch) return { ok: false, code: 'invalid_at', error: '一次最多看 ' + watchPrefs.detailFramesPerBatch + ' 个指定时刻；想看的时刻多就分两次，或先用默认的联络表挑重点。' }
        if (rawAt.length > 0) {
          if (!rawAt.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0)) return { ok: false, code: 'invalid_at', error: 'at 的每一项都必须是大于等于 0 的秒数' }
          explicitAt = true; at = rawAt.slice()
        }
      }
      let meta = null
      try { const f = findArchiveDir(sessionId, bvid); if (f) meta = readMeta(f.dir) } catch { }
      let cached = readTranscript(bvid)
      let audioFirst = meta?.audioFirst?.value
      if (!cached || !(Number(cached.duration) > 0)) {
        const r0 = await runPy('overview', { bvid, comments: 1 })
        if (!r0.ok) return { ok: false, error: safeSlice(r0.error || '取数失败', 300) }
        let d0; try { d0 = JSON.parse(r0.text) } catch { return { ok: false, error: '返回无法解析' } }
        writeTranscript(bvid, {
          subtitle: d0.subtitle || null, visual: d0.visual || {}, duration: d0.basic?.duration || 0,
          description: sanitizeWellFormed(d0.basic?.description || ''),
          comments: Array.isArray(d0.comments?.items) ? d0.comments.items.slice(0, 12) : [],
        })
        cached = readTranscript(bvid)
        if (audioFirst === undefined) audioFirst = decideAudioFirst(d0.basic || {}, d0.visual || {}).value
      }
      if (audioFirst === undefined) {
        if (!Array.isArray(args?.want) || args.want.length === 0) {
          const r = await runPy('overview', { bvid, comments: 1 })
          if (!r.ok) return { ok: false, error: safeSlice(r.error || '取数失败', 300) }
          let data; try { data = JSON.parse(r.text) } catch { return { ok: false, error: '返回无法解析' } }
          audioFirst = decideAudioFirst(data.basic || {}, data.visual || {}).value
          writeTranscript(bvid, { subtitle: data.subtitle || null, visual: data.visual || {}, duration: data.basic?.duration || 0, description: sanitizeWellFormed(data.basic?.description || ''), comments: Array.isArray(data.comments?.items) ? data.comments.items.slice(0, 12) : [] })
          cached = readTranscript(bvid)
        } else audioFirst = false
      }

      const hasRange = args?.from !== undefined || args?.to !== undefined
      let rangeFrom = null; let rangeTo = null
      if (hasRange) {
        rangeFrom = Number(args?.from); rangeTo = Number(args?.to)
        const durHint = Number(cached?.duration || meta?.duration || 0)
        if (!Number.isFinite(rangeFrom) || !Number.isFinite(rangeTo) || rangeFrom < 0 || rangeTo <= rangeFrom) return { ok: false, error: 'from/to 必须是有效秒数，且 0 ≤ from < to' }
        if (durHint > 0 && rangeTo > durHint + 1) return { ok: false, error: 'to 不能超过视频时长（' + durHint + ' 秒）' }
        rangeFrom = Math.round(rangeFrom * 100) / 100; rangeTo = Math.round(rangeTo * 100) / 100
        if (rangeTo <= rangeFrom) return { ok: false, error: 'from/to 四舍五入后窗口为空，请至少相隔 0.01 秒' }
      }
      const currentRange = hasRange ? [rangeFrom, rangeTo] : null
      const durationSec = Number(cached?.duration || meta?.duration || 0)
      const tier = classifyVideoTier(durationSec, watchPrefs)
      const wantExplicit = Array.isArray(args?.want) && args.want.length > 0
      let want = wantExplicit ? args.want.filter((w) => ['frames', 'contact', 'audio', 'subtitle'].includes(w)) : []
      if (!want.length) want = explicitAt ? ['frames'] : (tier === 'short' ? ['frames'] : ['contact'])
      const requestedNum = (args?.num !== undefined && args?.num !== null && Number.isFinite(Number(args.num))) ? Math.round(Number(args.num)) : framePrefs.maxFrames
      const targetCount = explicitAt ? at.length : Math.max(framePrefs.minFrames, Math.min(framePrefs.maxFrames, requestedNum))
      const out = { ok: true, bvid }
      let st = readStateFile(sessionId, bvid)
      let stateDirty = false

      if (want.includes('subtitle') || want.includes('audio')) {
        if (!cached) {
          const r = await runPy('overview', { bvid, comments: 1 })
          if (r.ok) { try { const d = JSON.parse(r.text); writeTranscript(bvid, { subtitle: d.subtitle || null, visual: d.visual || {}, duration: d.basic?.duration || 0, description: sanitizeWellFormed(d.basic?.description || ''), comments: Array.isArray(d.comments?.items) ? d.comments.items.slice(0, 12) : [] }); cached = readTranscript(bvid) } catch { } }
        }
        const sub = cached?.subtitle
        const lines = sub && sub.status === 'ok' ? (sub.lines || []) : []
        if (want.includes('subtitle')) {
          if (sub && sub.status === 'ok' && lines.length) {
            const scoped = hasRange ? lines.filter((l) => Number(l.to) >= rangeFrom && Number(l.from) <= rangeTo) : lines
            const sig = subtitleSourceSig(lines)
            if (!hasRange && st.textSig === sig) {
              out.subtitle = { status: 'ok', unchanged: true, lineCount: lines.length, totalLines: lines.length, source: 'bilibili', note: '字幕与上次交付相同，不重复输出', ...(st.textNextCursor ? { nextCursor: st.textNextCursor } : {}) }
            } else if (scoped.length) {
              const totalChars = graphemeCountOfLines(scoped)
              const page = pageLines(scoped, watchPrefs.subtitleCharsPerPage, { line: 0, offset: 0 })
              const nextCursor = page.next ? encodeCursor({ v: 1, bvid, field: 'subtitle', sourceSig: sig, range: currentRange, line: page.next.line, offset: page.next.offset }) : null
              out.subtitle = {
                status: 'ok', lang: sub.lang || '', source: 'bilibili', lineCount: scoped.length, totalLines: scoped.length, totalChars, lines: page.lines, truncated: !page.done,
                page: pageMeta({ shownChars: graphemeCountOfLines(page.lines), totalChars, done: page.done, shownLines: page.lines.length, totalLines: scoped.length }),
                sourceNote: '来源：B站接口字幕，可能是自动转写；方言/唱歌可能不准，可用 audio 对照本机转写或高清画面核对。',
                ...(currentRange ? { range: currentRange } : {}),
                ...(nextCursor ? { nextCursor } : {}),
              }
              if (!hasRange) { st.textSig = sig; st.textNextCursor = nextCursor; stateDirty = true }
            } else out.subtitle = { status: 'ok', lines: [], page: pageMeta({ shownChars: 0, totalChars: 0, done: true, shownLines: 0, totalLines: 0 }), note: '这个时间段里没有字幕行' }
          } else if (sub && sub.status === 'login_required') out.subtitle = { status: 'login_required', note: '需要登录：请在侧边栏「轻量看B站 → 设置」里扫码登录' }
          else if (sub && sub.status === 'error') out.subtitle = { status: 'error', error: sanitizeWellFormed(sub.error || 'subtitle failed') }
          else out.subtitle = { status: 'none', note: '该视频没有现成字幕轨；可以听 audio 的本机转写' }
        }
        if (want.includes('audio')) {
          try { out.audio = getAudioPage(bvid, currentRange) } catch (e) { out.audio = { status: 'error', error: safeSlice(String(e?.message || e), 260) } }
          if (out.audio && out.audio.status === 'ok') {
            st.usage = st.usage && typeof st.usage === 'object' ? st.usage : {}
            st.usage.audioPages = (Number(st.usage.audioPages) || 0) + 1
            st.usage.audioSegments = (Number(st.usage.audioSegments) || 0) + (Array.isArray(out.audio.segments) ? out.audio.segments.length : 0)
            if (currentRange) st.usage.audioRanges = (Array.isArray(st.usage.audioRanges) ? st.usage.audioRanges : 0) + 1
            stateDirty = true
          }
        }
      }

      if (want.includes('contact')) {
        const maxTiles = tier === 'long' ? watchPrefs.probeTiles : watchPrefs.windowTiles
        const cargs = { bvid, maxTiles }
        if (hasRange) { cargs.from = rangeFrom; cargs.to = rangeTo }
        const cr = await runPy('contact_sheet', cargs, 240000)
        if (!cr.ok) out.contact = { status: 'error', error: safeSlice(cr.error || 'contact_sheet failed', 260) }
        else if (cr.status !== 'ok' || !Array.isArray(cr.images) || !cr.images[0]) {
          out.contact = { status: 'unavailable', reason: safeSlice(cr.reason || '联络表不可用', 260), coverage: { durationSec: cr.durationSec ?? 0, coveredSec: cr.coveredSec ?? 0, pages: cr.pages ?? 0, partial: !!cr.coveragePartial } }
        } else {
          const ai = await saveImagesForModel([{ data: cr.images[0].data, mediaType: cr.images[0].mimeType || 'image/jpeg' }], exec)
          if (ai.ok) out.images = [...(Array.isArray(out.images) ? out.images : []), ...ai.refs]
          let contactNote = cr.note || ''
          if (tier === 'long' && !hasRange) {
            contactNote += ' 这是长片全片联络表（约每 5 分钟一格）；如果剧情/画面值得细看，可以分几段用 from/to 看更密的联络表（例如 15–20 分钟一段），再从每段挑关键时刻用 at 取高清帧（每轮最多 ' + watchPrefs.detailFramesPerBatch + ' 个，可以分多轮）。不要只凭一张全片表和几张图就当作看完整部画面。'
          }
          out.contact = {
            status: 'ok', imageAttached: !!ai.ok, ...(ai.ok ? {} : { imageSkipReason: ai.reason }),
            cells: cr.cells || [], range: cr.range || [0, cr.coveredSec || 0], coverage: { durationSec: cr.durationSec ?? 0, coveredSec: cr.coveredSec ?? 0, pages: cr.pages ?? 0, partial: !!cr.coveragePartial },
            repeatSignal: cr.repeatSignal || null, note: contactNote,
          }
          st.usage = st.usage && typeof st.usage === 'object' ? st.usage : {}
          st.usage.contactSheets = (Number(st.usage.contactSheets) || 0) + 1
          stateDirty = true
        }
      }

      if (want.includes('frames')) {
        let targets = explicitAt ? at : null
        if (!targets) {
          let cachedNow = cached || readTranscript(bvid)
          let ct = cachedNow?.visual?.change_times || cachedNow?.visual?.changeTimes || []
          let duration = Number(cachedNow?.duration || meta?.duration || 0)
          if ((!Array.isArray(ct) || !ct.length) && !duration) {
            const rr = await runPy('overview', { bvid, comments: 1 })
            if (rr.ok) {
              try { const d = JSON.parse(rr.text); writeTranscript(bvid, { subtitle: d.subtitle || cachedNow?.subtitle || null, visual: d.visual || {}, duration: d.basic?.duration || 0, description: sanitizeWellFormed(d.basic?.description || cachedNow?.description || ''), comments: Array.isArray(d.comments?.items) ? d.comments.items.slice(0, 12) : (cachedNow?.comments || []) }); cached = readTranscript(bvid); cachedNow = cached; ct = cachedNow?.visual?.change_times || []; duration = Number(cachedNow?.duration || meta?.duration || 0) } catch { }
            }
          }
          targets = pickAutoFrameTimes(ct, duration, targetCount, 2)
        }
        const imgs = []; const fmeta = []
        try {
          const batchTargets = targets && targets.length ? targets : (explicitAt ? [] : [])
          if (batchTargets.length) {
            for (let bi = 0; bi < batchTargets.length; bi += 6) {
              const batch = batchTargets.slice(bi, bi + 6)
              const r = await runPy('frames', { bvid, at: batch })
              if (!r.ok) { if (!imgs.length) throw new Error(r.error || 'frames failed'); break }
              let fm = {}; try { fm = JSON.parse(r.text || '{}') } catch { }
              if (fm && fm.ok === false) { if (!imgs.length) throw new Error(fm.error || 'frames failed'); break }
              imgs.push(...(Array.isArray(r.images) ? r.images : [])); fmeta.push(...(Array.isArray(fm.frames) ? fm.frames : []))
            }
          } else if (!explicitAt) {
            const r = await runPy('frames', { bvid, num: Math.min(targetCount, 6) })
            if (!r.ok) throw new Error(r.error || 'frames failed')
            let fm = {}; try { fm = JSON.parse(r.text || '{}') } catch { }
            if (fm && fm.ok === false) throw new Error(fm.error || 'frames failed')
            imgs.push(...(Array.isArray(r.images) ? r.images : [])); fmeta.push(...(Array.isArray(fm.frames) ? fm.frames : []))
          }
        } catch (e) { out.frames = { status: 'error', error: safeSlice(String(e?.message || e), 260) }; if (stateDirty) writeStateFile(sessionId, bvid, st); return out }
        if (!imgs.length) { out.frames = { status: 'error', error: '没有取到画面' }; if (stateDirty) writeStateFile(sessionId, bvid, st); return out }
        const baseline = Array.isArray(st.lastBatchHashes) ? st.lastBatchHashes : []
        const newFrames = []; const newImgs = []; const newHashes = []
        let skippedDark = 0
        const subLines = (cached?.subtitle?.lines) || []
        const lineAt = (t) => { for (const l of subLines) if (t >= l.from && t <= l.to) return sanitizeWellFormed(l.text); return '' }
        const pushFrame = (idx) => {
          const im = imgs[idx]; const hash = im.hash || ''; const f = fmeta[idx] || {}; const t = Number(f.got_sec ?? f.want_sec ?? 0)
          newFrames.push({ index: idx, t, hash, subtitle: lineAt(t) })
          if (hash) newHashes.push(hash)
          newImgs.push({ mimeType: im.mimeType || 'image/jpeg', data: Buffer.from(im.data, 'base64') })
        }
        for (let i = 0; i < imgs.length; i++) {
          if (!explicitAt && newFrames.length >= targetCount) break
          const im = imgs[i]; const hash = im.hash || ''
          if (!explicitAt && typeof im.luma === 'number' && im.luma < 14) { skippedDark++; continue }
          if (!explicitAt && hash && baseline.length) {
            let minD = 64
            for (const h of baseline) { const d = hamHex(h, hash); if (d < minD) minD = d }
            if (minD <= HAM_THRESHOLD) continue
          }
          if (!explicitAt && hash) { let dup = false; for (const h of newHashes) if (hamHex(h, hash) <= HAM_THRESHOLD) { dup = true; break }; if (dup) continue }
          pushFrame(i)
        }
        const frameInfo = { status: 'ok', total: imgs.length, changed: newFrames.length, frames: newFrames, explicitAt, ...(skippedDark ? { skippedDark } : {}), ...(targets ? { candidates: targets.length } : {}) }
        frameInfo.note = explicitAt ? '按指定时刻取帧（不做历史去重）' : (newFrames.length ? '只返回与上次交付不同且不是黑场的画面；相同的画面不重复发。' : '没有发现新的、与之前不同的画面（画面变化不多）；不重复发旧图。')
        if (!explicitAt && newFrames.length < targetCount && newFrames.length > 0) frameInfo.note += ' 这次画面变化不多，只有 ' + newFrames.length + ' 张不同画面，不用相同图凑数。'
        out.frames = frameInfo
        if (!newImgs.length) { if (stateDirty) writeStateFile(sessionId, bvid, st); return out }
        const ai = await saveImagesForModel(newImgs.map((x) => ({ data: x.data, mediaType: x.mimeType })), exec)
        if (!ai.ok) { out.frames.imageAttached = false; out.frames.imageSkipReason = ai.reason; if (stateDirty) writeStateFile(sessionId, bvid, st); return out }
        out.images = [...(Array.isArray(out.images) ? out.images : []), ...ai.refs]; out.frames.imageAttached = true
        st.lastBatchHashes = [...newHashes]; st.framesAt = Date.now(); stateDirty = true
        st.usage = st.usage && typeof st.usage === 'object' ? st.usage : {}
        st.usage.detailFrames = (Number(st.usage.detailFrames) || 0) + newFrames.length
        st.usage.detailFrameTimes = (Array.isArray(st.usage.detailFrameTimes) ? st.usage.detailFrameTimes : []).concat(newFrames.map((f) => f.t))
        for (let k = 0; k < newFrames.length; k++) { try { mkdirSync(join(FRAMES, bvid), { recursive: true }); writeFileSync(join(FRAMES, bvid, (newFrames[k].hash || ('f' + newFrames[k].index)) + '.jpg'), newImgs[k].data) } catch { } }
      }
      if (stateDirty) writeStateFile(sessionId, bvid, st)
      return out
    },
  })

  // ---- tool 3: bili_brief ----
  tool({
    name: 'bili_brief',
    description: '写一份给人看的视频简报（观后感/短评/笔记），保存到本会话归档 brief.md。不传 markdown 时只列出当前可用的简报格式预设（含写作提示），不写文件；传 markdown 时保存。可以选一个适合内容的 preset，也可以不传 preset 按自己的理解自由写。不要硬把段子/娱乐写成论文；没看全、机器转写可能错字要如实写。',
    guidance: BRIEF_GUIDANCE,
    parameters: {
      bvid: { type: 'string', description: 'BV 号（或视频链接）' },
      markdown: { type: 'string', description: '可选：简报正文（Markdown，像观后感/短评/笔记，直接写正文）。不传时返回可用预设，不写文件。' },
      preset: { type: 'string', description: '可选：选用哪个简报格式预设的 id（例如 review / short / knowledge / story）；不传就是自由写。' },
    },
    async execute(args, exec) {
      const sid = String(exec?.agent?.id || '')
      const bvid = normBvid(args?.bvid)
      if (!bvid) return { ok: false, error: '需要 BV 号或含 BV 号的链接' }
      const mdRaw = args?.markdown === undefined || args?.markdown === null ? '' : String(args.markdown)
      const md = sanitizeWellFormed(mdRaw).trim()
      if (!md) {
        return { ok: true, bvid, presets: briefPresets.map((p) => ({ ...p })), note: '可以选一个适合这条视频的 preset；也可以不传 preset，按自己的理解自由写。调用 bili_brief(bvid, markdown, preset="id") 保存。' }
      }
      if (graphemeLength(md) > 200000) return { ok: false, error: '简报过长（上限 200000 字）' }
      const f = findArchiveDir(sid, bvid)
      if (!f) return { ok: false, error: '当前会话还没有这条视频的归档：先调用 bili_video(bvid) 看过再写简报' }
      const presetId = args?.preset === undefined || args?.preset === null || args?.preset === '' ? '' : String(args.preset).trim()
      let usedPreset = null
      if (presetId) {
        usedPreset = briefPresets.find((p) => p.id === presetId) || null
        if (!usedPreset) return { ok: false, error: '找不到简报预设 "' + safeSlice(presetId, 40) + '"；可用预设：' + (briefPresets.map((p) => p.id).join('、') || '无') + '。也可以不传 preset 自由写。' }
      }
      const file = join(f.dir, 'brief.md')
      try { writeFileSync(file, md.replace(/\s+$/, '') + '\n', 'utf8') } catch (e) { return { ok: false, error: '写入简报失败：' + safeSlice(String(e?.message || e), 200) } }
      const st = readStateFile(sid, bvid)
      const cov = { v: 1, bvid, sessionId: sid, updatedAt: new Date().toISOString(), preset: usedPreset ? usedPreset.id : null, briefChars: md.length, briefBytes: Buffer.byteLength(md, 'utf8'), usage: st.usage && typeof st.usage === 'object' ? st.usage : null }
      try { writeFileSync(join(f.dir, 'coverage.json'), JSON.stringify(cov, null, 2), 'utf8') } catch { }
      log('brief written for ' + bvid + ' by ' + sid + ' (' + md.length + ' chars, preset=' + (usedPreset ? usedPreset.id : 'free') + ')')
      return { ok: true, bvid, hasBrief: true, preset: usedPreset ? usedPreset.id : null, presetName: usedPreset ? usedPreset.name : null, archive: { dir: f.dir, briefFile: file, sessionId: sid, chars: md.length, bytes: Buffer.byteLength(md, 'utf8') }, note: '简报已保存' + (usedPreset ? '（使用预设：' + usedPreset.name + '）' : '（自由写作）') }
    },
  })

  // ---------- per-session binding (tools exist in every chosen main session; one shared B站 account) ----------
  const CONFIG = join(CACHE, 'config.json')
  let binding = { sessions: [] } // [{sessionId,title}] — multiple main sessions may share the tools
  try {
    const c = JSON.parse(readFileSync(CONFIG, 'utf8'))
    if (Array.isArray(c.sessions)) binding.sessions = c.sessions.filter((s) => s && s.sessionId).map((s) => ({ sessionId: String(s.sessionId), title: String(s.title || '') }))
    else if (c.sessionId) binding.sessions = [{ sessionId: String(c.sessionId), title: String(c.title || '') }]
  } catch { }
  const isBound = (sid) => binding.sessions.some((s) => s.sessionId === sid)
  function saveBinding() { try { mkdirSync(CACHE, { recursive: true }); writeFileSync(CONFIG, JSON.stringify({ sessions: binding.sessions, updatedAt: new Date().toISOString() }, null, 2), 'utf8') } catch (e) { log('save config failed ' + e.message) } }
  // A bound session can be deleted (or archived) outside the plugin. The persisted binding list must self-heal
  // from the live main-session list; otherwise deleted sessions linger in the forwarding picker and mount count.
  function pruneBindingAgainst(sess) {
    if (!sess || sess.error || !Array.isArray(sess.list)) return false
    const byId = new Map(sess.list.map((x) => [x.sessionId, x]))
    const kept = []
    const removed = []
    for (const b of binding.sessions) {
      const cur = byId.get(b.sessionId)
      if (cur) kept.push({ sessionId: b.sessionId, title: cur.title || b.title || '' })
      else removed.push(b.sessionId)
    }
    const changed = removed.length > 0 || kept.length !== binding.sessions.length || kept.some((b, i) => b.title !== binding.sessions[i].title)
    if (!changed) return false
    for (const id of removed) { try { detachAgent(id) } catch { } }
    binding.sessions = kept
    saveBinding()
    if (removed.length) log('pruned no-longer-available bound sessions: ' + removed.join(', '))
    return true
  }
  function getToolsOf(agent) { try { return (agent && agent.ctx && typeof agent.ctx.get === 'function') ? agent.ctx.get('tools') : (agent && agent.ctx ? agent.ctx.tools : null) } catch { return null } }
  function detachAgent(sid) { const ds = attached.get(sid); if (ds) { for (const d of ds) { try { d() } catch { } } attached.delete(sid); log('tools detached from ' + sid) } }
  function attachAgent(agent) {
    const sid = String((agent && agent.id) || ''); if (!sid) return false
    if (!isBound(sid)) return false
    detachAgent(sid)
    const tr = getToolsOf(agent)
    if (!tr || typeof tr.register !== 'function') { log('agent tools registry unavailable for ' + sid); return false }
    const ds = []
    for (const spec of specs) {
      try {
        const guarded = {
          ...spec, output: spec.output || textOutput,
          execute: async (args, exec) => {
            if (String(exec?.agent?.id || '') !== sid) return { ok: false, error: 'dsh-bili-lite 只挂载在已选中的会话，当前会话未启用' }
            const key = sid + '|' + (normBvid(args?.bvid) || ('raw:' + String(args?.bvid ?? '')))
            return withKeyLock(key, () => spec.execute(args, exec))
          },
        }
        const reg = tr.register(defineTool(guarded))
        if (typeof reg === 'function') ds.push(reg)
      } catch (e) { log('register tool failed ' + spec.name + ': ' + (e?.message || e)) }
    }
    if (ds.length > 0) { attached.set(sid, ds); log('tools attached to ' + sid + ' (' + ds.length + '/' + specs.length + ')') } else log('tools attach to ' + sid + ' failed (0/' + specs.length + ')')
    return ds.length > 0
  }
  function getAgents() { try { const a = ctx.get ? ctx.get('agents') : ctx.agents; return a && typeof a.list === 'function' ? a.list() : [] } catch { return [] } }
  try { ctx.on('agent/created', ({ agent }) => { try { if (agent && isBound(String(agent.id))) attachAgent(agent) } catch (e) { log('agent/created hook failed: ' + (e?.message || e)) } }) } catch (e) { log('cannot subscribe agent/created: ' + (e?.message || e)) }
  try { for (const a of getAgents()) { if (isBound(String(a?.id || ''))) attachAgent(a) } } catch (e) { log('initial attach failed: ' + (e?.message || e)) }

  async function listMainSessions() {
    try {
      const sc = ctx.sessionController || (ctx.get ? ctx.get('sessionController') : null)
      if (!sc || typeof sc.list !== 'function') return { list: [], hiddenSubagents: 0, error: 'sessionController 服务不可用' }
      const res = await sc.list({}, AbortSignal.timeout(4000))
      const items = Array.isArray(res?.items) ? res.items : (Array.isArray(res) ? res : [])
      let hidden = 0
      const list = []
      for (const it of items) {
        if (it.origin === 'subagent') { hidden++; continue }
        const sid = it.sessionId || it.id; if (!sid) continue
        const vals = it.projections?.values || {}
        const pv = vals.title ?? vals.sessionTitle ?? vals.agentTitle
        const title = (typeof pv === 'string' ? pv : (pv && typeof pv === 'object' ? (pv.title || '') : '')) || it.title || String(sid).slice(0, 8)
        list.push({ sessionId: String(sid), title, lastActive: it.updatedAt || it.lastActiveAt || it.createdAt || '' })
      }
      list.sort((a, b) => String(b.lastActive).localeCompare(String(a.lastActive)))
      return { list, hiddenSubagents: hidden }
    } catch (e) { return { list: [], hiddenSubagents: 0, error: String(e?.message || e) } }
  }
  // startup self-heal: confirm the main-session list is reachable, prune bindings for deleted/archived sessions,
  // and attach tools to still-valid bound Agents. This does not wait for the sidebar to poll a snapshot.
  try {
    const t = setTimeout(async () => {
      try {
        const r = await listMainSessions()
        log('startup session scan: ' + (r.list ? r.list.length : 0) + ' main sessions' + (r.error ? ' error=' + r.error : ''))
        if (!r.error) {
          const before = binding.sessions.length
          pruneBindingAgainst(r)
          if (binding.sessions.length !== before) log('startup binding prune: ' + before + ' -> ' + binding.sessions.length)
          for (const a of getAgents()) { const id = String(a?.id || ''); if (isBound(id)) attachAgent(a) }
        }
      } catch (e) { log('startup session scan failed: ' + (e?.message || e)) }
    }, 2500)
    t.unref?.()
  } catch { }

  // ---------- HTTP routes for sidebar UI ----------
  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      if (req.body && typeof req.body === 'object') { resolve(req.body); return }
      let data = ''
      req.on('data', (c) => { data += c; if (data.length > 1024 * 1024) reject(new Error('body too large')) })
      req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}) } catch (e) { reject(e) } })
      req.on('error', reject)
    })
  }
  function sendJson(res, status, obj) {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(obj))
  }
  function snapshot(sessions) {
    const titleOf = new Map((sessions || []).map((s) => [s.sessionId, s.title]))
    const groups = new Map()
    for (const a of listArchives()) {
      const { month, dir, meta } = a
      const briefFile = join(dir, 'brief.md')
      let hasBrief = false, briefChars = 0, briefSize = 0
      try { const s = statSync(briefFile); hasBrief = true; briefSize = s.size; briefChars = readFileSync(briefFile, 'utf8').length } catch { }
      let hasThumb = false
      try { hasThumb = !!meta.thumb && existsSync(join(THUMBS, meta.thumb)) } catch { }
      const sessionId = a.sessionId || String(meta.sessionId || '')
      const sessionTitle = titleOf.get(sessionId) || meta.sessionTitle || (sessionId ? '会话 ' + sessionId.slice(0, 8) : '')
      const item = {
        bvid: meta.bvid, title: meta.title, url: meta.url, up: meta.up, duration: meta.duration, month,
        sessionId, sessionTitle,
        hasBrief, briefChars, briefSize, hasThumb,
        thumbUrl: hasThumb ? '/dsh-bili-lite/thumb?bvid=' + encodeURIComponent(meta.bvid) + '&t=' + encodeURIComponent(meta.lastSeen || '') : '',
        audioFirst: !!(meta.audioFirst && meta.audioFirst.value), audioFirstReasons: (meta.audioFirst && meta.audioFirst.reasons) || [],
        firstSeen: meta.firstSeen, lastSeen: meta.lastSeen,
      }
      if (!groups.has(month)) groups.set(month, [])
      groups.get(month).push(item)
    }
    const arr = [...groups.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([month, items]) => ({ month, items: items.sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen))) }))
    return { groups: arr, archiveRoot: ARCHIVE_ROOT }
  }
  let snapWarned = false
  async function handleUi(body) {
    const action = String(body?.action || '')
    if (action === 'snapshot') {
      const sess = await listMainSessions()
      if (sess.error && !snapWarned) { snapWarned = true; log('listMainSessions failed: ' + sess.error) }
      pruneBindingAgainst(sess)
      const s = snapshot(sess.list)
      s.boundSessions = binding.sessions.map((b) => ({ ...b, attached: attached.has(b.sessionId) }))
      const first = binding.sessions[0]
      s.bound = { sessionId: first?.sessionId || '', title: first?.title || '', attached: first ? attached.has(first.sessionId) : false }
      s.sessions = sess.list; s.hiddenSubagents = sess.hiddenSubagents || 0; s.sessionsError = sess.error || ''
      s.loggedIn = existsSync(AUTH_FILE) && authState.loggedIn !== false
      s.account = (s.loggedIn && authState.username) ? { username: authState.username, uid: authState.uid } : null
      s.accountPending = !!(s.loggedIn && !authState.username)
      s.framePrefs = { minFrames: framePrefs.minFrames, maxFrames: framePrefs.maxFrames }
      s.watchPrefs = { ...watchPrefs }
      s.briefPresets = briefPresets.map((p) => ({ ...p }))
      return { ok: true, data: s }
    }
    if (action === 'set_frame_prefs') {
      const v = validateFramePrefs(body)
      if (!v.ok) return { ok: false, error: v.error }
      const prev = framePrefs
      try { savePrefs(v.value, watchPrefs, briefPresets); framePrefs = v.value } catch (e) { framePrefs = prev; return { ok: false, error: '保存取帧设置失败：' + safeSlice(String(e?.message || e), 200) } }
      log('frame prefs updated: min=' + framePrefs.minFrames + ' max=' + framePrefs.maxFrames)
      return { ok: true, data: { framePrefs } }
    }
    if (action === 'set_watch_prefs') {
      const src = body?.watchPrefs && typeof body.watchPrefs === 'object' && !Array.isArray(body.watchPrefs) ? body.watchPrefs : body
      const v = validateWatchPrefs(src)
      if (!v.ok) return { ok: false, error: v.error }
      const prev = watchPrefs
      try { savePrefs(framePrefs, v.value, briefPresets); watchPrefs = v.value } catch (e) { watchPrefs = prev; return { ok: false, error: '保存看片设置失败：' + safeSlice(String(e?.message || e), 200) } }
      log('watch prefs updated: shortMaxMin=' + watchPrefs.shortMaxMin + ' mediumMaxMin=' + watchPrefs.mediumMaxMin + ' pageChars=' + watchPrefs.subtitleCharsPerPage)
      return { ok: true, data: { watchPrefs: { ...watchPrefs } } }
    }
    if (action === 'set_brief_presets') {
      const src = body?.presets !== undefined ? body.presets : (Array.isArray(body) ? body : null)
      const v = validateBriefPresets(src)
      if (!v.ok) return { ok: false, error: v.error }
      const prev = briefPresets
      try { savePrefs(framePrefs, watchPrefs, v.value); briefPresets = v.value } catch (e) { briefPresets = prev; return { ok: false, error: '保存简报预设失败：' + safeSlice(String(e?.message || e), 200) } }
      log('brief presets updated: count=' + briefPresets.length)
      return { ok: true, data: { briefPresets: briefPresets.map((p) => ({ ...p })) } }
    }
    if (action === 'bind_session') {
      let ids
      if (Array.isArray(body?.sessionIds)) ids = body.sessionIds.map((x) => String(x || '')).filter(Boolean)
      else if (body?.sessionId !== undefined) ids = body.sessionId ? [String(body.sessionId)] : []
      else return { ok: false, error: 'sessionIds required' }
      ids = [...new Set(ids)]
      const sess = await listMainSessions()
      if (sess.error) return { ok: false, error: '取会话列表失败：' + sess.error }
      pruneBindingAgainst(sess)
      const byId = new Map((sess.list || []).map((s) => [s.sessionId, s]))
      const bad = ids.filter((id) => !byId.has(id) && !isBound(id))
      if (bad.length) return { ok: false, error: '包含找不到或不可选的主会话：' + bad.join(', ') }
      const prevTitle = new Map(binding.sessions.map((s) => [s.sessionId, s.title]))
      for (const k of [...attached.keys()]) if (!ids.includes(k)) detachAgent(k)
      binding.sessions = ids.map((id) => ({ sessionId: id, title: byId.get(id)?.title || prevTitle.get(id) || '' }))
      saveBinding()
      for (const a of getAgents()) { const id = String(a?.id || ''); if (isBound(id)) attachAgent(a) }
      const boundSessions = binding.sessions.map((b) => ({ ...b, attached: attached.has(b.sessionId) }))
      log('binding updated: ' + (ids.join(', ') || '(none)'))
      return { ok: true, data: { boundSessions, sessions: sess.list } }
    }
    if (action === 'history') {
      const cur = body?.cursor && typeof body.cursor === 'object' ? body.cursor : {}
      const args = {}
      if (cur.view_at != null) args.view_at = cur.view_at
      if (cur.max != null) args.max = cur.max
      if (cur.business) args.business = String(cur.business)
      const r = await runPy('history', args, 60000)
      if (!r.ok) return { ok: false, error: friendlyAuthError(r.error || '取观看历史失败') }
      let d; try { d = JSON.parse(r.text || '{}') } catch { return { ok: false, error: '观看历史返回无法解析' } }
      return { ok: true, data: d }
    }
    if (action === 'favorites') {
      const r = await runPy('favorites', {}, 60000)
      if (!r.ok) return { ok: false, error: friendlyAuthError(r.error || '取收藏夹失败') }
      let d; try { d = JSON.parse(r.text || '{}') } catch { return { ok: false, error: '收藏夹返回无法解析' } }
      return { ok: true, data: d }
    }
    if (action === 'favorite_items') {
      const mediaId = Number(body?.mediaId)
      const page = Math.max(1, Math.min(Number(body?.page) || 1, 200))
      if (!Number.isFinite(mediaId) || mediaId <= 0) return { ok: false, error: 'mediaId required' }
      const r = await runPy('favorite_items', { mediaId, page }, 60000)
      if (!r.ok) return { ok: false, error: friendlyAuthError(r.error || '取收藏内容失败') }
      let d; try { d = JSON.parse(r.text || '{}') } catch { return { ok: false, error: '收藏内容返回无法解析' } }
      return { ok: true, data: d }
    }
    if (action === 'forward') {
      const bvid = normBvid(body?.bvid); if (!bvid) return { ok: false, error: '需要一个有效的 BV 号' }
      const sid = String(body?.sessionId || '')
      const sess = await listMainSessions()
      if (!sess.error && Array.isArray(sess.list) && !sess.list.some((x) => x.sessionId === sid)) {
        pruneBindingAgainst(sess)
        return { ok: false, error: '目标会话已不存在或不可用（可能已被删除/归档），请刷新会话列表后重选' }
      }
      if (!sess.error) pruneBindingAgainst(sess)
      if (!isBound(sid)) return { ok: false, error: '只能转发给已勾选使用 dsh-bili-lite 的主会话' }
      const title = (binding.sessions.find((s) => s.sessionId === sid) || {}).title || ''
      const link = 'https://www.bilibili.com/video/' + bvid + '/'
      const text = '用户转发了一条视频请你查看，链接:' + link + '，请使用dsh-bili-lite插件工具查看'
      const message = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
      let a = null
      try { a = await ensureAgentFor(sid) } catch (e) { a = null }
      if (!a || typeof a.followup !== 'function') return { ok: false, error: '目标会话当前不可用，无法发送（' + sid + '）' }
      try { a.followup(message) } catch (e) { return { ok: false, error: '发送失败：' + safeSlice(String(e?.message || e), 240) } }
      log('forwarded video ' + bvid + ' -> ' + sid)
      return { ok: true, data: { bvid, sessionId: sid, sessionTitle: title, text } }
    }
    if (action === 'login_start') {
      try {
        const { key, url } = await loginStart()
        const qrName = 'qr_' + randomUUID() + '.png'
        const png = await renderQrPng(VENV_PY, AUTH_DIR, url, qrName)
        let pngDataUrl = ''
        if (png) { try { pngDataUrl = 'data:image/png;base64,' + readFileSync(png).toString('base64') } catch { } }
        // the QR image is only needed for the instant it takes to hand it to the UI — remove it right away
        try { unlinkSync(join(AUTH_DIR, qrName)) } catch { }
        return { ok: true, data: { key, pngDataUrl, url } }
      } catch (e) { return { ok: false, error: '生成二维码失败: ' + (e?.message || e) } }
    }
    if (action === 'login_poll') {
      const key = String(body?.key || ''); if (!key) return { ok: false, error: 'key required' }
      try {
        const r = await loginPoll(key)
        if (r.state === 'ok') { saveCredential(AUTH_DIR, r.credential); authState.loggedIn = true; authState.username = ''; authState.uid = ''; log('login ok, credential saved'); try { await checkAuth() } catch { } ; return { ok: true, data: { state: 'ok', loggedIn: true, username: authState.username, uid: authState.uid } } }
        return { ok: true, data: { state: r.state, message: r.message || '' } }
      } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
    }
    if (action === 'login_status') {
      const a = await checkAuth()
      return { ok: true, data: a }
    }
    if (action === 'logout') {
      try { rmSync(AUTH_FILE, { force: true }) } catch (e) { return { ok: false, error: '删除凭证失败: ' + (e?.message || e) } }
      if (existsSync(AUTH_FILE)) return { ok: false, error: '凭证文件仍存在，删除未生效' }
      authState.loggedIn = false; authState.username = ''; authState.uid = ''
      log('logout: credential removed')
      return { ok: true, data: { loggedIn: false } }
    }
    if (action === 'read_brief') {
      const bvid = normBvid(body?.bvid); if (!bvid) return { ok: false, error: 'bvid required' }
      const sessionId = String(body?.sessionId || '')
      const all = listArchives().filter((x) => x.meta.bvid === bvid)
      const a = sessionId ? all.find((x) => x.sessionId === sessionId) : all[0]
      if (!a) return { ok: false, error: '找不到该视频的归档' }
      try {
        const markdown = readFileSync(join(a.dir, 'brief.md'), 'utf8')
        return { ok: true, data: { markdown, meta: { ...a.meta, hasBrief: true } } }
      } catch { return { ok: false, error: '这个视频还没有简报（brief.md 不存在）' } }
    }
    if (action === 'delete_entry') {
      const bvid = normBvid(body?.bvid); if (!bvid) return { ok: false, error: 'bvid required' }
      const sessionId = String(body?.sessionId || '')
      const removed = []
      for (const a of listArchives().filter((x) => x.meta.bvid === bvid && (!sessionId || x.sessionId === sessionId))) { rmSync(a.dir, { recursive: true, force: true }); removed.push(a.dir) }
      if (!removed.length) return { ok: false, error: '找不到该视频的归档' }
      // shared caches (thumbnail / frames / transcript) are dropped only when no session's archive still references this video
      const stillUsed = listArchives().some((x) => x.meta.bvid === bvid)
      if (!stillUsed) {
        try { rmSync(join(FRAMES, bvid), { recursive: true, force: true }) } catch { }
        try { rmSync(join(TRANS, bvid + '.json'), { force: true }) } catch { }
        try { for (const f of readdirSync(THUMBS)) if (f.startsWith(bvid + '.')) unlinkSync(join(THUMBS, f)) } catch { }
      }
      try { for (const f of readdirSync(STATE)) if (f.endsWith('_' + bvid + '.json') && (!sessionId || f.startsWith(safeSid(sessionId) + '_'))) unlinkSync(join(STATE, f)) } catch { }
      return { ok: true, data: { removed } }
    }
    if (action === 'cleanup') return { ok: true, data: cleanupNow() }
    return { ok: false, error: 'unknown action: ' + action }
  }

  try {
    const webServer = ctx.get ? ctx.get('webServer') : ctx.webServer
    if (webServer && typeof webServer.register === 'function') {
      const uiHandler = async (req, res, peer) => {
        try {
          if (String(req.method || '').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
          const ct = String(req.headers?.['content-type'] || '').toLowerCase()
          if (!ct.includes('application/json')) return sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
          if (!peer || peer.principal?.kind !== 'owner') return sendJson(res, 403, { ok: false, error: 'forbidden' })
          const origin = req.headers?.origin; const host = req.headers?.host
          if (origin && host) { try { if (new URL(origin).host !== host) return sendJson(res, 403, { ok: false, error: 'cross-origin forbidden' }) } catch { return sendJson(res, 403, { ok: false, error: 'bad origin' }) } }
          let body; try { body = await readJsonBody(req) } catch (e) { return sendJson(res, 400, { ok: false, error: 'invalid JSON body: ' + String(e?.message || e) }) }
          if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { ok: false, error: 'JSON body must be an object' })
          const result = await handleUi(body)
          return sendJson(res, result && result.ok === false ? 400 : 200, result)
        } catch (e) { return sendJson(res, 500, { ok: false, error: String((e && e.message) || e) }) }
      }
      const uiDispose = webServer.register({ kind: 'exact', path: '/dsh-bili-lite/ui', auth: 'required', handler: uiHandler })
      disposers.push(uiDispose)

      const thumbHandler = async (req, res, peer) => {
        try {
          if (!peer || peer.principal?.kind !== 'owner') { res.statusCode = 403; return res.end() }
          const u = new URL(req.url || '/', 'http://127.0.0.1')
          const bvid = normBvid(u.searchParams.get('bvid') || '')
          if (!bvid) { res.statusCode = 400; return res.end() }
          let name = ''
          for (const f of readdirSync(THUMBS)) if (f.startsWith(bvid + '.')) { name = f; break }
          if (!name) { res.statusCode = 404; return res.end() }
          const buf = readFileSync(join(THUMBS, name))
          const mime = name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg'
          res.statusCode = 200; res.setHeader('content-type', mime); res.setHeader('cache-control', 'private, max-age=3600'); res.end(buf)
        } catch { try { res.statusCode = 500; res.end() } catch { } }
      }
      const thDispose = webServer.register({ kind: 'exact', path: '/dsh-bili-lite/thumb', auth: 'required', handler: thumbHandler })
      disposers.push(thDispose)
      log('routes registered: /dsh-bili-lite/ui /dsh-bili-lite/thumb')
    } else log('webServer unavailable — UI routes not registered')
  } catch (e) { log('route register failed: ' + (e?.message || e)) }

  log('dsh-bili-lite mounted. cache=' + CACHE + ' archive=' + ARCHIVE_ROOT + ' loggedIn=' + existsSync(AUTH_FILE))
}

export {
  decideAudioFirst, normBvid, friendlyAuthError, slugTitle, monthKey, MUSIC_TIDS, hamHex,
  normalizeFramePrefs, validateFramePrefs, pickAutoFrameTimes,
  loadPrefs, savePrefs,
  normalizeWatchPrefs, validateWatchPrefs, classifyVideoTier, chooseWatchMode, shouldAutoTranscribe,
  pageText, pageLines, sliceByGrapheme, splitGraphemes, graphemeLength, sanitizeWellFormed, isWellFormedText,
  encodeCursor, decodeCursor, WATCH_DEFAULTS, WATCH_LIMITS,
  defaultBriefPresets, normalizeBriefPresets, validateBriefPresets, BRIEF_PRESET_LIMITS,
}
