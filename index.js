// dsh-bili-lite —— host half
// 轻量 B 站“看片”插件：3 个只读工具 + 侧边栏 UI 的同源接口 + 归档/缓存管理。
// 取数来自随附的第三方 MIT 组件（许可见 python/LICENSE-bilibili-mcp.txt 与 LICENSE-c1overzz.txt）。
// 设计见项目档案《dsh-bili-lite：B站轻量看片插件设计》。
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync, copyFileSync, appendFileSync, unlinkSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { loadHostDeps } from './lib/hostdeps.mjs'
import { loginStart, loginPoll, saveCredential, renderQrPng, hardenDir } from './lib/login.mjs'
import { randomUUID } from 'node:crypto'
import { bootstrapVenv, checkVenvReady, readSetupState } from './lib/bootstrap.mjs'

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
function loadFramePrefs() {
  try { return normalizeFramePrefs(JSON.parse(readFileSync(PREFS_FILE, 'utf8'))) } catch { return { ...DEFAULT_FRAME_PREFS } }
}
function saveFramePrefs(prefs) {
  mkdirSync(CACHE, { recursive: true })
  writeFileSync(PREFS_FILE, JSON.stringify({ ...prefs, updatedAt: new Date().toISOString() }, null, 2), 'utf8')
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
  return t.slice(0, 300)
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
    if (!r) return { ok: false, error: 'no result from python: ' + String(stdout || '').slice(-300) }
    return r
  } catch (e) {
    const out = parseMarker(e.stdout || '')
    if (out) return out
    return { ok: false, error: 'python failed: ' + (e.message || String(e)) + ' ' + String(e.stderr || '').slice(-300) }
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

// ---------- archive ----------
function slugTitle(t) {
  const s = String(t || 'untitled').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 20)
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
const BRIEF_GUIDANCE = { section: 'dsh-bili-lite-brief', order: 'MCP_SERVERS', text: '【dsh-bili-lite 简报约定】只要用 bili_video 或 bili_look 看过/听过一条 B 站视频，本会话就必须在了解内容后主动调用 bili_brief(bvid, markdown) 写一份简报，存进该视频在本会话的归档（每个会话只写自己的归档）。格式：简体中文，第一人称“我”，像观后感而不是流水账或会议纪要，以自然段落为主；必须包含：①开头一句话观感/态度，有温度；②它到底讲了什么——用自己的话保住原义、核心观点、关键例子、数字与结论，引用原话用 > 并带时间戳如 [03:12]；③情绪与风格——情绪曲线、语气用词、节奏留白、画面与配乐调性，看到的/听到的/推测的分开写；④手法拆解 3–5 点（叙事结构、镜头与剪辑节奏、标题封面包装等真正起作用的点）；⑤我能学什么——落到具体剪辑动作，最多 3 条；⑥存疑与证据边界——没字幕、没看画面、没听到音频或歌词是机器识别有错字，都如实写明，不编造。十分钟内的视频约 500–800 字，更长的分节写。用户明确只要速查记录时从其要求，但仍须标明证据范围。' }

export function apply(ctx) {
  ensureLayout()
  let framePrefs = loadFramePrefs()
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
    return { loggedIn: ok, username: authState.username, uid: authState.uid, detail: raw.replace(/bili_login/g, '面板扫码登录').slice(0, 300) || String(r.error || '') }
  }
  let cleanupTimer = null
  try { cleanupTimer = setInterval(() => { try { cleanupNow() } catch { } }, 24 * 3600e3); cleanupTimer.unref?.() } catch { }
  // if a credential is already on disk, resolve the account nickname/uid shortly after startup (cached in authState)
  if (existsSync(AUTH_FILE)) { try { const t = setTimeout(() => { checkAuth().catch(() => { }) }, 1500); t.unref?.() } catch { } }
  // diagnostic: which local speech-to-text providers does the Host expose? (logged once)
  try { const t = setTimeout(() => { try { const st = ctx.get('speechToText'); if (st?.snapshot) { const s = st.snapshot(); log('speechToText providers: ' + JSON.stringify(s.providers.map((p) => ({ id: String(p.id), name: p.name, location: p.location, phase: p.preparation?.phase })))) } else log('speechToText service not available') } catch (e) { log('speechToText probe failed: ' + (e?.message || e)) } }, 3000); t.unref?.() } catch { }

  // Local audio transcription via the Host's speechToText service (the same registry realvoice uses for SenseVoice).
  async function runAsr(bvid, exec) {
    const service = ctx.get ? ctx.get('speechToText') : null
    if (!service || typeof service.snapshot !== 'function') return { status: 'unavailable', engine: 'none', reason: '宿主 speechToText 服务不可用：请在 DSH 开启语音输入（本机 SenseVoice）' }
    let snap; try { snap = service.snapshot() } catch (e) { return { status: 'error', error: '读取语音服务状态失败：' + (e?.message || e) } }
    const providers = Array.isArray(snap?.providers) ? snap.providers : []
    const locals = providers.filter((p) => p.location === 'host-local' || p.location === 'local')
    const p = locals.find((x) => /sensevoice/i.test(String(x.id))) || locals[0] || null
    if (!p) return { status: 'unavailable', engine: 'none', reason: '没有已注册的本机语音识别 provider：请在 DSH「模型管理 → 语音识别」确认本机 SenseVoice 已启用', providers: providers.map((x) => ({ id: String(x.id), location: x.location })) }
    const phase = p.preparation?.phase || 'unprepared'
    if (phase === 'failed') return { status: 'error', engine: 'sensevoice', phase, error: '语音模型准备失败：' + String(p.preparation?.message || 'unknown').slice(0, 260) }
    if (phase === 'unavailable') return { status: 'unavailable', engine: 'sensevoice', phase, reason: '本机语音识别不可用：' + String(p.preparation?.reason || '') }
    if (!['ready', 'standby', 'waking'].includes(phase)) {
      // kick off host-side preparation (first time may download the ~239MB model) and report progress without blocking
      if (['unprepared', 'cancelled'].includes(phase) || !p.preparation) { try { service.prepare(String(p.id)) } catch (e) { return { status: 'error', engine: 'sensevoice', error: '启动语音模型准备失败：' + (e?.message || e) } } }
      const prep = p.preparation || {}
      const pending = { status: 'preparing', engine: 'sensevoice', providerId: String(p.id), provider: p.name || '', phase: prep.phase || phase, note: '本机语音识别模型尚未就绪（首次约需下载 239MB）；已请求宿主开始准备，请稍后再次调用 bili_look 的 audio。' }
      if (prep.totalBytes) pending.progress = { doneBytes: prep.completedBytes || 0, totalBytes: prep.totalBytes }
      return pending
    }
    const cacheFile = join(TRANS, bvid + '.asr.json')
    const ASR_VERSION = 2 // v2: ~7-12s chunks (v1 was 16-26s)
    try {
      const c = JSON.parse(readFileSync(cacheFile, 'utf8'))
      if (c && c.text != null && c.v === ASR_VERSION && (Date.now() - Number(c.at || 0)) < TTL_MS.transcripts) {
        return { status: 'ok', engine: 'sensevoice-small', providerId: String(p.id), provider: p.name || 'SenseVoiceSmall', segments: c.segments || [], text: c.text, seconds: c.seconds, cached: true, note: '本机 SenseVoiceSmall 识别（DSH speechToText）；按静音切成约 7–12 秒的段，时间戳为段级；歌词/歌声可能错词。' }
      }
    } catch { }
    let meta = null
    try {
      const r = await runPy('audio_chunks', { bvid }, 360000)
      if (!r.ok) return { status: 'error', error: '取音频/解码失败：' + String(r.error || 'unknown').slice(0, 260) }
      meta = JSON.parse(r.text || '{}')
    } catch (e) { return { status: 'error', error: '取音频/解码失败：' + String(e?.message || e).slice(0, 260) } }
    const chunks = Array.isArray(meta.chunks) ? meta.chunks : []
    if (!chunks.length) { try { rmSync(meta.dir, { recursive: true, force: true }) } catch { } return { status: 'error', error: '音频切段为空' } }
    const segments = []; const texts = []
    try {
      for (const ch of chunks) {
        const buf = readFileSync(ch.path)
        const spec = service.resolve({ audio: new Uint8Array(buf), providerId: p.id, language: 'auto' })
        const timeout = AbortSignal.timeout(180000)
        const sig = exec?.signal ? AbortSignal.any([exec.signal, timeout]) : timeout
        const tr = await service.transcribe(spec, sig)
        const text = String(tr?.text || '').trim()
        if (text) { segments.push({ from: ch.from, to: ch.to, text }); texts.push(text) }
      }
    } catch (e) {
      return { status: 'error', error: '语音识别失败：' + String(e?.message || e).slice(0, 300) }
    } finally {
      try { rmSync(meta.dir, { recursive: true, force: true }) } catch { }
    }
    const full = texts.join('\n')
    try { writeFileSync(cacheFile, JSON.stringify({ v: ASR_VERSION, at: Date.now(), bvid, engine: 'sensevoice-small', seconds: meta.seconds, segments, text: full }), 'utf8') } catch { }
    return { status: 'ok', engine: 'sensevoice-small', providerId: String(p.id), provider: p.name || 'SenseVoiceSmall', seconds: meta.seconds, segments, text: full, note: '本机 SenseVoiceSmall 识别（DSH speechToText）；按静音切成约 7–12 秒的段，时间戳为段级；歌词/歌声可能错词。' }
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
  ctx.effect(() => () => { if (cleanupTimer) { clearInterval(cleanupTimer); cleanupTimer = null } for (const d of disposers.splice(0)) { try { d() } catch { } } for (const sid of [...attached.keys()]) detachAgent(sid) }, 'dsh-bili-lite: dispose')
  const tool = (spec) => { specs.push(spec) }

  // ---- tool 1: bili_video ----
  tool({
    name: 'bili_video',
    description: '看一个 B 站视频的基本信息：标题/UP/时长/分区/简介/标签/统计、AI 字幕（带时间戳）、Top 热门评论，并给出 audio-first 判定（该听还是该看）和本会话的归档目录。只读。看完后请调用 bili_brief(bvid, markdown) 写简报。',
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
      if (!r.ok) return { ok: false, error: r.error || '取数失败' }
      let data
      try { data = JSON.parse(r.text) } catch { return { ok: false, error: 'overview 返回无法解析' } }
      const basic = data.basic || {}
      basic.bvid = normBvid(basic.bvid) || bvid
      const visual = data.visual || {}
      const visualOk = Number(visual.sampled) > 0 && visual.error === undefined
      const audioFirst = decideAudioFirst(basic, visual)
      const arch = ensureArchive(basic, audioFirst, visualOk, sid)
      writeTranscript(bvid, { subtitle: data.subtitle || null, visual, duration: basic.duration || 0 })

      // cover: saved as the sidebar thumbnail AND handed to the model as an image when possible
      let coverImage = null
      let coverNote = ''
      try {
        const cv = await runPy('cover', { bvid })
        if (cv.ok && cv.images && cv.images[0]) {
          saveThumb(bvid, cv.images[0], sid)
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
          if (canImage) {
            try { const refs = await attachments.saveImages([{ data: Buffer.from(cv.images[0].data, 'base64'), mediaType: cv.images[0].mimeType || 'image/jpeg' }]); coverImage = refs[0]; coverNote = '封面图见附件' } catch (e) { coverNote = '封面存图失败：' + (e?.message || e) }
          } else coverNote = '封面已存为侧边栏缩略图，但当前模型不支持图片输入或附件服务不可用，未随本次返回'
        } else coverNote = '封面未取到'
      } catch (e) { coverNote = '封面未取到' }

      const sub = data.subtitle || { status: 'none', lines: [] }
      let subOut
      if (sub.status === 'ok') {
        let total = 0; const lines = []; let truncated = false
        for (const ln of sub.lines || []) {
          total += ln.text.length
          if (total > CUT.subtitle) { truncated = true; break }
          lines.push({ from: ln.from, to: ln.to, text: ln.text })
        }
        subOut = { status: 'ok', lang: sub.lang || '', lineCount: (sub.lines || []).length, lines, truncated }
      } else if (sub.status === 'login_required') subOut = { status: 'login_required', lines: [], note: '需要登录：请在侧边栏「轻量看B站 → 设置」里扫码登录' }
      else if (sub.status === 'error') subOut = { status: 'error', error: sub.error || 'subtitle failed' }
      else subOut = { status: 'none', lines: [], note: '该视频没有 AI 字幕' }

      const cm = data.comments || { items: [] }
      const items = (cm.items || []).slice(0, 12).map((c) => ({ user: c.user || '', text: String(c.content ?? c.text ?? '').slice(0, CUT.comment), like: c.like || 0, rcount: c.reply_count ?? c.rcount ?? 0 }))

      // remember that this session has already been given the subtitle, so the next bili_look won't repeat it
      try {
        if (subOut.status === 'ok' && Array.isArray(sub.lines) && sub.lines.length) {
          const all = sub.lines
          const sig = 'v1:' + all.length + ':' + all[0].text + '|' + all[all.length - 1].text
          const sf = join(STATE, sid + '_' + bvid + '.json')
          let sstate = {}; try { sstate = JSON.parse(readFileSync(sf, 'utf8')) } catch { }
          sstate.textSig = sig
          writeFileSync(sf, JSON.stringify(sstate), 'utf8')
        }
      } catch { }

      return {
        ok: true, bvid, title: basic.title || '', up: basic.author || '', duration: basic.duration || 0,
        tname: basic.tname || '', tparent: basic.tparent || '', tid: basic.tid ?? null, stats: basic.stat || {}, tags: basic.tags || [],
        desc: String(basic.description || '').slice(0, CUT.desc),
        audioFirst,
        visual: { sampled: visual.sampled ?? 0, changes: visual.changes ?? 0, changeTimes: (visual.change_times || []).slice(0, 60), stepSec: visual.step_sec ?? 0 },
        subtitle: subOut,
        topComments: items,
        commentsError: cm.error ? friendlyAuthError(cm.error) : null,
        ...(coverImage ? { image: coverImage } : {}),
        cover: { attached: !!coverImage, note: coverNote },
        archive: { dir: arch.dir, hasBrief: arch.hasBrief, briefFile: join(arch.dir, 'brief.md'), sessionId: sid },
        hint: (audioFirst.value ? 'audio-first：默认走音频+字幕，另附设置范围内的抽样画面（张数由设置页「最少/最多取帧数」决定，默认最少 4、最多 8 张）；想看更多画面请调用 bili_look 的 want:["frames"]。' : '想看画面用 bili_look。') + (arch.hasBrief ? '这条已有简报，可用 bili_brief 更新。' : '看完后请调用 bili_brief(bvid, markdown) 把简报写进归档。'),
      }
    },
  })

  // ---- tool 2: bili_look ----
  tool({
    name: 'bili_look',
    description: '看/听一个 B 站视频。want 可任意组合：["frames"] 只看画面（只返回与上次交付相比有变化、且不是黑场的帧）、["subtitle"] 只要字幕（与上次交付相同则不重复输出）、["audio"] 请求本机音频转写（借 DSH 语音识别 SenseVoiceSmall，说话/口播较准，唱歌可能错词；模型未就绪时返回 preparing，未启用时返回 unavailable）；不传则按 audio-first 自动决定（听音优先→audio+subtitle+抽样画面；否则 frames+subtitle）。自动取帧张数由用户在侧边栏设置页配置的最少/最多张数决定（默认最少 4、最多 8，可调 1–24）。',
    guidance: BRIEF_GUIDANCE,
    parameters: {
      bvid: { type: 'string', description: 'BV 号（或视频链接）' },
      want: { type: 'array', items: { type: 'string', enum: ['frames', 'audio', 'subtitle'] }, description: '要哪些内容：frames / audio / subtitle，可任意组合' },
      at: { type: 'array', items: { type: 'number' }, description: '指定秒数列表取帧（单次请求最多 6 个；显式指定时不受最少/最多设置限制，也不做变化与历史去重）' },
      num: { type: 'number', description: '自动取帧的目标张数（1–24，受设置页「最少取帧数/最多取帧数」约束，结果不少于最少、不多于最多）；不传默认取设置页的最多张数（默认 8）' },
    },
    output: imageOutput,
    async execute(args, exec) {
      const bvid = normBvid(args?.bvid)
      if (!bvid) return { ok: false, error: '需要 BV 号或含 BV 号的链接' }
      const sessionId = String(exec?.agent?.id || 'default')
      const explicitAt = Array.isArray(args?.at) && args.at.length > 0
      const at = explicitAt ? args.at.map(Number).filter(Number.isFinite).slice(0, 6) : undefined

      let meta = null
      try { const f = findArchiveDir(sessionId, bvid); if (f) meta = readMeta(f.dir) } catch { }
      let cached = readTranscript(bvid)
      let audioFirst = meta?.audioFirst?.value
      if (audioFirst === undefined) {
        if (!Array.isArray(args?.want) || args.want.length === 0) {
          const r = await runPy('overview', { bvid, comments: 1 })
          if (!r.ok) return { ok: false, error: r.error || '取数失败' }
          let data; try { data = JSON.parse(r.text) } catch { return { ok: false, error: '返回无法解析' } }
          audioFirst = decideAudioFirst(data.basic || {}, data.visual || {}).value
          writeTranscript(bvid, { subtitle: data.subtitle || null, visual: data.visual || {}, duration: data.basic?.duration || 0 })
          cached = readTranscript(bvid)
        } else audioFirst = false
      }
      const wantExplicit = Array.isArray(args?.want) && args.want.length > 0
      let want = wantExplicit ? args.want.filter((w) => ['frames', 'audio', 'subtitle'].includes(w)) : null
      if (!want || !want.length) want = audioFirst ? ['audio', 'subtitle', 'frames'] : ['frames', 'subtitle']
      // Auto frame count comes from the user's settings range; an explicit `num` only moves the
      // target inside [minFrames, maxFrames]. Explicit `at` bypasses the range (up to 6 per call).
      const requestedNum = (args?.num !== undefined && args?.num !== null && Number.isFinite(Number(args.num))) ? Math.round(Number(args.num)) : framePrefs.maxFrames
      const targetCount = explicitAt ? at.length : Math.max(framePrefs.minFrames, Math.min(framePrefs.maxFrames, requestedNum))

      const out = { ok: true, bvid, want, audioFirst: !!audioFirst, sessionId }
      try { const fa = findArchiveDir(sessionId, bvid); const hb = !!(fa && existsSync(join(fa.dir, 'brief.md'))); out.brief = { hasBrief: hb, hint: hb ? '这条已有简报，可用 bili_brief 更新' : '看完后请调用 bili_brief(bvid, markdown) 写简报' } } catch { }
      const stateFile = join(STATE, sessionId + '_' + bvid + '.json')
      let st = {}; try { st = JSON.parse(readFileSync(stateFile, 'utf8')) } catch { }
      const saveState = () => { try { writeFileSync(stateFile, JSON.stringify(st), 'utf8') } catch { } }
      let textError = ''

      // ---- subtitle / audio (text side) ----
      if (want.includes('subtitle') || want.includes('audio')) {
        if (!cached) {
          const r = await runPy('overview', { bvid, comments: 1 })
          if (r.ok) { try { const d = JSON.parse(r.text); writeTranscript(bvid, { subtitle: d.subtitle || null, visual: d.visual || {}, duration: d.basic?.duration || 0 }); cached = readTranscript(bvid) } catch { } }
          else textError = r.error || 'overview failed'
        }
        const sub = cached?.subtitle
        const lines = sub && sub.status === 'ok' ? (sub.lines || []) : []
        if (want.includes('subtitle')) {
          if (sub && sub.status === 'ok' && lines.length) {
            const sig = 'v1:' + lines.length + ':' + lines[0].text + '|' + lines[lines.length - 1].text
            if (st.textSig === sig) out.subtitle = { status: 'ok', unchanged: true, lineCount: lines.length, note: '字幕与上次交付相同，不重复输出' }
            else {
              let total = 0; const kept = []; let truncated = false
              for (const ln of lines) { total += ln.text.length; if (total > CUT.subtitle) { truncated = true; break } kept.push(ln) }
              out.subtitle = { status: 'ok', lang: sub.lang || '', lineCount: lines.length, lines: kept, truncated }
              st.textSig = sig
            }
          } else if (sub && sub.status === 'login_required') out.subtitle = { status: 'login_required', note: '需要登录：请在侧边栏「轻量看B站 → 设置」里扫码登录' }
          else if (sub && sub.status === 'error') out.subtitle = { status: 'error', error: sub.error || 'subtitle failed' }
          else out.subtitle = { status: textError ? 'error' : 'none', note: textError || '该视频没有 AI 字幕', ...(textError ? { error: textError } : {}) }
        }
        if (want.includes('audio')) {
          try { out.audio = await runAsr(bvid, exec) } catch (e) { out.audio = { status: 'error', error: '语音识别异常：' + String(e?.message || e).slice(0, 260) } }
        }
      }

      // ---- frames ----
      if (want.includes('frames')) {
        let targets = explicitAt ? at : null
        if (!targets) {
          let cachedNow = cached || readTranscript(bvid)
          let ct = cachedNow?.visual?.change_times || cachedNow?.visual?.changeTimes || []
          let duration = Number(meta?.duration || cachedNow?.duration || 0)
          if ((!Array.isArray(ct) || !ct.length) && !duration) {
            // legacy/partial cache (no visual change points and no duration): refresh overview once
            const rr = await runPy('overview', { bvid, comments: 1 })
            if (rr.ok) {
              try {
                const d = JSON.parse(rr.text || '{}')
                writeTranscript(bvid, { subtitle: d.subtitle || cachedNow?.subtitle || null, visual: d.visual || {}, duration: d.basic?.duration || 0 })
                cached = readTranscript(bvid); cachedNow = cached
                ct = cachedNow?.visual?.change_times || cachedNow?.visual?.changeTimes || []
                duration = Number(meta?.duration || cachedNow?.duration || 0)
              } catch { }
            }
          }
          // targetCount + 2 extra candidates: some may be skipped (near-black / dHash duplicates)
          targets = pickAutoFrameTimes(ct, duration, targetCount, 2)
        }
        let imgs = []; let fmeta = []
        try {
          if (targets && targets.length) {
            // bili_frames accepts at most 6 timestamps per call → fetch in batches, cap at 24 timestamps
            for (let bi = 0; bi < targets.length; bi += 6) {
              const batch = targets.slice(bi, bi + 6)
              const r = await runPy('frames', { bvid, at: batch })
              if (!r.ok) { if (!imgs.length) throw new Error(r.error || 'frames failed'); break }
              let fm = {}; try { fm = JSON.parse(r.text || '{}') } catch { }
              if (fm && fm.ok === false) { if (!imgs.length) throw new Error(fm.error || 'frames failed'); break }
              imgs = imgs.concat(Array.isArray(r.images) ? r.images : [])
              fmeta = fmeta.concat(Array.isArray(fm.frames) ? fm.frames : [])
              // enough candidates gathered (only useful when a batch had duplicates/black frames)
              if (targets.length <= 6) break
            }
          } else {
            // no change points and unknown duration: fall back to Python's uniform sampler (up to 6/call)
            const r = await runPy('frames', { bvid, num: Math.min(targetCount, 6) })
            if (!r.ok) throw new Error(r.error || 'frames failed')
            let fm = {}; try { fm = JSON.parse(r.text || '{}') } catch { }
            if (fm && fm.ok === false) throw new Error(fm.error || 'frames failed')
            imgs = Array.isArray(r.images) ? r.images : []
            fmeta = Array.isArray(fm.frames) ? fm.frames : []
          }
        } catch (e) {
          out.frames = { status: 'error', error: String(e?.message || e) }; saveState(); return out
        }
        if (!imgs.length) { out.frames = { status: 'error', error: 'bili_frames 没有返回任何画面' }; saveState(); return out }
        const baseline = Array.isArray(st.lastBatchHashes) ? st.lastBatchHashes : []
        const newFrames = []; const newImgs = []; const newHashes = []
        const reserve = [] // only used to top up the first batch to minFrames when too few distinct frames exist
        let skippedDark = 0
        const subLines = (cached?.subtitle?.lines) || []
        const lineAt = (t) => { for (const l of subLines) if (t >= l.from && t <= l.to) return l.text; return '' }
        const pushFrame = (idx) => {
          const im = imgs[idx]; const hash = im.hash || ''
          const f = fmeta[idx] || {}
          const t = Number(f.got_sec ?? f.want_sec ?? 0)
          newFrames.push({ index: idx, t, hash, subtitle: lineAt(t) })
          if (hash) newHashes.push(hash)
          newImgs.push({ mimeType: im.mimeType || 'image/jpeg', data: Buffer.from(im.data, 'base64') })
        }
        for (let i = 0; i < imgs.length; i++) {
          if (!explicitAt && newFrames.length >= targetCount) break
          const im = imgs[i]; const hash = im.hash || ''
          // auto mode: skip near-black frames (fade-out / end card) and move on to the next candidate
          if (!explicitAt && typeof im.luma === 'number' && im.luma < 14) { skippedDark++; continue }
          // 1) filter out anything unchanged vs the previously delivered batch
          if (!explicitAt && hash && baseline.length) {
            let minD = 64
            for (const h of baseline) { const d = hamHex(h, hash); if (d < minD) minD = d }
            if (minD <= HAM_THRESHOLD) continue
          }
          // 2) prefer visually distinct frames inside this batch
          let dup = false
          if (!explicitAt && hash) for (const h of newHashes) if (hamHex(h, hash) <= HAM_THRESHOLD) { dup = true; break }
          if (dup) { if (!baseline.length) reserve.push(i); continue }
          pushFrame(i)
        }
        // 3) first batch only: if distinct candidates are fewer than the user's minimum, top up with reserve frames
        if (!explicitAt && !baseline.length) {
          const need = Math.min(targetCount, framePrefs.minFrames)
          for (const idx of reserve) { if (newFrames.length >= need) break; pushFrame(idx) }
        }
        const frameInfo = {
          status: 'ok', total: imgs.length, changed: newFrames.length, frames: newFrames, hashThreshold: HAM_THRESHOLD, explicitAt, skippedDark,
          targetCount, minFrames: framePrefs.minFrames, maxFrames: framePrefs.maxFrames,
          note: explicitAt ? '按指定时间点取帧（不做历史去重）' : ('自动取帧按设置范围：最少 ' + framePrefs.minFrames + ' 张、最多 ' + framePrefs.maxFrames + ' 张，本次目标 ' + targetCount + ' 张。只返回与上次交付相比有明显变化、且不是黑场的帧（dHash 汉明距离 > 8）；首次优先取互不重复的画面，不足最少张数时用相近候选补足；重复调用只补新变化帧、没变就不给图'),
        }
        if (targets) frameInfo.candidates = targets.length
        out.frames = frameInfo
        if (!newImgs.length) { out.frames.note = '画面与上次交付相比没有明显变化，本次不返回图片（自动取帧目标 ' + targetCount + ' 张；最少 ' + framePrefs.minFrames + '、最多 ' + framePrefs.maxFrames + '）'; saveState(); return out }
        const attachments = ctx.get('attachments')
        const llm = ctx.get('llm')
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
        if (!canImage) { out.frames.imageAttached = false; out.frames.imageSkipReason = '当前模型不支持图片输入或 attachments/llm 服务不可用；本次未交付图片，去重状态未推进'; saveState(); return out }
        try {
          const refs = await attachments.saveImages(newImgs.map((x) => ({ data: x.data, mediaType: x.mimeType })))
          out.images = refs; out.frames.imageAttached = true
          // commit the baseline only after the images were actually handed over
          st.lastBatchHashes = [...newHashes]
          st.framesAt = Date.now()
          for (let k = 0; k < newFrames.length; k++) { try { mkdirSync(join(FRAMES, bvid), { recursive: true }); writeFileSync(join(FRAMES, bvid, (newFrames[k].hash || ('f' + newFrames[k].index)) + '.jpg'), newImgs[k].data) } catch { } }
          saveState()
        } catch (e) { out.frames.imageAttached = false; out.frames.imageSkipReason = 'saveImages failed: ' + (e?.message || e); saveState() }
      } else saveState()
      return out
    },
  })

  // ---- tool 3: bili_brief ----
  tool({
    name: 'bili_brief',
    description: '把本会话对某条视频的简报正文写入它的归档 brief.md（只写当前会话自己的归档，不碰其他会话的）。bvid 必须先用 bili_video 看过、归档已存在。'
      + 'markdown 的写法：像观后感，不是流水账或会议纪要；第一人称“我”，以自然段落为主。'
      + '必须包含：①开头一句话观感/态度，有温度；'
      + '②它到底讲了什么：用自己的话保住原义、核心观点、关键例子、数字与结论，引用原话用 > 并带时间戳 [03:12]；'
      + '③情绪与风格：情绪曲线、语气与用词、节奏留白、画面与配乐调性，看到的/听到的/推测的要分开写；'
      + '④手法拆解 3–5 点：叙事结构、镜头与剪辑节奏、标题封面包装等真正起作用的点；'
      + '⑤我能学什么：落到具体剪辑动作，最多 3 条；'
      + '⑥存疑与证据边界：没字幕、没看画面或没听到音频就直说，不编造。'
      + '十分钟内的视频约 500–800 字，更长的分节写。',
    guidance: BRIEF_GUIDANCE,
    parameters: {
      bvid: { type: 'string', description: 'BV 号（或视频链接）' },
      markdown: { type: 'string', description: '简报正文（Markdown），直接写正文，不要只写标题或大纲' },
    },
    async execute(args, exec) {
      const sid = String(exec?.agent?.id || '')
      const bvid = normBvid(args?.bvid)
      if (!bvid) return { ok: false, error: '需要 BV 号或含 BV 号的链接' }
      const md = String(args?.markdown ?? '').trim()
      if (!md) return { ok: false, error: 'markdown 不能为空：请写完整的简报正文' }
      if (md.length > 200000) return { ok: false, error: '简报过长（上限 200000 字）' }
      const f = findArchiveDir(sid, bvid)
      if (!f) return { ok: false, error: '当前会话还没有这条视频的归档：先调用 bili_video(bvid) 看过再写简报' }
      const file = join(f.dir, 'brief.md')
      try { writeFileSync(file, md.replace(/\s+$/, '') + '\n', 'utf8') } catch (e) { return { ok: false, error: '写入简报失败：' + (e?.message || e) } }
      log('brief written for ' + bvid + ' by ' + sid + ' (' + md.length + ' chars)')
      return { ok: true, bvid, hasBrief: true, archive: { dir: f.dir, briefFile: file, sessionId: sid, chars: md.length, bytes: Buffer.byteLength(md, 'utf8') }, note: '简报已保存；侧边栏对应条目的「简报」按钮可以打开它' }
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
        const guarded = { ...spec, output: spec.output || textOutput, execute: async (args, exec) => { if (String(exec?.agent?.id || '') !== sid) return { ok: false, error: 'dsh-bili-lite 只挂载在已选中的会话，当前会话未启用' }; return spec.execute(args, exec) } }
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
  // startup diagnostic: confirm the main-session list is reachable (logged once)
  try { const t = setTimeout(async () => { try { const r = await listMainSessions(); log('startup session scan: ' + (r.list ? r.list.length : 0) + ' main sessions' + (r.error ? ' error=' + r.error : '')) } catch (e) { log('startup session scan failed: ' + (e?.message || e)) } }, 2500); t.unref?.() } catch { }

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
      const s = snapshot(sess.list)
      s.boundSessions = binding.sessions.map((b) => ({ ...b, attached: attached.has(b.sessionId) }))
      const first = binding.sessions[0]
      s.bound = { sessionId: first?.sessionId || '', title: first?.title || '', attached: first ? attached.has(first.sessionId) : false }
      s.sessions = sess.list; s.hiddenSubagents = sess.hiddenSubagents || 0; s.sessionsError = sess.error || ''
      s.loggedIn = existsSync(AUTH_FILE) && authState.loggedIn !== false
      s.account = (s.loggedIn && authState.username) ? { username: authState.username, uid: authState.uid } : null
      s.accountPending = !!(s.loggedIn && !authState.username)
      s.framePrefs = { minFrames: framePrefs.minFrames, maxFrames: framePrefs.maxFrames }
      return { ok: true, data: s }
    }
    if (action === 'set_frame_prefs') {
      const v = validateFramePrefs(body)
      if (!v.ok) return { ok: false, error: v.error }
      const prev = framePrefs
      try { saveFramePrefs(v.value); framePrefs = v.value } catch (e) { framePrefs = prev; return { ok: false, error: '保存取帧设置失败：' + String(e?.message || e).slice(0, 200) } }
      log('frame prefs updated: min=' + framePrefs.minFrames + ' max=' + framePrefs.maxFrames)
      return { ok: true, data: { framePrefs } }
    }
    if (action === 'bind_session') {
      let ids
      if (Array.isArray(body?.sessionIds)) ids = body.sessionIds.map((x) => String(x || '')).filter(Boolean)
      else if (body?.sessionId !== undefined) ids = body.sessionId ? [String(body.sessionId)] : []
      else return { ok: false, error: 'sessionIds required' }
      ids = [...new Set(ids)]
      const sess = await listMainSessions()
      if (sess.error) return { ok: false, error: '取会话列表失败：' + sess.error }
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
      if (!isBound(sid)) return { ok: false, error: '只能转发给已勾选使用 dsh-bili-lite 的主会话' }
      const title = (binding.sessions.find((s) => s.sessionId === sid) || {}).title || ''
      const link = 'https://www.bilibili.com/video/' + bvid + '/'
      const text = '用户转发了一条视频请你查看，链接:' + link + '，请使用dsh-bili-lite插件工具查看'
      const message = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
      let a = null
      try { a = await ensureAgentFor(sid) } catch (e) { a = null }
      if (!a || typeof a.followup !== 'function') return { ok: false, error: '目标会话当前不可用，无法发送（' + sid + '）' }
      try { a.followup(message) } catch (e) { return { ok: false, error: '发送失败：' + String(e?.message || e).slice(0, 240) } }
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

export { decideAudioFirst, normBvid, friendlyAuthError, slugTitle, monthKey, MUSIC_TIDS, hamHex, normalizeFramePrefs, validateFramePrefs, pickAutoFrameTimes }
