// dsh-bili-lite: first-run runtime bootstrap.
// DSH ships a Python 3.12 runtime (dsh-runtimes/<id>/dependencies/python/python.exe).
// If the plugin's private venv is missing or incomplete, create it inside the
// user's cache dir and install python/requirements.txt (no global changes).
import { existsSync, mkdirSync, readdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { spawn, spawnSync } from 'node:child_process'

const IMPORT_PROBE = 'import bilibili_api, aiohttp, mcp, qrcode, PIL, imageio_ffmpeg'
const MIRROR = 'https://pypi.tuna.tsinghua.edu.cn/simple'

function candidateList() {
  const out = []
  if (process.env.DSH_BILI_LITE_PYTHON) out.push({ cmd: process.env.DSH_BILI_LITE_PYTHON, args: [] })
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const rtRoot = join(dshHome, 'dsh-runtimes')
  try {
    for (const d of readdirSync(rtRoot)) {
      if (d === 'dsh-primary-runtime') continue
      out.push({ cmd: join(rtRoot, d, 'dependencies', 'python', 'python.exe'), args: [] })
    }
  } catch { }
  out.push({ cmd: join(rtRoot, 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'), args: [] })
  out.push({ cmd: 'py', args: ['-3'] })
  out.push({ cmd: 'python', args: [] })
  out.push({ cmd: 'python3', args: [] })
  return out
}

/** Find a Python 3.9+ interpreter shipped with DSH (or available on PATH). */
export function findBootstrapPython() {
  for (const c of candidateList()) {
    const isPath = /[\\/]/.test(c.cmd)
    if (isPath && !existsSync(c.cmd)) continue
    try {
      const r = spawnSync(c.cmd, [...c.args, '-c', 'import sys, venv, ensurepip; print(sys.version_info[0], sys.version_info[1])'], { encoding: 'utf8', timeout: 15000, windowsHide: true })
      const m = /^(\d+)\s+(\d+)/m.exec(String(r.stdout || ''))
      if (r.status === 0 && m && Number(m[1]) === 3 && Number(m[2]) >= 9) return c
    } catch { }
  }
  return null
}

/** Quick check that an existing venv is importable (all runtime deps present). */
export function checkVenvReady(venvPy) {
  if (!existsSync(venvPy)) return false
  try {
    const r = spawnSync(venvPy, ['-c', IMPORT_PROBE], { encoding: 'utf8', timeout: 30000, windowsHide: true })
    return r.status === 0
  } catch { return false }
}

function runLogged(cmd, args, { env, timeoutMs, logFn, label }) {
  return new Promise((resolve) => {
    let tail = ''
    let settled = false
    const done = (code, extra) => { if (settled) return; settled = true; resolve({ code: code ?? 1, tail: (tail + (extra ? '\n' + extra : '')).slice(-1600) }) }
    let child
    try { child = spawn(cmd, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) { return done(1, String(e && e.message || e)) }
    const timer = timeoutMs ? setTimeout(() => { try { child.kill() } catch { } ; done(124, 'timeout') }, timeoutMs) : null
    const onData = (d) => { tail = (tail + String(d)).slice(-3000) }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('error', (e) => { if (timer) clearTimeout(timer); done(1, String(e && e.message || e)) })
    child.on('close', (code) => { if (timer) clearTimeout(timer); done(code) })
  })
}

async function pipInstall(venvPy, reqFile, { env, logFn, withMirror }) {
  const baseArgs = ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--no-cache-dir', '-r', reqFile]
  const args = withMirror ? [...baseArgs, '-i', MIRROR] : baseArgs
  logFn('runtime setup: pip install ' + (withMirror ? '(mirror) ' : '') + '(first run, ~210 MB)…')
  const r = await runLogged(venvPy, args, { env, timeoutMs: 20 * 60 * 1000, logFn, label: 'pip' })
  if (r.code !== 0) logFn('runtime setup: pip failed exit=' + r.code + ' tail=' + r.tail.replace(/\s+/g, ' ').slice(-400))
  return r
}

/** Create (or repair) the private venv and install the requirements. Returns { ok, error?, python? }. */
export async function bootstrapVenv({ cacheRoot, pythonSrcDir, logFn = () => { }, stateFile = '' }) {
  const state = (status, extra = {}) => { if (stateFile) { try { writeFileSync(stateFile, JSON.stringify({ status, ...extra, at: new Date().toISOString() }, null, 2), 'utf8') } catch { } } }
  const venvDir = join(cacheRoot, 'venv')
  const venvPy = join(venvDir, 'Scripts', 'python.exe')
  const reqFile = join(pythonSrcDir, 'requirements.txt')
  if (!existsSync(reqFile)) return { ok: false, error: '找不到 requirements.txt：' + reqFile }

  const env = {
    ...process.env,
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    PIP_NO_INPUT: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  }

  if (!existsSync(venvPy)) {
    const base = findBootstrapPython()
    if (!base) return { ok: false, error: '没有找到可用的 Python 3.9+（优先使用 DSH 自带的 Python）。请安装 DSH 或 Python 3.9+ 后重试。' }
    logFn('runtime setup: creating venv with ' + base.cmd)
    state('installing', { step: 'venv' })
    const r = await runLogged(base.cmd, [...base.args, '-m', 'venv', venvDir], { env, timeoutMs: 180000, logFn, label: 'venv' })
    if (r.code !== 0 || !existsSync(venvPy)) {
      state('error', { step: 'venv', message: r.tail.slice(-500) })
      return { ok: false, error: '创建 Python 虚拟环境失败：' + r.tail.slice(-400) }
    }
  }

  if (!checkVenvReady(venvPy)) {
    state('installing', { step: 'pip' })
    let r = await pipInstall(venvPy, reqFile, { env, logFn, withMirror: false })
    if (r.code !== 0) {
      // regional mirror fallback (default PyPI unreachable / blocked)
      r = await pipInstall(venvPy, reqFile, { env, logFn, withMirror: true })
    }
    if (r.code !== 0 || !checkVenvReady(venvPy)) {
      state('error', { step: 'pip', message: r.tail.slice(-500) })
      return { ok: false, error: '安装 Python 依赖失败：' + r.tail.slice(-400) }
    }
  }

  state('ready')
  logFn('runtime setup: ready (' + venvPy + ')')
  return { ok: true, python: venvPy }
}

export function readSetupState(stateFile) {
  try { return JSON.parse(readFileSync(stateFile, 'utf8')) } catch { return null }
}
