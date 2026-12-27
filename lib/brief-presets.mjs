/**
 * Brief writing presets. Presets are optional: a model may select one that
 * fits the video, or write in its own style by omitting `preset`.
 */
import { graphemeLength, sanitizeWellFormed } from './watch-policy.mjs'

export const BRIEF_PRESET_LIMITS = Object.freeze({ maxPresets: 30, name: 40, when: 160, prompt: 4000, id: 32 })
export const BRIEF_PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/

const DEFAULTS = [
  {
    id: 'review',
    name: '深度观后感',
    when: '剧情片、纪录片、知识或观点类视频，有值得细品的内容，想认真聊聊感受和亮点时。',
    prompt: '像看完后认真写的一段观后感：开头先给一句真实、有温度的观感；用自己的话讲清它讲了什么、核心观点/例子/结论（引用原话带时间戳）；再谈情绪与风格、觉得真正起作用的 2–4 个亮点或手法；最后写“我能学到什么”（如果有）和证据边界。不写流水账，不为凑数硬拆手法。',
  },
  {
    id: 'short',
    name: '轻松短评',
    when: '段子、搞笑短视频、MAD/手书、音乐或娱乐向内容；想轻松分享笑点/氛围而不是写长文时。',
    prompt: '像朋友分享：几句话或一小段即可——最好笑的梗、最打动你的地方、画面/配音的氛围、适合谁看或推荐度。不要硬套分析模板，不要把段子拆成论文；引用一两句原话带时间戳，注明只看了什么（字幕/画面/音频）。',
  },
  {
    id: 'knowledge',
    name: '知识笔记',
    when: '教程、讲座、科普、口播知识类视频；想留下步骤和要点、以后照做时。',
    prompt: '先一句话给结论/价值；再用清晰小点记核心方法、步骤、关键数字、例子和注意事项；可整理成“可照做清单”；引用原话带时间戳。最后写清证据边界：是否有真实演示画面、口播/转写是否可能错字、哪些没验证。',
  },
  {
    id: 'story',
    name: '剧情梳理',
    when: '长剧情、手书、合集或角色关系复杂的视频；想理清人物、事件和伏笔时。',
    prompt: '先一句真实感受；用分段时间线或按人物感情线讲清主要人物、事件因果、关键设定、伏笔与回收、结局与主题；关键原话/场景带时间戳；画面、配音、推测分开写。最后写清观看范围与未验证处（没字幕/只听转写/只抽看画面等）。不机械拆剪辑手法，除非它确实值得讲。',
  },
]

export function defaultBriefPresets() {
  return DEFAULTS.map((p) => ({ ...p }))
}

function cleanText(v, max) {
  const s = sanitizeWellFormed(String(v ?? '')).trim()
  return { text: s, len: graphemeLength(s), max }
}

/** Tolerant load normalization: invalid entries are dropped; absent field falls back to defaults; explicit [] stays empty. */
export function normalizeBriefPresets(input) {
  if (!Array.isArray(input)) return defaultBriefPresets()
  const out = []
  const seen = new Set()
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const id = String(raw.id ?? '').trim()
    const name = cleanText(raw.name, BRIEF_PRESET_LIMITS.name)
    const when = cleanText(raw.when, BRIEF_PRESET_LIMITS.when)
    const prompt = cleanText(raw.prompt, BRIEF_PRESET_LIMITS.prompt)
    if (!BRIEF_PRESET_ID_RE.test(id) || seen.has(id) || !name.text || name.len > name.max || when.len > when.max || !prompt.text || prompt.len > prompt.max) continue
    seen.add(id)
    out.push({ id, name: name.text, when: when.text, prompt: prompt.text })
    if (out.length >= BRIEF_PRESET_LIMITS.maxPresets) break
  }
  return out
}

/** Strict save validation; [] is valid (freeform only), unknown fields are ignored. */
export function validateBriefPresets(input) {
  if (!Array.isArray(input)) return { ok: false, error: '简报预设必须是一个数组' }
  if (input.length > BRIEF_PRESET_LIMITS.maxPresets) return { ok: false, error: '简报预设最多 ' + BRIEF_PRESET_LIMITS.maxPresets + ' 个' }
  const out = []
  const seen = new Set()
  for (let i = 0; i < input.length; i++) {
    const raw = input[i]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '第 ' + (i + 1) + ' 个简报预设格式无效' }
    const id = String(raw.id ?? '').trim()
    if (!BRIEF_PRESET_ID_RE.test(id)) return { ok: false, error: '第 ' + (i + 1) + ' 个预设的 id 只能用 1–32 位字母、数字、_ 或 -' }
    if (seen.has(id)) return { ok: false, error: '简报预设 id 重复：' + id }
    seen.add(id)
    const name = cleanText(raw.name, BRIEF_PRESET_LIMITS.name)
    const when = cleanText(raw.when, BRIEF_PRESET_LIMITS.when)
    const prompt = cleanText(raw.prompt, BRIEF_PRESET_LIMITS.prompt)
    if (!name.text) return { ok: false, error: '第 ' + (i + 1) + ' 个预设的名称不能为空' }
    if (name.len > name.max) return { ok: false, error: '预设名称最多 ' + name.max + ' 个字' }
    if (when.len > when.max) return { ok: false, error: '预设“适用场景”最多 ' + when.max + ' 个字' }
    if (!prompt.text) return { ok: false, error: '第 ' + (i + 1) + ' 个预设的写作提示不能为空' }
    if (prompt.len > prompt.max) return { ok: false, error: '预设写作提示最多 ' + prompt.max + ' 个字' }
    out.push({ id, name: name.text, when: when.text, prompt: prompt.text })
  }
  return { ok: true, value: out }
}
