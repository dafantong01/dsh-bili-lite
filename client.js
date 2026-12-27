/**
 * dsh-bili-lite · 浏览器端 UI（单文件；仅使用宿主注入的 React，无任何第三方库 / 外链资源）
 *
 * 入口：window.__ModuleLoader__.load({ id: 'dsh-bili-lite', factory(require) { ... } })
 *   - 左侧栏图标：sidebar.panellist（id: 'dsh-bili-lite', order: 40）
 *   - 主面板：main（key: 'dsh-bili-lite'）
 * 数据：全部走同源 POST /dsh-bili-lite/ui（凭证由浏览器同源 Cookie 自动携带）。
 *   列表、绑定、登录状态一律以 snapshot 为准；写操作成功后再拉一次 snapshot。
 */
window.__ModuleLoader__.load({
  id: 'dsh-bili-lite',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback, useMemo } = React

    // =====================================================================
    // 常量
    // =====================================================================
    const UI_API_URL = '/dsh-bili-lite/ui'
    const SNAPSHOT_POLL_MS = 5000 // 归档快照：每 5 秒自动同步（页面隐藏时跳过）
    const LOGIN_POLL_MS = 2000 // 扫码登录：每 2 秒查询一次扫码状态
    const AUTO_STATUS_RETRY_MS = [10000, 30000] // accountPending 自动补查失败后的有限重试间隔：第 1 次失败 10s 后、第 2 次失败 30s 后；第 3 次失败停止
    const LOGIN_STATE_TEXT = {
      waiting: '请用 B 站手机客户端扫码',
      scanned: '已扫码，请在手机上确认',
      expired: '二维码已过期，点击刷新',
      ok: '登录成功',
    }
    // 取帧数量：snapshot.framePrefs 暂缺时兜底默认 4 / 8；允许范围与宿主校验保持一致
    const DEFAULT_FRAME_PREFS = { minFrames: 4, maxFrames: 8 }
    const FRAME_LIMITS = { minLow: 1, minHigh: 12, maxLow: 1, maxHigh: 24 }
    // 自适应看片：snapshot.watchPrefs 暂缺或非法时的兜底默认值；字段 / 范围 / 中文名与宿主 lib/watch-policy.mjs 保持一致（6 个字段）
    const DEFAULT_WATCH_PREFS = {
      shortMaxMin: 5,
      mediumMaxMin: 15,
      subtitleCharsPerPage: 8000,
      probeTiles: 24,
      windowTiles: 16,
  detailFramesPerBatch: 12,
    }
    const WATCH_FIELD_ORDER = ['shortMaxMin', 'mediumMaxMin', 'subtitleCharsPerPage', 'probeTiles', 'windowTiles', 'detailFramesPerBatch']
    const WATCH_LIMITS = {
      shortMaxMin: { min: 1, max: 14 },
      mediumMaxMin: { min: 2, max: 60 },
      subtitleCharsPerPage: { min: 2000, max: 16000 },
      probeTiles: { min: 6, max: 36 },
      windowTiles: { min: 4, max: 24 },
      detailFramesPerBatch: { min: 1, max: 12 },
    }
    const WATCH_FIELD_LABELS = {
      shortMaxMin: '短视频上限',
      mediumMaxMin: '中视频上限',
      subtitleCharsPerPage: '单页字幕字数',
      probeTiles: '长片联络表格数',
      windowTiles: '中片联络表格数',
      detailFramesPerBatch: '单次高清关键帧上限',
    }
    // 设置页「自适应看片」卡片的分组（只影响展示顺序、单位与 hint；校验 / 规范化按上面的完整字段表进行）
    const WATCH_GROUPS = [
      { title: '档位', fields: [
        { key: 'shortMaxMin', unit: '分钟', hint: '不超过该时长的视频按短视频直接读字幕。' },
        { key: 'mediumMaxMin', unit: '分钟', hint: '超过该时长算长片；必须大于短视频上限。' },
      ] },
      { title: '分页与画面', fields: [
        { key: 'subtitleCharsPerPage', unit: '字', hint: '单页字幕最多读取这么多字，超出会自动分页。' },
        { key: 'probeTiles', unit: '格', hint: '长片先看一张带时间码的全片联络表，最多抽样这么多格画面。' },
        { key: 'windowTiles', unit: '格', hint: '中片全片联络表与后续分段联络表，最多抽样这么多格画面。' },
  { key: 'detailFramesPerBatch', unit: '张', hint: '单次最多查看多少张高清关键帧（默认 12）。长片可以分多轮取帧。' },
      ] },
    ]
    // 简报格式预设：与宿主 lib/brief-presets.mjs 的默认值 / 限制 / id 规则保持一致；预设可选，空数组合法（只自由写）
    const BRIEF_PRESET_LIMITS = { maxPresets: 30, name: 40, when: 160, prompt: 4000, id: 32 }
    const BRIEF_PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/
    const DEFAULT_BRIEF_PRESETS = [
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

    // =====================================================================
    // 小工具（纯函数，不碰 DOM）
    // =====================================================================
    function pad2(n) { return (n < 10 ? '0' : '') + n }
    function msgOf(e) { return String((e && e.message) || e || '未知错误') }
    function isAbortError(e) { return !!e && (e.name === 'AbortError' || e.code === 20) }

    // 秒 → m:ss（超过 1 小时用 h:mm:ss）
    function fmtDuration(value) {
      const raw = Number(value)
      if (!Number.isFinite(raw) || raw < 0) return '0:00'
      const total = Math.floor(raw)
      const hours = Math.floor(total / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      return hours > 0 ? (hours + ':' + pad2(minutes) + ':' + pad2(seconds)) : (minutes + ':' + pad2(seconds))
    }

    // ISO 时间 → 本地时间「YYYY-MM-DD HH:mm」；解析失败返回空串
    function fmtDateTime(value) {
      if (!value) return ''
      const d = new Date(value)
      if (isNaN(d.getTime())) return ''
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
    }

    function fmtClock(d) { return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) }
    function fmtDateTimeShort(d) { return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + fmtClock(d) }

    // Unix 秒 → 本地可读时间「YYYY-MM-DD HH:mm」；无效或 <= 0 返回空串
    function fmtUnixTime(sec) {
      const n = Number(sec)
      if (!Number.isFinite(n) || n <= 0) return ''
      return fmtDateTime(new Date(n * 1000))
    }

    // 「转发到会话」消息正文：与宿主 index.js 里构造的文本逐字一致（弹窗预览先在本地拼）
    function forwardTextOf(bvid) {
      return '用户转发了一条视频请你查看，链接:https://www.bilibili.com/video/' + String(bvid || '') + '/，请使用dsh-bili-lite插件工具查看'
    }

    function shortSid(value) {
      const t = String(value || '')
      return t.length > 26 ? t.slice(0, 14) + '…' + t.slice(-6) : t
    }

    // 「全部会话」筛选项的哨兵值（真实 sessionId 是 UUID，不会与它冲突）
    const ALL_SESSIONS = '__all__'

    // 把 snapshot.boundSessions 规范化成 [{ sessionId, title, attached }]（旧 bound 字段不再使用）
    function asBoundSessions(snap) {
      const list = snap && Array.isArray(snap.boundSessions) ? snap.boundSessions : []
      const out = []
      const seen = new Set()
      for (let i = 0; i < list.length; i++) {
        const b = list[i]
        if (!b || !b.sessionId) continue
        const sid = String(b.sessionId)
        if (seen.has(sid)) continue
        seen.add(sid)
        out.push({ sessionId: sid, title: b.title ? String(b.title) : '', attached: !!b.attached })
      }
      return out
    }

    // 把 snapshot.sessions（全部可选主会话）规范化成 [{ sessionId, title, lastActive }]
    function asMainSessions(snap) {
      const list = snap && Array.isArray(snap.sessions) ? snap.sessions : []
      const out = []
      const seen = new Set()
      for (let i = 0; i < list.length; i++) {
        const s = list[i]
        if (!s || !s.sessionId) continue
        const sid = String(s.sessionId)
        if (seen.has(sid)) continue
        seen.add(sid)
        out.push({ sessionId: sid, title: s.title ? String(s.title) : '', lastActive: s.lastActive ? String(s.lastActive) : '' })
      }
      return out
    }

    // 会话展示名：有标题用标题，没标题用短 id，没有 sessionId 的旧归档叫「未归属会话」
    function sessionDisplayTitle(sessionId, sessionTitle) {
      if (sessionTitle) return String(sessionTitle)
      if (sessionId) return '会话 ' + shortSid(sessionId)
      return '未归属会话'
    }

    // 顶部那行小字：未向任何会话提供工具 / 3 个会话：标题A、标题B、标题C / 5 个会话：A、B、C 等 5 个
    function mountSummary(boundSessions) {
      const list = Array.isArray(boundSessions) ? boundSessions : []
      if (!list.length) return '未向任何会话提供工具'
      const names = list.map((b) => b.title || shortSid(b.sessionId) || '未命名会话')
      if (names.length <= 3) return names.length + ' 个会话：' + names.join('、')
      return names.length + ' 个会话：' + names.slice(0, 3).join('、') + ' 等 ' + names.length + ' 个'
    }

    // 顶部挂载行的悬停详情：列出全部已选会话，以及各自是否已挂载
    function mountDetail(boundSessions) {
      const list = Array.isArray(boundSessions) ? boundSessions : []
      if (!list.length) return '还没有选择任何主会话'
      return '已选 ' + list.length + ' 个会话：' + list.map((b) => (b.title || shortSid(b.sessionId) || '未命名会话') + (b.attached ? '（已挂载）' : '（待该会话激活）')).join('、')
    }

    // 设置页挂载卡片的汇总行
    function boundSummary(boundSessions) {
      const list = Array.isArray(boundSessions) ? boundSessions : []
      if (!list.length) return '未向任何会话提供工具'
      const attached = list.filter((b) => b.attached).length
      const pending = list.length - attached
      return '已选 ' + list.length + ' 个会话（' + attached + ' 个已挂载' + (pending > 0 ? '，' + pending + ' 个待该会话激活' : '') + '）'
    }

    // 设置页「工具挂载会话」下拉触发器上的摘要：
    //   未选择会话（不向任何会话提供工具） / 已选 1 个会话：X / 已选 N 个会话：A、B 等 N 个（多于 2 个只列前两个）
    function pickerSummary(boundSessions) {
      const list = Array.isArray(boundSessions) ? boundSessions : []
      if (!list.length) return '未选择会话（不向任何会话提供工具）'
      const names = list.map((b) => b.title || shortSid(b.sessionId) || '未命名会话')
      if (names.length <= 2) return '已选 ' + names.length + ' 个会话：' + names.join('、')
      return '已选 ' + names.length + ' 个会话：' + names.slice(0, 2).join('、') + ' 等 ' + names.length + ' 个'
    }

    // 是否有页内弹窗正开着（.bl-backdrop 由 Modal 渲染）；弹窗开着时 Esc 交给弹窗处理
    function hasOpenModal() {
      try {
        return typeof document !== 'undefined' && typeof document.querySelector === 'function' && !!document.querySelector('.bl-backdrop')
      } catch (e) {
        return false
      }
    }

    // 把 snapshot.account / login_status 返回的账号规范化为 { username, uid }；没有昵称视为尚未解析
    function normalizeAccount(value) {
      if (!value || typeof value !== 'object') return null
      const username = typeof value.username === 'string' ? value.username.trim() : ''
      if (!username) return null
      const uid = (typeof value.uid === 'string' || typeof value.uid === 'number') ? String(value.uid).trim() : ''
      return { username: username, uid: uid }
    }

    // 把 snapshot.framePrefs / set_frame_prefs 返回的 framePrefs 规范化为 { minFrames, maxFrames }：
    // 缺失或非法时兜底默认 4 / 8，并按允许范围钳制、保证 min <= max（与宿主 normalizeFramePrefs 一致）
    function normalizeFramePrefs(value) {
      const src = value && typeof value === 'object' ? value : {}
      let min = Math.round(Number(src.minFrames))
      let max = Math.round(Number(src.maxFrames))
      if (!Number.isFinite(min)) min = DEFAULT_FRAME_PREFS.minFrames
      if (!Number.isFinite(max)) max = DEFAULT_FRAME_PREFS.maxFrames
      min = Math.max(FRAME_LIMITS.minLow, Math.min(FRAME_LIMITS.minHigh, min))
      max = Math.max(FRAME_LIMITS.maxLow, Math.min(FRAME_LIMITS.maxHigh, max))
      if (min > max) max = min
      return { minFrames: min, maxFrames: max }
    }

    // 取帧数量输入校验：整数；最少 1–12；最多 1–24；且 min <= max（错误文案与宿主 validateFramePrefs 一致）
    function validateFrameInputs(minRaw, maxRaw) {
      const a = String(minRaw == null ? '' : minRaw).trim()
      const b = String(maxRaw == null ? '' : maxRaw).trim()
      const min = a === '' ? NaN : Number(a)
      const max = b === '' ? NaN : Number(b)
      if (!Number.isInteger(min) || !Number.isInteger(max)) return { ok: false, error: '取帧数量必须是整数' }
      if (min < FRAME_LIMITS.minLow || min > FRAME_LIMITS.minHigh) return { ok: false, error: '最少取帧数需在 1–12 之间' }
      if (max < FRAME_LIMITS.maxLow || max > FRAME_LIMITS.maxHigh) return { ok: false, error: '最多取帧数需在 1–24 之间' }
      if (min > max) return { ok: false, error: '最少取帧数不能大于最多取帧数' }
      return { ok: true, minFrames: min, maxFrames: max }
    }

    // 把 snapshot.watchPrefs / set_watch_prefs 返回的 watchPrefs 规范化为 6 字段对象：
    // 缺失或非法时兜底默认值，四舍五入并钳制到允许范围；mediumMaxMin <= shortMaxMin 时修复为 shortMaxMin + 1（与宿主 normalizeWatchPrefs 一致）
    function normalizeWatchPrefs(value) {
      const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
      const out = {}
      for (let i = 0; i < WATCH_FIELD_ORDER.length; i++) {
        const key = WATCH_FIELD_ORDER[i]
        const lim = WATCH_LIMITS[key]
        let n = Math.round(Number(src[key]))
        if (!Number.isFinite(n)) n = DEFAULT_WATCH_PREFS[key]
        out[key] = Math.max(lim.min, Math.min(lim.max, n))
      }
      if (out.mediumMaxMin <= out.shortMaxMin) {
        out.mediumMaxMin = Math.min(WATCH_LIMITS.mediumMaxMin.max, out.shortMaxMin + 1)
      }
      return out
    }

    // 自适应看片输入校验（严格）：6 个字段都必须能转成整数且在范围内；短视频上限 < 中视频上限。
    // 返回 { ok:true, value }（value 为 6 个数字字段）或 { ok:false, error }；错误文案与宿主 validateWatchPrefs 一致。
    function validateWatchPrefs(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: '看片设置必须是一个对象' }
      const out = {}
      for (let i = 0; i < WATCH_FIELD_ORDER.length; i++) {
        const key = WATCH_FIELD_ORDER[i]
        const lim = WATCH_LIMITS[key]
        const raw = input[key]
        const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN)
        if (!Number.isInteger(n)) return { ok: false, error: WATCH_FIELD_LABELS[key] + '必须是整数' }
        if (n < lim.min || n > lim.max) return { ok: false, error: WATCH_FIELD_LABELS[key] + '需在 ' + lim.min + '–' + lim.max + ' 之间' }
        out[key] = n
      }
      if (out.shortMaxMin >= out.mediumMaxMin) return { ok: false, error: '短视频上限必须小于中视频上限' }
      return { ok: true, value: out }
    }

    // 设置页 6 个输入框的字符串值（从规范化后的 watchPrefs 来）
    function watchInputsOf(prefs) {
      const out = {}
      for (let i = 0; i < WATCH_FIELD_ORDER.length; i++) {
        const key = WATCH_FIELD_ORDER[i]
        out[key] = String(prefs[key])
      }
      return out
    }

    // ---- 简报格式预设（纯函数；规则 / 中文错误与宿主 lib/brief-presets.mjs 一致）----
    // 清理孤立代理项（优先用 String#toWellFormed，老环境退回逐码元扫描），保证 JSON.stringify 不携带未配对转义
    function sanitizeWellFormedText(text) {
      const s = String(text == null ? '' : text)
      if (typeof s.toWellFormed === 'function') return s.toWellFormed()
      let out = ''
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i)
        if (c >= 0xD800 && c <= 0xDBFF) {
          const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
          if (next >= 0xDC00 && next <= 0xDFFF) { out += s.charAt(i) + s.charAt(i + 1); i++ } else out += '\uFFFD'
        } else if (c >= 0xDC00 && c <= 0xDFFF) {
          out += '\uFFFD'
        } else {
          out += s.charAt(i)
        }
      }
      return out
    }
    let briefGraphemeSegmenter
    // 按字素簇拆分（与宿主 splitGraphemes 一致；Intl.Segmenter 不可用时退回码点近似）
    function splitBriefGraphemes(text) {
      const s = String(text == null ? '' : text)
      try {
        if (typeof Intl !== 'undefined' && Intl && typeof Intl.Segmenter === 'function') {
          if (!briefGraphemeSegmenter) briefGraphemeSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' })
          const out = []
          for (const seg of briefGraphemeSegmenter.segment(s)) out.push(seg.segment)
          return out
        }
      } catch (e) { /* fall through to code points */ }
      return Array.from(s)
    }
    function briefGraphemeLength(text) {
      return splitBriefGraphemes(sanitizeWellFormedText(text)).length
    }
    // 清理孤立代理项并 trim；len 按字素簇计（与宿主 cleanText + graphemeLength 一致）
    function cleanBriefText(value) {
      const text = sanitizeWellFormedText(value == null ? '' : value).trim()
      return { text: text, len: briefGraphemeLength(text) }
    }
    function defaultBriefPresets() {
      return DEFAULT_BRIEF_PRESETS.map((p) => ({ id: p.id, name: p.name, when: p.when, prompt: p.prompt }))
    }
    // 读取快照时的宽容规范化（与宿主 normalizeBriefPresets 一致）：
    // 缺省 / 非数组 → 4 个默认预设；显式 [] 保持为空；丢弃不合法或重复 id 的项；最多 30 个
    function normalizeBriefPresets(input) {
      if (!Array.isArray(input)) return defaultBriefPresets()
      const out = []
      const seen = new Set()
      for (let i = 0; i < input.length; i++) {
        const raw = input[i]
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        const id = String(raw.id == null ? '' : raw.id).trim()
        const name = cleanBriefText(raw.name)
        const when = cleanBriefText(raw.when)
        const prompt = cleanBriefText(raw.prompt)
        if (!BRIEF_PRESET_ID_RE.test(id) || seen.has(id) || !name.text || name.len > BRIEF_PRESET_LIMITS.name || when.len > BRIEF_PRESET_LIMITS.when || !prompt.text || prompt.len > BRIEF_PRESET_LIMITS.prompt) continue
        seen.add(id)
        out.push({ id: id, name: name.text, when: when.text, prompt: prompt.text })
        if (out.length >= BRIEF_PRESET_LIMITS.maxPresets) break
      }
      return out
    }
    // 保存前的严格校验（与宿主 validateBriefPresets 一致）：数组 0–30 个，每项 id/name/when/prompt 合法；
    // 返回 { ok:true, value }（value 只含 4 个清理后的字符串字段）或 { ok:false, error }（中文错误文案）
    function validateBriefPresets(input) {
      if (!Array.isArray(input)) return { ok: false, error: '简报预设必须是一个数组' }
      if (input.length > BRIEF_PRESET_LIMITS.maxPresets) return { ok: false, error: '简报预设最多 ' + BRIEF_PRESET_LIMITS.maxPresets + ' 个' }
      const out = []
      const seen = new Set()
      for (let i = 0; i < input.length; i++) {
        const raw = input[i]
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '第 ' + (i + 1) + ' 个简报预设格式无效' }
        const id = String(raw.id == null ? '' : raw.id).trim()
        if (!BRIEF_PRESET_ID_RE.test(id)) return { ok: false, error: '第 ' + (i + 1) + ' 个预设的 id 只能用 1–32 位字母、数字、_ 或 -' }
        if (seen.has(id)) return { ok: false, error: '简报预设 id 重复：' + id }
        seen.add(id)
        const name = cleanBriefText(raw.name)
        const when = cleanBriefText(raw.when)
        const prompt = cleanBriefText(raw.prompt)
        if (!name.text) return { ok: false, error: '第 ' + (i + 1) + ' 个预设的名称不能为空' }
        if (name.len > BRIEF_PRESET_LIMITS.name) return { ok: false, error: '预设名称最多 ' + BRIEF_PRESET_LIMITS.name + ' 个字' }
        if (when.len > BRIEF_PRESET_LIMITS.when) return { ok: false, error: '预设“适用场景”最多 ' + BRIEF_PRESET_LIMITS.when + ' 个字' }
        if (!prompt.text) return { ok: false, error: '第 ' + (i + 1) + ' 个预设的写作提示不能为空' }
        if (prompt.len > BRIEF_PRESET_LIMITS.prompt) return { ok: false, error: '预设写作提示最多 ' + BRIEF_PRESET_LIMITS.prompt + ' 个字' }
        out.push({ id: id, name: name.text, when: when.text, prompt: prompt.text })
      }
      return { ok: true, value: out }
    }
    // 表单状态（每项 4 个字符串字段；id 只读展示）
    function briefRowsOf(list) {
      const arr = Array.isArray(list) ? list : []
      return arr.map((p) => ({
        id: String(p && p.id != null ? p.id : ''),
        name: String(p && p.name != null ? p.name : ''),
        when: String(p && p.when != null ? p.when : ''),
        prompt: String(p && p.prompt != null ? p.prompt : ''),
      }))
    }
    // 新增预设时生成唯一 id：custom-1、custom-2…（跳过已占用的 id，始终符合 BRIEF_PRESET_ID_RE）
    function nextCustomPresetId(rows) {
      const used = new Set((Array.isArray(rows) ? rows : []).map((p) => String(p && p.id != null ? p.id : '')))
      let n = 1
      while (used.has('custom-' + n)) n += 1
      return 'custom-' + n
    }

    // login_status 的 detail 只作辅助小字：不直接展示整段原始 JSON；折叠空白并截断到 140 字
    function loginDetailHint(detail) {
      if (typeof detail !== 'string') return ''
      let text = detail.trim()
      if (!text) return ''
      if (text.charAt(0) === '{' || text.charAt(0) === '[') {
        try {
          const j = JSON.parse(text)
          const msg = (j && typeof j === 'object' && !Array.isArray(j)) ? (j.message || j.msg || j.error || j.detail || '') : ''
          text = typeof msg === 'string' ? msg.trim() : ''
        } catch (e) {
          return ''
        }
      }
      text = text.replace(/\s+/g, ' ').trim()
      if (!text) return ''
      return text.length > 140 ? (text.slice(0, 140) + '…') : text
    }

    // 归档里出现过的会话（按 sessionId 去重，标题取 item.sessionTitle）：[{ sessionId, title, count }]
    function collectArchiveSessions(groups) {
      const map = new Map()
      const list = Array.isArray(groups) ? groups : []
      for (let gi = 0; gi < list.length; gi++) {
        const items = list[gi] && Array.isArray(list[gi].items) ? list[gi].items : []
        for (let ii = 0; ii < items.length; ii++) {
          const it = items[ii]
          if (!it) continue
          const sid = String(it.sessionId || '')
          if (!map.has(sid)) map.set(sid, { sessionId: sid, title: sessionDisplayTitle(sid, it.sessionTitle), count: 0 })
          map.get(sid).count += 1
        }
      }
      return Array.from(map.values())
    }

    // 会话筛选下拉的选项文字：标题（短 id）· N 条
    function filterOptionLabel(s) {
      if (!s) return ''
      if (!s.sessionId) return s.title + ' · ' + s.count + ' 条'
      return s.title + '（' + shortSid(s.sessionId) + '）· ' + s.count + ' 条'
    }

    // 简报读取中的唯一键：同一 BV 可能同时存在于多个会话的归档里，不能只用 bvid 判断
    function briefKeyOf(item) {
      return JSON.stringify([String((item && item.sessionId) || ''), String((item && item.bvid) || '')])
    }

    // =====================================================================
    // 同源 API 客户端：所有网络错误 / {ok:false} 都折叠成可读的中文 error，绝不抛出
    // 返回 { ok:true, data } | { ok:false, error, aborted? }
    // =====================================================================
    async function postUi(action, payload, signal) {
      const body = Object.assign({}, payload || {}, { action: action })
      let res
      try {
        res = await fetch(UI_API_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: signal,
        })
      } catch (e) {
        if (isAbortError(e)) return { ok: false, aborted: true, error: '请求已取消' }
        return { ok: false, error: '网络错误：无法连接 dsh-bili-lite 接口（' + msgOf(e) + '）' }
      }
      let data = null
      try {
        const text = await res.text()
        data = text ? JSON.parse(text) : null
      } catch (e) {
        if (isAbortError(e)) return { ok: false, aborted: true, error: '请求已取消' }
        data = null // 非 JSON 响应（例如反向代理的错误页），交给下面按 HTTP 状态处理
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: '没有权限访问 dsh-bili-lite 接口（HTTP ' + res.status + '）——请确认已登录 DSH，并从本页面（同源）打开。' }
      }
      if (!res.ok) {
        return { ok: false, error: (data && data.error) ? String(data.error) : ('请求失败（HTTP ' + res.status + '）') }
      }
      if (!data || data.ok !== true) {
        return { ok: false, error: (data && data.error) ? String(data.error) : '接口返回异常' }
      }
      return { ok: true, data: data.data }
    }

    // =====================================================================
    // 清理注册表：组件卸载时各自清理；ctx dispose 时调用 disposeAll() 兜底，
    // 保证定时器 / 轮询 / 未完成请求的 AbortController 都会被释放。
    // =====================================================================
    const disposers = new Set()
    function addDisposer(fn) {
      disposers.add(fn)
      return () => { disposers.delete(fn) }
    }
    function disposeAll() {
      const list = Array.from(disposers)
      disposers.clear()
      for (let i = 0; i < list.length; i++) {
        try { list[i]() } catch (e) { /* 清理失败不影响后续清理 */ }
      }
    }
    // 组件挂载时登记一个清理函数：卸载或 ctx dispose 时执行一次。
    function useDisposal(fn) {
      const ref = useRef(fn)
      ref.current = fn
      useEffect(() => {
        let done = false
        const run = () => {
          if (done) return
          done = true
          try { ref.current() } catch (e) { /* ignore */ }
        }
        const unregister = addDisposer(run)
        return () => { unregister(); run() }
      }, [])
    }

    // =====================================================================
    // 图标（内联 SVG，颜色跟随 currentColor，不依赖外部图片 / 字体）
    // =====================================================================
    function IconBili(props) {
      const size = (props && props.size) || 18
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { display: 'block' } },
        h('rect', { x: 3, y: 6.5, width: 18, height: 13.5, rx: 3 }),
        h('path', { d: 'M8 3.2l2.3 3.1M16 3.2l-2.3 3.1' }),
        h('path', { d: 'M10.3 10.6l4.3 2.7-4.3 2.7z', fill: 'currentColor', stroke: 'none' }))
    }

    function IconTrash(props) {
      const size = (props && props.size) || 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', { d: 'M4 7h16' }),
        h('path', { d: 'M9.2 7V4.9c0-.5.4-.9.9-.9h3.8c.5 0 .9.4.9.9V7' }),
        h('path', { d: 'M6.4 7l.9 12.2c.1.8.8 1.4 1.6 1.4h6.2c.8 0 1.5-.6 1.6-1.4L17.6 7' }),
        h('path', { d: 'M10 11v5.4M14 11v5.4' }))
    }

    function IconChevron(props) {
      const size = (props && props.size) || 14
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', { d: 'M6 9l6 6 6-6' }))
    }

    // =====================================================================
    // 页内 fixed 弹窗：点遮罩 / 按 Esc / 点右上角 ✕ 都会关闭（onClose 为空时不响应）
    // =====================================================================
    function Modal(props) {
      const onClose = props.onClose
      const closeRef = useRef(onClose)
      closeRef.current = onClose
      const boxRef = useRef(null)

      useEffect(() => {
        const onKey = (e) => {
          if ((e.key === 'Escape' || e.key === 'Esc') && closeRef.current) {
            try { e.stopPropagation() } catch (err) { /* ignore */ }
            closeRef.current()
          }
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [])

      // 打开时把焦点移进弹窗，键盘用户也能直接按 Esc 关闭
      useEffect(() => {
        const el = boxRef.current
        if (el && typeof el.focus === 'function') {
          try { el.focus() } catch (e) { /* ignore */ }
        }
      }, [])

      const onBackdrop = (e) => { if (e.target === e.currentTarget && closeRef.current) closeRef.current() }
      return h('div', { className: 'bl-backdrop', role: 'presentation', onMouseDown: onBackdrop },
        h('div', { className: 'bl-modal', ref: boxRef, role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title, tabIndex: -1, style: props.width ? { width: 'min(' + props.width + 'px, 100%)' } : undefined },
          h('div', { className: 'bl-modal-head' },
            h('span', { className: 'bl-modal-title', title: props.title }, props.title),
            onClose ? h('button', { type: 'button', className: 'bl-close-btn', 'aria-label': '关闭弹窗', title: '关闭（Esc）', onClick: () => { if (closeRef.current) closeRef.current() } }, '✕') : null),
          h('div', { className: 'bl-modal-body' }, props.children),
          props.footer ? h('div', { className: 'bl-modal-foot' }, props.footer) : null))
    }

    // =====================================================================
    // 极简 Markdown 渲染（只用 React 元素拼装，不走 innerHTML，天然防注入）
    // 支持：标题 / 段落（保留换行）/ 无序与有序列表 / 引用 / 分隔线 / 围栏代码块
    //       行内：`代码`、**粗体**、__粗体__、*斜体*、~~删除线~~、[文字](http/https 链接)
    // 不支持：表格、嵌套列表、HTML 片段（按普通文字显示）
    // =====================================================================
    function pushPlainInline(out, text, keyBase) {
      if (!text) return
      const parts = text.split('\n')
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) out.push(h('br', { key: keyBase + '-br' + i }))
        if (parts[i]) out.push(parts[i])
      }
    }

    function renderInline(text, keyPrefix) {
      const s = text == null ? '' : String(text)
      const out = []
      const prefix = keyPrefix || 'i'
      // 每次调用都新建正则，避免递归渲染粗体/斜体时共享 lastIndex 互相干扰
      const re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|~~([^~\n]+)~~|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g
      let last = 0
      let n = 0
      let m
      while ((m = re.exec(s))) {
        if (m.index > last) pushPlainInline(out, s.slice(last, m.index), prefix + '-t' + (n++))
        const key = prefix + '-n' + (n++)
        if (m[1] != null) out.push(h('code', { key: key, className: 'bl-md-code' }, m[1]))
        else if (m[2] != null) out.push(h('strong', { key: key }, renderInline(m[2], key)))
        else if (m[3] != null) out.push(h('strong', { key: key }, renderInline(m[3], key)))
        else if (m[4] != null) out.push(h('em', { key: key }, renderInline(m[4], key)))
        else if (m[5] != null) out.push(h('del', { key: key }, m[5]))
        else if (m[6] != null) out.push(h('a', { key: key, className: 'bl-link', href: m[7], target: '_blank', rel: 'noopener noreferrer', title: '在新窗口打开链接' }, m[6]))
        last = m.index + m[0].length
      }
      if (last < s.length) pushPlainInline(out, s.slice(last), prefix + '-t' + (n++))
      return out
    }

    function parseMarkdown(markdown) {
      const lines = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n').split('\n')
      const blocks = []
      let para = []
      let list = null

      const flushPara = () => {
        if (para.length) { blocks.push({ type: 'p', text: para.join('\n') }); para = [] }
      }
      const flushList = () => {
        if (list && list.items.length) blocks.push(list)
        list = null
      }

      let i = 0
      while (i < lines.length) {
        const line = lines[i]

        // 围栏代码块
        const fence = line.match(/^\s*```(.*)$/)
        if (fence) {
          flushPara(); flushList()
          const code = []
          i++
          while (i < lines.length && !/^\s*```/.test(lines[i])) { code.push(lines[i]); i++ }
          i++ // 跳过结束围栏（没有结束围栏时也安全）
          blocks.push({ type: 'code', text: code.join('\n') })
          continue
        }

        // 标题 # ~ ######
        const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/)
        if (heading) {
          flushPara(); flushList()
          blocks.push({ type: 'h', level: heading[1].length, text: heading[2].replace(/\s+#+\s*$/, '') })
          i++
          continue
        }

        // 分隔线 --- / *** / ___
        if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
          flushPara(); flushList()
          blocks.push({ type: 'hr' })
          i++
          continue
        }

        // 引用块（连续的多行 > 合并为一个）
        if (/^\s{0,3}>/.test(line)) {
          flushPara(); flushList()
          const quoteLines = []
          while (i < lines.length) {
            const q = lines[i].match(/^\s{0,3}>\s?(.*)$/)
            if (!q) break
            quoteLines.push(q[1])
            i++
          }
          blocks.push({ type: 'quote', lines: quoteLines })
          continue
        }

        // 无序 / 有序列表
        const ul = line.match(/^\s*[-*+]\s+(.*)$/)
        const ol = ul ? null : line.match(/^\s*\d+[.)]\s+(.*)$/)
        if (ul || ol) {
          flushPara()
          const ordered = !!ol
          if (!list || list.ordered !== ordered) { flushList(); list = { type: 'list', ordered: ordered, items: [] } }
          list.items.push((ul || ol)[1])
          i++
          continue
        }

        // 空行：段落 / 列表结束
        if (!line.trim()) { flushPara(); flushList(); i++; continue }

        // 普通段落行
        flushList()
        para.push(line)
        i++
      }
      flushPara(); flushList()
      return blocks
    }

    function renderMarkdownBlocks(blocks) {
      return blocks.map((b, i) => {
        const key = 'b' + i
        if (b.type === 'h') {
          const tag = 'h' + Math.min(Math.max(b.level, 1), 4)
          return h(tag, { key: key, className: 'bl-md-h bl-md-h' + b.level }, renderInline(b.text, key))
        }
        if (b.type === 'code') return h('pre', { key: key, className: 'bl-md-pre' }, h('code', null, b.text))
        if (b.type === 'list') {
          return h(b.ordered ? 'ol' : 'ul', { key: key, className: 'bl-md-list' },
            b.items.map((t, j) => h('li', { key: key + '-' + j }, renderInline(t, key + '-' + j))))
        }
        if (b.type === 'quote') {
          return h('blockquote', { key: key, className: 'bl-md-quote' },
            b.lines.map((t, j) => h('div', { key: key + '-' + j }, renderInline(t, key + '-' + j))))
        }
        if (b.type === 'hr') return h('hr', { key: key, className: 'bl-md-hr' })
        return h('p', { key: key, className: 'bl-md-p' }, renderInline(b.text, key))
      })
    }

    // 简报弹窗
    function BriefModal(props) {
      const data = props.data || {}
      const markdown = typeof data.markdown === 'string' ? data.markdown : ''
      const blocks = useMemo(() => parseMarkdown(markdown), [markdown])
      const title = '简报 · ' + (data.title || data.bvid || '')
      return h(Modal, {
        title: title,
        onClose: props.onClose,
        width: 840,
        footer: h('button', { type: 'button', className: 'bl-btn', onClick: props.onClose }, '关闭'),
      },
        h('div', { className: 'bl-brief-meta' },
          h('span', { className: 'bl-brief-session', title: data.sessionId ? ('会话 ID：' + data.sessionId) : undefined }, '所属会话：' + sessionDisplayTitle(data.sessionId || '', data.sessionTitle || '')),
          h('span', { className: 'bl-dot', 'aria-hidden': 'true' }, '·'),
          h('span', { className: 'bl-mono' }, data.bvid || ''),
          h('span', { className: 'bl-dot', 'aria-hidden': 'true' }, '·'),
          h('span', null, markdown.length + ' 字'),
          h('span', { className: 'bl-dot', 'aria-hidden': 'true' }, '·'),
          h('span', null, '纯文本渲染，不执行简报中的 HTML')),
        blocks.length
          ? h('div', { className: 'bl-md' }, renderMarkdownBlocks(blocks))
          : h('div', { className: 'bl-empty-sub' }, '简报内容为空。'))
    }

    // 删除归档确认弹窗（删除中禁止关闭；失败时错误显示在弹窗内）
    function ConfirmDeleteModal(props) {
      const item = props.item || {}
      const title = item.title || item.bvid || '（无标题）'
      const sid = String(item.sessionId || '')
      const sessionName = sessionDisplayTitle(sid, item.sessionTitle)
      return h(Modal, {
        title: '删除归档',
        onClose: props.busy ? null : props.onCancel,
        width: 470,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'bl-btn', disabled: props.busy, onClick: props.onCancel }, '取消'),
          h('button', { key: 'ok', type: 'button', className: 'bl-btn danger', disabled: props.busy, onClick: props.onConfirm }, props.busy ? '删除中…' : '确认删除'),
        ],
      },
        h('p', { className: 'bl-modal-p' }, '删除会话《' + sessionName + '》里《' + title + '》的归档与本地缓存？简报和 meta 也会删掉；只影响这一条，其他会话的同一视频不受影响。'),
        h('div', { className: 'bl-hint' }, '所属会话：' + sessionName + (sid ? '（' + sid + '）' : '') + ' · BV 号：' + (item.bvid || '—')),
        props.error ? h('div', { className: 'bl-err-text', role: 'alert' }, '删除失败：' + props.error) : null)
    }

    // =====================================================================
    // 视频列表
    // =====================================================================
    // 封面：加载失败（例如 404）或没有封面时显示「无封面」占位块
    function Thumb(props) {
      const item = props.item || {}
      const [failed, setFailed] = useState(false)
      // 快照刷新后如果封面地址变了（或重新有了封面），允许重新尝试加载
      useEffect(() => { setFailed(false) }, [item.thumbUrl, item.hasThumb])
      const showImg = !!item.hasThumb && !!item.thumbUrl && !failed
      if (showImg) {
        return h('div', { className: 'bl-thumb' },
          h('img', {
            src: item.thumbUrl,
            alt: (item.title || item.bvid || '视频') + ' 的封面',
            loading: 'lazy',
            draggable: false,
            onError: () => setFailed(true),
          }))
      }
      return h('div', { className: 'bl-thumb' },
        h('div', { className: 'bl-thumb-ph', role: 'img', 'aria-label': '无封面' }, '无封面'))
    }

    function VideoRow(props) {
      const item = props.item || {}
      const title = item.title || item.bvid || '（无标题）'
      const hasBrief = !!item.hasBrief
      const url = typeof item.url === 'string' ? item.url : ''
      const canOpen = /^https?:\/\//i.test(url)
      const sessionId = String(item.sessionId || '')
      const sessionTitle = sessionDisplayTitle(sessionId, item.sessionTitle)

      // 标题点击：在新窗口打开原视频（window.open + _blank + noopener）
      const openInNewWindow = (e) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault()
        try { window.open(url, '_blank', 'noopener') } catch (err) { /* 弹窗被浏览器拦截时忽略 */ }
      }

      const lastSeen = fmtDateTime(item.lastSeen)
      const briefText = hasBrief
        ? ('简报 ' + (Number(item.briefChars) > 0 ? Number(item.briefChars) + ' 字' : '已生成'))
        : '暂无简报'
      const briefDisabled = !hasBrief || !!props.briefLocked
      const briefTitle = !hasBrief ? '暂无简报' : (props.briefBusy ? '正在读取简报…' : (props.briefLocked ? '正在读取另一份简报…' : '查看简报'))

      const titleNode = canOpen
        ? h('a', { className: 'bl-link', href: url, target: '_blank', rel: 'noopener noreferrer', title: '在新窗口打开原视频', onClick: openInNewWindow }, title)
        : h('span', null, title)

      return h('article', { className: 'bl-row' },
        h(Thumb, { item: item }),
        h('div', { className: 'bl-row-main' },
          h('h3', { className: 'bl-row-title' }, titleNode),
          h('div', { className: 'bl-meta' },
            h('span', { className: 'bl-mono', title: 'BV 号' }, item.bvid || '—'),
            h('span', { className: 'bl-dot', 'aria-hidden': 'true' }, '·'),
            h('span', { title: 'UP 主' }, 'UP：' + (item.up || '未知')),
            h('span', { className: 'bl-dot', 'aria-hidden': 'true' }, '·'),
            h('span', null, '时长 ' + fmtDuration(item.duration)),
            h('span', { className: 'bl-chip session', title: '所属会话：' + sessionTitle + (sessionId ? '（' + sessionId + '）' : '') }, '会话：' + sessionTitle),
            item.audioFirst
              ? h('span', { className: 'bl-chip audio', title: 'audio-first' + (Array.isArray(item.audioFirstReasons) && item.audioFirstReasons.length ? '：' + item.audioFirstReasons.join('；') : '：默认先听音频') }, '只听')
              : null),
          h('div', { className: 'bl-meta' },
            lastSeen ? h('span', { title: '最近一次查看 / 归档的时间' }, '最近查看：' + lastSeen) : null,
            h('span', { className: 'bl-chip brief', title: hasBrief ? '已有简报，点右侧「简报」查看' : '这个视频还没有简报' }, briefText))),
        h('div', { className: 'bl-row-actions' },
          h('span', { style: { display: 'inline-flex' }, title: briefTitle },
            h('button', { type: 'button', className: 'bl-btn', disabled: briefDisabled, title: briefTitle, onClick: () => props.onBrief(item) }, props.briefBusy ? '读取中…' : '简报')),
          h('button', {
            type: 'button',
            className: 'bl-icon-btn danger',
            'aria-label': '删除会话《' + sessionTitle + '》里《' + title + '》的归档',
            title: '删除这条归档与本地缓存',
            onClick: () => props.onDelete(item),
          }, h(IconTrash, { size: 16 }))))
    }

    function VideosTab(props) {
      const snap = props.snap
      const groups = snap && Array.isArray(snap.groups) ? snap.groups : []
      const total = groups.reduce((n, g) => n + (g && Array.isArray(g.items) ? g.items.length : 0), 0)
      const boundSessions = asBoundSessions(snap)
      const archiveSessions = collectArchiveSessions(groups)
      // 会话筛选：只有选中值仍存在于归档会话里才生效，否则退回「全部会话」
      const rawFilter = typeof props.sessionFilter === 'string' ? props.sessionFilter : ALL_SESSIONS
      const filter = rawFilter === ALL_SESSIONS || archiveSessions.some((s) => s.sessionId === rawFilter) ? rawFilter : ALL_SESSIONS
      // 选中某个会话时：只保留该会话的归档；月份顺序沿用 snapshot，空月份丢掉
      const visibleGroups = filter === ALL_SESSIONS
        ? groups
        : groups.map((g) => ({
          month: g && g.month,
          items: (g && Array.isArray(g.items) ? g.items : []).filter((it) => String((it && it.sessionId) || '') === filter),
        })).filter((g) => g.items.length > 0)

      const [pendingDelete, setPendingDelete] = useState(null) // 等待确认删除的归档条目（含 sessionId）
      const [deleting, setDeleting] = useState(false)
      const [deleteError, setDeleteError] = useState(null)

      const askDelete = (item) => {
        if (deleting) return
        setDeleteError(null)
        setPendingDelete(item)
      }
      const cancelDelete = () => {
        if (deleting) return
        setPendingDelete(null)
        setDeleteError(null)
      }
      // 确认删除：带上 sessionId 只删这一条；宿主删完后重新拉 snapshot，不本地改列表
      const confirmDelete = async () => {
        if (!pendingDelete || deleting) return
        const target = pendingDelete
        const targetSid = String(target.sessionId || '')
        const targetSession = sessionDisplayTitle(targetSid, target.sessionTitle)
        setDeleting(true)
        setDeleteError(null)
        const r = await postUi('delete_entry', { bvid: target.bvid, sessionId: targetSid })
        if (!r.ok) {
          setDeleting(false)
          setDeleteError(r.error || '删除失败')
          return
        }
        setDeleting(false)
        setPendingDelete(null)
        setDeleteError(null)
        props.onNotice('success', '已删除会话《' + targetSession + '》里《' + (target.title || target.bvid) + '》的归档与本地缓存')
        await props.onRefresh()
      }

      const emptyBlock = h('div', { className: 'bl-empty' },
        h('div', { className: 'bl-empty-title' }, '还没有看过的视频'),
        h('div', { className: 'bl-empty-sub' }, '在已选中的主会话里用 bili_video 看过视频后，归档会自动出现在这里。'),
        boundSessions.length === 0 ? h('div', { className: 'bl-empty-actions' },
          h('button', { type: 'button', className: 'bl-btn', onClick: props.onGoSettings }, '去设置里选择会话')) : null)

      // 会话筛选条：全部会话 + 每个在归档里出现过的会话（按 sessionId 去重）
      const filterBar = h('div', { className: 'bl-filter' },
        h('label', { className: 'bl-filter-label', htmlFor: 'bl-filter-select' }, '会话筛选'),
        h('select', {
          id: 'bl-filter-select',
          className: 'bl-select bl-filter-select',
          value: filter,
          onChange: (e) => props.onSessionFilter(e && e.target ? String(e.target.value || ALL_SESSIONS) : ALL_SESSIONS),
        },
          h('option', { value: ALL_SESSIONS }, '全部会话（' + total + ' 条）'),
          archiveSessions.map((s, i) => h('option', { key: s.sessionId || ('unknown-' + i), value: s.sessionId, title: s.sessionId || '没有 sessionId 的旧归档' }, filterOptionLabel(s)))),
        filter !== ALL_SESSIONS
          ? h('span', { className: 'bl-filter-count' }, visibleGroups.reduce((n, g) => n + g.items.length, 0) + ' / ' + total + ' 条')
          : null)

      const monthBlocks = visibleGroups.map((g, gi) => {
        const items = g && Array.isArray(g.items) ? g.items : []
        if (!items.length) return null
        const monthKey = (g && g.month) || ('month-' + gi)
        return h('section', { className: 'bl-month', key: monthKey },
          h('div', { className: 'bl-month-head' },
            h('h2', { className: 'bl-month-title' }, (g && g.month) || '未知月份'),
            h('span', { className: 'bl-month-count' }, items.length + ' 条')),
          h('div', { className: 'bl-list' }, items.map((it, ii) => h(VideoRow, {
            key: briefKeyOf(it || {}) + '|' + gi + '-' + ii,
            item: it || {},
            briefBusy: props.briefKey === briefKeyOf(it || {}),
            briefLocked: !!props.briefKey,
            onBrief: props.onOpenBrief,
            onDelete: askDelete,
          }))))
      })

      return h(React.Fragment, null,
        total === 0 ? emptyBlock : h(React.Fragment, null, filterBar, monthBlocks),
        snap && snap.archiveRoot
          ? h('div', { className: 'bl-footnote' }, '归档目录：', h('span', { className: 'bl-mono' }, snap.archiveRoot))
          : null,
        pendingDelete ? h(ConfirmDeleteModal, {
          item: pendingDelete,
          busy: deleting,
          error: deleteError,
          onCancel: cancelDelete,
          onConfirm: confirmDelete,
        }) : null)
    }

    // 首次加载 / 首次加载失败时的占位块
    function SnapshotState(props) {
      if (props.error) {
        return h('div', { className: 'bl-errbox', role: 'alert' },
          h('div', { className: 'bl-errbox-title' }, '加载归档失败'),
          h('div', { className: 'bl-errbox-text' }, props.error),
          h('button', { type: 'button', className: 'bl-btn primary', disabled: props.refreshing, onClick: props.onRetry }, props.refreshing ? '重试中…' : '重试'))
      }
      return h('div', { className: 'bl-loading' },
        h('span', { className: 'bl-spinner', 'aria-hidden': 'true' }),
        h('span', null, '正在加载归档…'))
    }

    // =====================================================================
    // 设置
    // =====================================================================
    // 单行会话复选框：勾选状态完全由 snapshot.boundSessions 派生；请求期间整行禁用
    function SessionCheckRow(props) {
      const row = props.row || {}
      const name = row.title || shortSid(row.sessionId) || '未命名会话'
      const status = row.selected
        ? (row.attached ? { tone: 'ok', text: '已挂载' } : { tone: 'warn', text: '已绑定，待该会话激活' })
        : { tone: 'idle', text: '未挂载' }
      const lastActive = fmtDateTime(row.lastActive)

      return h('label', {
        className: 'bl-check-row' + (row.selected ? ' on' : '') + (props.busy ? ' busy' : ''),
        title: row.sessionId,
      },
        h('input', {
          type: 'checkbox',
          className: 'bl-checkbox',
          checked: !!row.selected,
          disabled: !!props.busy,
          'aria-label': (row.selected ? '取消选中会话：' : '选中会话：') + name,
          onChange: () => { if (!props.busy) props.onToggle(row) },
        }),
        h('span', { className: 'bl-check-main' },
          h('span', { className: 'bl-check-title' },
            h('span', { className: 'bl-check-name' }, name),
            row.stale
              ? h('span', { className: 'bl-check-tag', title: '该会话已不在主会话列表里，但仍保持绑定；取消勾选即可移除' }, '已不在会话列表')
              : null),
          h('span', { className: 'bl-check-sub' },
            h('span', { className: 'bl-mono' }, shortSid(row.sessionId)),
            lastActive ? h('span', null, '· 最近活跃 ' + lastActive) : null)),
        h('span', { className: 'bl-pill bl-check-status ' + status.tone + (row.selected ? '' : ' is-off') }, status.text))
    }

    function SettingsTab(props) {
      const snap = props.snap || {}
      const sessions = asMainSessions(snap) // 全部可选主会话（宿主已过滤子代理）
      const boundSessions = asBoundSessions(snap) // 当前已选会话（含 attached 状态）
      const sessionsError = typeof snap.sessionsError === 'string' ? snap.sessionsError : ''
      const hiddenSubagents = Number(snap.hiddenSubagents) > 0 ? Number(snap.hiddenSubagents) : 0
      const loggedIn = !!snap.loggedIn
      const account = normalizeAccount(snap.account) // { username, uid } | null（已登录且宿主解析到昵称）
      const accountPendingNow = !!(loggedIn && !account && snap.accountPending) // 已登录但昵称未解析出来

      // 列表行 = sessions 里的全部主会话 + 已绑定但不在 sessions 里的旧会话（放在最后，标注后再允许取消）
      const boundById = new Map(boundSessions.map((b) => [b.sessionId, b]))
      const listedIds = new Set(sessions.map((s) => s.sessionId))
      const rows = sessions.map((s) => {
        const b = boundById.get(s.sessionId)
        return {
          sessionId: s.sessionId,
          title: s.title || (b ? b.title : ''),
          lastActive: s.lastActive || '',
          selected: !!b,
          attached: !!(b && b.attached),
          stale: false,
        }
      })
      for (let i = 0; i < boundSessions.length; i++) {
        const b = boundSessions[i]
        if (listedIds.has(b.sessionId)) continue
        rows.push({
          sessionId: b.sessionId,
          title: b.title || '',
          lastActive: '',
          selected: true,
          attached: !!b.attached,
          // 会话列表获取失败时无法判断它是否真的失效，此时不标「已不在会话列表」
          stale: !sessionsError,
        })
      }
      const attachedCount = boundSessions.filter((b) => b.attached).length

      const [bindBusy, setBindBusy] = useState(false)
      const [bindError, setBindError] = useState(null)
      const [sessionsRetrying, setSessionsRetrying] = useState(false)
      const [checking, setChecking] = useState(false) // login_status 请求在途（自动补查或手动检查）
      const [statusError, setStatusError] = useState(null) // login_status 请求失败的原因（页面小字提示）
      const [statusHint, setStatusHint] = useState(null) // login_status 的辅助说明（小字；未登录说明 / 待重试提示）
      const [autoRetryNote, setAutoRetryNote] = useState(null) // 自动补查失败、等待下一次自动重试期间的小字提示
      const [confirm, setConfirm] = useState(null) // null | 'switch' | 'logout'
      const [confirmBusy, setConfirmBusy] = useState(false)
      const [confirmError, setConfirmError] = useState(null)
      const [pickerOpen, setPickerOpen] = useState(false) // 「工具挂载会话」下拉勾选面板是否展开
      // 取帧数量：初始值来自 snapshot.framePrefs（缺失时兜底 4 / 8）；输入框保存为字符串，提交前再本地校验
      const snapFramePrefs = normalizeFramePrefs(snap.framePrefs)
      const snapFrameMin = snapFramePrefs.minFrames
      const snapFrameMax = snapFramePrefs.maxFrames
      const [frameMin, setFrameMin] = useState(String(snapFrameMin))
      const [frameMax, setFrameMax] = useState(String(snapFrameMax))
      const [frameDirty, setFrameDirty] = useState(false) // 用户正在编辑（有未保存修改）：5 秒快照轮询不回写输入框，避免覆盖输入
      const [frameSaving, setFrameSaving] = useState(false) // set_frame_prefs 请求在途：保存按钮禁用
      const [frameError, setFrameError] = useState(null) // 本地校验或保存失败的中文提示
      // 自适应看片：初始值来自 normalizeWatchPrefs(snap.watchPrefs)；6 个输入框保存为字符串，提交前再本地严格校验
      const snapWatchPrefs = normalizeWatchPrefs(snap.watchPrefs)
      const snapWatchKey = WATCH_FIELD_ORDER.map((key) => snapWatchPrefs[key]).join('|')
      const [watchInputs, setWatchInputs] = useState(() => watchInputsOf(snapWatchPrefs))
      const [watchDirty, setWatchDirty] = useState(false) // 用户正在编辑（有未保存修改）：5 秒快照轮询不回写输入框，避免覆盖输入
      const [watchSaving, setWatchSaving] = useState(false) // set_watch_prefs 请求在途：保存按钮与输入框禁用
      const [watchError, setWatchError] = useState(null) // 本地校验或保存失败的中文提示
      // 简报格式预设：初始值来自 normalizeBriefPresets(snap.briefPresets)；表单每项 4 个字符串字段，提交前再本地严格校验
      const snapBriefPresets = normalizeBriefPresets(snap.briefPresets)
      const snapBriefKey = JSON.stringify(snapBriefPresets)
      const [briefRows, setBriefRows] = useState(() => briefRowsOf(snapBriefPresets))
      const [briefSaving, setBriefSaving] = useState(false) // set_brief_presets 请求在途：弹窗保存 / 删除 / 恢复默认
      const [briefError, setBriefError] = useState(null) // 本地校验或保存失败的中文提示
      const [briefOpenId, setBriefOpenId] = useState(null) // 下拉框当前选中的预设 id；null 时显示第一项
      const [briefModal, setBriefModal] = useState(null) // { mode: 'edit' | 'add', draft: { id, name, when, prompt } }：编辑/新增弹窗草稿
      const [briefModalError, setBriefModalError] = useState(null) // 弹窗内本地校验错误
      const mountedRef = useRef(true)
      const pickerRef = useRef(null) // 下拉整体（触发器 + 面板 + 错误块），用于判断点击是否在外部
      const triggerRef = useRef(null) // 触发按钮；Esc 关闭后把焦点还给它
      const statusAcRef = useRef(null) // 在途 login_status 的 AbortController（同一时刻只允许一个）
      const statusSeqRef = useRef(0) // login_status 请求序号：只接受最新一次结果，旧响应丢弃
      const autoTryRef = useRef(false) // 本轮 accountPending 是否已自动开始过（避免每个快照周期重复触发）
      const lastAutoNonceRef = useRef(null) // 本轮自动补查对应的 loginNonce（扫码重新登录后 pending 仍为 true 时开启新一轮）
      const retryTimerRef = useRef(null) // 已排定的自动重试 setTimeout id（退出 / 卸载 / 解析成功后必须清除）
      const retryUsedRef = useRef(0) // 本轮 pending 已排定的自动重试次数（最多 AUTO_STATUS_RETRY_MS.length 次）
      const autoFailCountRef = useRef(0) // 本轮 pending 连续失败次数（用于等待重试时的小字文案）
      const pendingRef = useRef(accountPendingNow) // 供定时器回调判断是否仍处于 pending 轮次
      pendingRef.current = accountPendingNow
      const runStatusRef = useRef(null) // 始终指向最新的 runLoginStatus（定时器回调里避免使用过期闭包）
      const loginNonce = Number(props.loginNonce) || 0 // 上层每次扫码登录成功递增一次
      useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])

      // 快照刷新（每 5 秒 / 手动刷新）时同步取帧数量：仅在用户没有未保存修改、也没有保存在途时回写
      useEffect(() => {
        if (frameDirty || frameSaving) return
        setFrameMin(String(snapFrameMin))
        setFrameMax(String(snapFrameMax))
      }, [snapFrameMin, snapFrameMax, frameDirty, frameSaving])

      // 快照刷新（每 5 秒 / 手动刷新）时同步自适应看片设置：仅在用户没有未保存修改、也没有保存在途时回写
      useEffect(() => {
        if (watchDirty || watchSaving) return
        setWatchInputs(watchInputsOf(snapWatchPrefs))
      }, [snapWatchKey, watchDirty, watchSaving])

      // 快照刷新（每 5 秒 / 手动刷新）时同步简报格式预设：保存在途时不回写；弹窗草稿独立，不会被快照覆盖
      useEffect(() => {
        if (briefSaving) return
        const nextRows = briefRowsOf(snapBriefPresets)
        setBriefRows(nextRows)
        setBriefOpenId((cur) => (cur && nextRows.some((p) => p.id === cur) ? cur : null))
      }, [snapBriefKey, briefSaving])

      // 清掉已排定的自动重试定时器（不改变重试预算）
      const clearRetryTimer = () => {
        if (retryTimerRef.current !== null) {
          try { clearTimeout(retryTimerRef.current) } catch (e) { /* ignore */ }
          retryTimerRef.current = null
        }
      }

      // 重置本轮 pending 的重试预算与等待提示（成功解析 / 退出 / 转入非 pending / 新一轮 pending 时调用）
      const resetRetryRound = () => {
        clearRetryTimer()
        retryUsedRef.current = 0
        autoFailCountRef.current = 0
        setAutoRetryNote(null)
      }

      // ---- 调用 login_status：手动点「检查状态」或 accountPending 时自动补查，共用同一套逻辑 ----
      // 结果立即写回 snapshot 的 loggedIn / account / accountPending（上层 applyAuthPatch），
      // 所以显示会同步更新；detail 只整理成小字提示，不展示原始 JSON。
      // 处于 accountPending 轮次但本次没拿到昵称时：按 AUTO_STATUS_RETRY_MS 安排有限次自动重试（最多 2 次）。
      const runLoginStatus = async (auto) => {
        if (statusAcRef.current) return
        // 开始一次新尝试前先取消已排定的自动重试；若本次失败，再按剩余重试预算重新排定（不会叠加两个定时器）
        clearRetryTimer()
        const seq = statusSeqRef.current + 1
        statusSeqRef.current = seq
        const ac = new AbortController()
        statusAcRef.current = ac
        setChecking(true)
        setStatusError(null)
        if (!auto) setStatusHint(null) // 手动检查先清掉旧的辅助提示；自动补查保留旧提示直到有结果
        let r
        try { r = await postUi('login_status', {}, ac.signal) }
        catch (e) { r = { ok: false, error: msgOf(e) } }
        if (statusAcRef.current === ac) statusAcRef.current = null
        if (ac.signal.aborted || seq !== statusSeqRef.current || !mountedRef.current) return
        setChecking(false)

        // pending 轮次的失败处理：累计失败次数，按预算排下次自动重试；预算用尽则停止，只留可读小字
        const failPendingRound = (message) => {
          autoFailCountRef.current += 1
          const failures = autoFailCountRef.current
          if (retryUsedRef.current < AUTO_STATUS_RETRY_MS.length) {
            const delay = AUTO_STATUS_RETRY_MS[retryUsedRef.current] // 第 1 次失败后 10s；第 2 次失败后 30s
            retryUsedRef.current += 1
            clearRetryTimer()
            retryTimerRef.current = setTimeout(() => {
              retryTimerRef.current = null
              // 回调里只认当前状态：已卸载 / 已不在 pending 轮次（退出、解析成功、新一轮已开始）就不再请求
              if (!mountedRef.current || !pendingRef.current) return
              const fn = runStatusRef.current
              if (fn) fn(true)
            }, delay)
            setStatusError(null)
            setAutoRetryNote('获取账号信息失败，正在重试…（第 ' + failures + ' 次失败，可点击「检查状态」重试）')
          } else {
            // 首次自动 + 至多两次重试都失败：停止自动重试，保留可读小字让用户手动点「检查状态」
            setAutoRetryNote(null)
            setStatusError(message || '未能获取到 B 站账号信息')
          }
        }

        if (!r.ok) {
          // 网络错误 / {ok:false} / 抛错：只显示可读的小字提示，不抛出；pending 期间走有限重试
          if (r.aborted) return
          const msg = r.error || '检查登录状态失败'
          if (accountPendingNow) failPendingRound(msg)
          else setStatusError(msg)
          return
        }
        const d = r.data || {}
        const okLogin = !!d.loggedIn
        const username = typeof d.username === 'string' ? d.username.trim() : ''
        const uid = (typeof d.uid === 'string' || typeof d.uid === 'number') ? String(d.uid).trim() : ''

        if (okLogin && username) {
          // 成功拿到账号：立即更新显示，取消/作废已排定的自动重试与等待提示
          resetRetryRound()
          if (typeof props.onAuthPatch === 'function') {
            props.onAuthPatch({ loggedIn: true, account: { username: username, uid: uid }, accountPending: false })
          }
          setStatusHint(null)
          return
        }

        if (accountPendingNow) {
          // 仍处于 pending 轮次：loggedIn 不真 / 没有昵称同样视为失败，进入有限自动重试（不把轮次改成未登录或已完成）
          const msg = okLogin ? '暂未获取到账号昵称' : (loginDetailHint(d.detail) || '暂时无法确认登录状态')
          failPendingRound(msg)
          return
        }

        // —— 以下是不处于 pending 轮次时的手动检查结果 ——
        resetRetryRound()
        if (!okLogin) {
          if (typeof props.onAuthPatch === 'function') props.onAuthPatch({ loggedIn: false, account: null, accountPending: false })
          setStatusHint(loginDetailHint(d.detail))
          return
        }
        // okLogin 为真但没有昵称：
        if (!loggedIn) {
          // 原本未登录、检查发现已登录但还没解析出昵称 → 进入 pending，由 pending effect 开启新一轮自动补查
          if (typeof props.onAuthPatch === 'function') props.onAuthPatch({ loggedIn: true, account: null, accountPending: true })
          setStatusHint(null)
          return
        }
        // 已登录且已有昵称，但这次检查没拿到昵称：保留已有账号显示，仅给失败小字（不自动重试）
        setStatusError('暂未获取到账号昵称')
      }
      runStatusRef.current = runLoginStatus

      // 登录态 / 账号信息被外部改变（扫码成功、退出、快照解析出昵称）时：
      //   - 作废在途的 login_status 结果，避免旧响应覆盖新账号；
      //   - 已登录且已有昵称时，清掉之前自动/手动检查留下的小字提示。
      const authKey = (loggedIn ? '1' : '0') + '|' + (account ? account.username : '') + '|' + (account ? account.uid : '') + '|' + (accountPendingNow ? '1' : '0')
      const authKeyRef = useRef(authKey)
      useEffect(() => {
        if (authKeyRef.current === authKey) return
        authKeyRef.current = authKey
        statusSeqRef.current += 1
        const ac = statusAcRef.current
        if (ac) {
          statusAcRef.current = null
          try { ac.abort() } catch (e) { /* ignore */ }
          if (mountedRef.current) setChecking(false)
        }
        if (loggedIn && account) { setStatusError(null); setStatusHint(null); setAutoRetryNote(null) }
      }, [authKey])

      // accountPending：进入 pending 轮次时自动开始一次 login_status；失败后的 10s / 30s 重试由 runLoginStatus 内的定时器负责。
      // 同一轮 pending 只自动开始一次（autoTryRef + lastAutoNonceRef），5 秒快照不会反复触发；
      // 退出 / 解析出昵称 / 重新登录（loginNonce 变化）都会结束本轮并清理定时器，再次进入 pending 时重新获得“首次 + 最多 2 次重试”的资格。
      useEffect(() => {
        if (!accountPendingNow) {
          autoTryRef.current = false
          lastAutoNonceRef.current = null
          resetRetryRound()
          return
        }
        if (autoTryRef.current && lastAutoNonceRef.current === loginNonce) return
        // 新一轮 pending：作废上一轮可能仍在途的 login_status，清除旧重试定时器并重置预算
        const prevAc = statusAcRef.current
        if (prevAc) {
          statusAcRef.current = null
          statusSeqRef.current += 1
          try { prevAc.abort() } catch (e) { /* ignore */ }
          if (mountedRef.current) setChecking(false)
        }
        clearRetryTimer()
        retryUsedRef.current = 0
        autoFailCountRef.current = 0
        autoTryRef.current = true
        lastAutoNonceRef.current = loginNonce
        setAutoRetryNote(null)
        runLoginStatus(true)
      }, [accountPendingNow, loginNonce])

      // 卸载 / ctx dispose 时取消在途的 login_status，并清掉已排定的自动重试定时器（不再重试）
      useDisposal(() => {
        clearRetryTimer()
        retryUsedRef.current = 0
        autoFailCountRef.current = 0
        lastAutoNonceRef.current = null
        statusSeqRef.current += 1
        const ac = statusAcRef.current
        if (ac) {
          statusAcRef.current = null
          try { ac.abort() } catch (e) { /* ignore */ }
          // 若只是 React 严格模式的「卸载再挂载」演练，允许 pending 的自动补查重新发起
          if (mountedRef.current) setChecking(false)
        }
        autoTryRef.current = false
      })

      // 下拉面板展开时：点击面板外部或按 Esc 关闭（弹窗开着时 Esc 交给弹窗）；收起/卸载时移除监听
      useEffect(() => {
        if (!pickerOpen) return undefined
        const onOutside = (e) => {
          if (hasOpenModal()) return
          const root = pickerRef.current
          const target = e && e.target
          if (root && target && typeof root.contains === 'function' && root.contains(target)) return
          setPickerOpen(false)
        }
        const onKey = (e) => {
          const key = e && e.key
          if (key !== 'Escape' && key !== 'Esc') return
          if (hasOpenModal()) return
          setPickerOpen(false)
          const btn = triggerRef.current
          if (btn && typeof btn.focus === 'function') { try { btn.focus() } catch (err) { /* ignore */ } }
        }
        document.addEventListener('mousedown', onOutside)
        document.addEventListener('touchstart', onOutside, { passive: true })
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onOutside)
          document.removeEventListener('touchstart', onOutside)
          document.removeEventListener('keydown', onKey)
        }
      }, [pickerOpen])

      // ---- 会话多选：勾选/取消任意一项，都把「当前已选集合 ± 这一项」作为完整 sessionIds 发给宿主 ----
      const toggleSession = async (row) => {
        if (bindBusy || !row) return
        const currentIds = boundSessions.map((b) => b.sessionId) // 以 snapshot.boundSessions 为准
        const wasSelected = currentIds.indexOf(row.sessionId) >= 0
        const sessionIds = wasSelected ? currentIds.filter((id) => id !== row.sessionId) : currentIds.concat([row.sessionId])
        setBindError(null)
        setBindBusy(true)
        const r = await postUi('bind_session', { sessionIds: sessionIds })
        if (!r.ok) {
          // 失败：不本地改选中态（复选框始终由 boundSessions 派生），只展示错误
          if (mountedRef.current) { setBindBusy(false); setBindError(r.error || '保存挂载会话失败') }
          return
        }
        const name = row.title || sessionDisplayTitle(row.sessionId, '')
        if (!wasSelected) {
          const list = r.data && Array.isArray(r.data.boundSessions) ? r.data.boundSessions : []
          const mine = list.find((b) => b && b.sessionId === row.sessionId)
          props.onNotice('success', '已选中会话：' + name + (mine && mine.attached ? '（已挂载）' : '（等该会话下次活跃时生效）'))
        } else {
          props.onNotice('success', '已取消会话：' + name)
        }
        await props.onRefresh()
        if (mountedRef.current) setBindBusy(false)
      }

      // 取会话列表失败后的「重试」：重新拉一次 snapshot（sessionsError 会在新快照里更新）
      const retrySessions = async () => {
        if (sessionsRetrying) return
        setBindError(null)
        setSessionsRetrying(true)
        await props.onRefresh()
        if (mountedRef.current) setSessionsRetrying(false)
      }

      // ---- 检查 B 站登录状态：更新昵称/UID 显示，detail 只作为小字提示 ----
      const handleCheck = () => {
        if (checking || confirmBusy) return
        runLoginStatus(false)
      }

      const closeConfirm = () => {
        if (confirmBusy) return
        setConfirm(null)
        setConfirmError(null)
      }

      // ---- 扫码登录 / 切换账号 ----
      const handleLoginClick = () => {
        if (checking || confirmBusy) return
        if (loggedIn) {
          setConfirmError(null)
          setConfirm('switch')
        } else {
          props.onOpenLogin()
        }
      }

      // ---- 退出登录 ----
      const handleLogoutClick = () => {
        if (checking) return
        setConfirmError(null)
        setConfirm('logout')
      }
      const confirmLogout = async () => {
        if (confirmBusy) return
        setConfirmBusy(true)
        setConfirmError(null)
        const r = await postUi('logout')
        if (!mountedRef.current) return
        setConfirmBusy(false)
        if (!r.ok) {
          setConfirmError(r.error || '退出登录失败')
          return
        }
        setConfirm(null)
        setConfirmError(null)
        setStatusError(null)
        setStatusHint(null)
        // 退出登录：清掉已排定的自动重试并重置预算（pending effect 在 loggedIn=false 后还会再兜底清理一次）
        clearRetryTimer()
        retryUsedRef.current = 0
        autoFailCountRef.current = 0
        setAutoRetryNote(null)
        // 立即清空账号显示（不等快照回来）；随后 onRefresh() 用宿主快照再校准
        if (typeof props.onAuthPatch === 'function') props.onAuthPatch({ loggedIn: false, account: null, accountPending: false })
        props.onNotice('success', '已退出 B 站登录')
        await props.onRefresh()
      }

      // 确认弹窗：切换账号（继续扫码）/ 退出登录
      let confirmModal = null
      if (confirm) {
        const cancelBtn = h('button', { key: 'cancel', type: 'button', className: 'bl-btn', disabled: confirmBusy, onClick: closeConfirm }, '取消')
        if (confirm === 'switch') {
          confirmModal = h(Modal, {
            title: '切换 B 站账号',
            onClose: closeConfirm,
            width: 470,
            footer: [
              cancelBtn,
              h('button', { key: 'ok', type: 'button', className: 'bl-btn primary', disabled: confirmBusy, onClick: () => { setConfirm(null); setConfirmError(null); props.onOpenLogin() } }, '继续扫码'),
            ],
          },
            h('p', { className: 'bl-modal-p' }, '当前已登录 B 站账号。继续扫码会用新账号的凭证替换本机已保存的凭证，原账号的登录状态不会受到影响。'),
            h('p', { className: 'bl-hint' }, '点击「继续扫码」后会打开二维码弹窗，请用手机 B 站扫码并确认。'))
        } else {
          confirmModal = h(Modal, {
            title: '退出 B 站登录',
            onClose: closeConfirm,
            width: 470,
            footer: [
              cancelBtn,
              h('button', { key: 'ok', type: 'button', className: 'bl-btn danger', disabled: confirmBusy, onClick: confirmLogout }, confirmBusy ? '退出中…' : '确认退出'),
            ],
          },
            h('p', { className: 'bl-modal-p' }, '确定要退出 B 站登录吗？'),
            h('p', { className: 'bl-hint' }, '退出后，dsh-bili-lite 会删除本机保存的 B 站扫码登录凭证；下次使用相关功能时需要重新扫码。'),
            confirmError ? h('div', { className: 'bl-err-text', role: 'alert' }, '退出登录失败：' + confirmError) : null)
        }
      }

      // ---------- 工具挂载会话：Excel 筛选式下拉勾选（触发器 + 绝对定位浮层面板） ----------
      const pickerLabel = pickerSummary(boundSessions)
      const pickerTitle = boundSessions.length ? mountDetail(boundSessions) : '还没有选择任何主会话'
      // sessionsError：面板展开时放到面板顶部（否则会被浮层盖住），收起时放到触发器下方
      const sessionsErrorBlock = sessionsError ? h('div', { className: 'bl-inline-err', role: 'alert' },
        h('div', { className: 'bl-inline-err-main' }, '取会话列表失败：' + sessionsError),
        h('button', { type: 'button', className: 'bl-btn small', disabled: sessionsRetrying, onClick: retrySessions }, sessionsRetrying ? '重试中…' : '重试')) : null
      // 勾选/取消失败：显示在触发器紧下方、浮层面板之上（面板展开或收起都能看到，不会被浮层盖住）
      const bindErrorBlock = bindError ? h('div', { className: 'bl-err-text', role: 'alert' }, '保存挂载会话失败：' + bindError) : null
      // 只在展开时才渲染 26 行勾选项：收起时整块只剩触发按钮一行，不占页面高度
      const pickerPanel = pickerOpen ? h('div', {
        className: 'bl-dd-panel',
        id: 'bl-dd-panel',
        role: 'group',
        'aria-label': '选择要提供工具的主会话（可多选）',
      },
        sessionsErrorBlock,
        rows.length > 0
          ? rows.map((row) => h(SessionCheckRow, { key: row.sessionId, row: row, busy: bindBusy, onToggle: toggleSession }))
          : h('div', { className: 'bl-dd-empty' }, sessionsError ? '会话列表暂不可用，暂无可显示的会话。' : '暂无可选的主会话。')) : null
      const pickerCard = h('section', { className: 'bl-card' },
        h('div', { className: 'bl-card-head' },
          h('h2', { className: 'bl-card-title' }, '工具挂载会话'),
          h('span', { className: 'bl-pill ' + (boundSessions.length === 0 ? 'idle' : (attachedCount === boundSessions.length ? 'ok' : 'warn')) },
            boundSessions.length === 0 ? '未选择会话' : ('已选 ' + boundSessions.length + ' 个 · 已挂载 ' + attachedCount + ' 个'))),
        h('div', { className: 'bl-status-line' }, '当前挂载：' + boundSummary(boundSessions)),
        h('div', { className: 'bl-dd', ref: pickerRef },
          h('button', {
            type: 'button',
            id: 'bl-dd-trigger',
            ref: triggerRef,
            className: 'bl-dd-trigger' + (pickerOpen ? ' open' : ''),
            'aria-expanded': pickerOpen ? 'true' : 'false',
            'aria-controls': pickerOpen ? 'bl-dd-panel' : undefined,
            title: pickerTitle + '（点击展开/收起勾选面板）',
            onClick: () => setPickerOpen((v) => !v),
          },
            h('span', { className: 'bl-dd-summary' + (boundSessions.length ? '' : ' none') }, pickerLabel),
            bindBusy ? h('span', { className: 'bl-dd-saving', role: 'status' }, '正在保存…') : null,
            h('span', { className: 'bl-dd-caret' + (pickerOpen ? ' open' : ''), 'aria-hidden': 'true' }, h(IconChevron, { size: 14 }))),
          bindErrorBlock,
          pickerPanel,
          (!pickerOpen && sessionsErrorBlock) ? sessionsErrorBlock : null),
        h('p', { className: 'bl-desc' }, '被选中的主会话都能使用 bili_video / bili_look / bili_brief；其他会话和子代理看不到。所有会话共用一个 B 站账号登录，但每个会话看过的视频、简报和去重状态分别保存在该会话自己的归档里。'),
        hiddenSubagents ? h('p', { className: 'bl-desc' }, '已隐藏 ' + hiddenSubagents + ' 个子代理会话，不可选。') : null)

      // ---------- 取帧数量：自动取帧时每个视频首次的上下限（最少 1–12 张、最多 1–24 张，且最少不超过最多） ----------
      const saveFramePrefs = async () => {
        if (frameSaving) return
        const check = validateFrameInputs(frameMin, frameMax)
        if (!check.ok) {
          // 本地校验不通过：只显示中文错误，不发请求
          setFrameError('保存失败：' + check.error)
          return
        }
        setFrameError(null)
        setFrameSaving(true)
        let r
        try { r = await postUi('set_frame_prefs', { minFrames: check.minFrames, maxFrames: check.maxFrames }) }
        catch (e) { r = { ok: false, error: msgOf(e) } }
        if (!mountedRef.current) return
        if (!r.ok) {
          setFrameSaving(false)
          setFrameError('保存失败：' + (r.error || '未知错误'))
          return
        }
        // 成功：以宿主返回的 framePrefs 为准更新输入框（缺失时退回本次提交值），并立即写回上层 snapshot，随后再拉一次快照校准
        const savedRaw = r.data && r.data.framePrefs
        const saved = normalizeFramePrefs(savedRaw || { minFrames: check.minFrames, maxFrames: check.maxFrames })
        setFrameMin(String(saved.minFrames))
        setFrameMax(String(saved.maxFrames))
        if (typeof props.onFramePrefsPatch === 'function') props.onFramePrefsPatch(saved)
        if (typeof props.onNotice === 'function') props.onNotice('success', '取帧设置已保存')
        setFrameDirty(false)
        setFrameSaving(false)
        if (typeof props.onRefresh === 'function') {
          try {
            const p = props.onRefresh()
            if (p && typeof p.catch === 'function') p.catch(() => { /* 快照刷新失败由上层提示，不影响保存成功 */ })
          } catch (e) { /* 刷新失败不影响保存成功 */ }
        }
      }
      const frameErrorBlock = frameError ? h('div', { className: 'bl-err-text', role: 'alert' }, frameError) : null
      const framePrefsCard = h('section', { className: 'bl-card' },
        h('div', { className: 'bl-card-head' },
          h('h2', { className: 'bl-card-title' }, '取帧数量'),
          h('span', { className: 'bl-pill ' + (frameDirty ? 'warn' : 'idle') },
            frameSaving ? '保存中…' : (frameDirty ? '有未保存的修改' : ('最少 ' + snapFrameMin + ' 张 · 最多 ' + snapFrameMax + ' 张')))),
        h('p', { className: 'bl-desc', id: 'bl-frame-prefs-desc' }, '自动取帧时，每个视频首次至少取 N 张、最多取 M 张；audio-first 视频也按这个范围抽样；显式指定秒数取帧不受限制。重复调用只补新变化帧。'),
        h('div', { className: 'bl-frame-fields' },
          h('div', { className: 'bl-frame-field' },
            h('label', { className: 'bl-frame-label', htmlFor: 'bl-frame-min' }, '最少张数（1–12）'),
            h('input', {
              id: 'bl-frame-min',
              className: 'bl-num-input',
              type: 'number',
              min: 1,
              max: 12,
              step: 1,
              inputMode: 'numeric',
              value: frameMin,
              disabled: frameSaving,
              'aria-label': '自动取帧最少张数（1–12）',
              'aria-describedby': 'bl-frame-prefs-desc',
              onChange: (e) => {
                setFrameDirty(true)
                setFrameMin(e && e.target ? String(e.target.value) : '')
                if (frameError) setFrameError(null)
              },
            })),
          h('div', { className: 'bl-frame-field' },
            h('label', { className: 'bl-frame-label', htmlFor: 'bl-frame-max' }, '最多张数（1–24）'),
            h('input', {
              id: 'bl-frame-max',
              className: 'bl-num-input',
              type: 'number',
              min: 1,
              max: 24,
              step: 1,
              inputMode: 'numeric',
              value: frameMax,
              disabled: frameSaving,
              'aria-label': '自动取帧最多张数（1–24）',
              'aria-describedby': 'bl-frame-prefs-desc',
              onChange: (e) => {
                setFrameDirty(true)
                setFrameMax(e && e.target ? String(e.target.value) : '')
                if (frameError) setFrameError(null)
              },
            }))),
        h('div', { className: 'bl-btn-row' },
          h('button', { type: 'button', className: 'bl-btn primary', disabled: frameSaving, onClick: saveFramePrefs }, frameSaving ? '保存中…' : '保存')),
        frameErrorBlock)

      // ---------- 自适应看片：档位边界、字幕分页、联络表格数与单次高清关键帧上限（6 个字段一起保存） ----------
      const onWatchInput = (key, value) => {
        setWatchDirty(true)
        setWatchInputs((prev) => Object.assign({}, prev, { [key]: value }))
        if (watchError) setWatchError(null)
      }
      const saveWatchPrefs = async () => {
        if (watchSaving) return
        const check = validateWatchPrefs(watchInputs)
        if (!check.ok) {
          // 本地校验不通过：只显示中文错误，不发请求
          setWatchError('保存失败：' + check.error)
          return
        }
        setWatchError(null)
        setWatchSaving(true)
        let r
        try { r = await postUi('set_watch_prefs', check.value) }
        catch (e) { r = { ok: false, error: msgOf(e) } }
        if (!mountedRef.current) return
        if (!r.ok) {
          // 失败：保留用户输入与 dirty 状态，显示中文错误
          setWatchSaving(false)
          setWatchError('保存失败：' + (r.error || '未知错误'))
          return
        }
        // 成功：以宿主返回的 watchPrefs 为准回写 6 个输入框（缺失时退回本次提交值），并立即写回上层 snapshot，随后再拉一次快照校准
        const savedRaw = r.data && r.data.watchPrefs
        const saved = normalizeWatchPrefs(savedRaw || check.value)
        setWatchInputs(watchInputsOf(saved))
        if (typeof props.onWatchPrefsPatch === 'function') props.onWatchPrefsPatch(saved)
        if (typeof props.onNotice === 'function') props.onNotice('success', '看片设置已保存')
        setWatchDirty(false)
        setWatchSaving(false)
        if (typeof props.onRefresh === 'function') {
          try {
            const p = props.onRefresh()
            if (p && typeof p.catch === 'function') p.catch(() => { /* 快照刷新失败由上层提示，不影响保存成功 */ })
          } catch (e) { /* 刷新失败不影响保存成功 */ }
        }
      }
      const watchErrorBlock = watchError ? h('div', { className: 'bl-err-text', role: 'alert' }, watchError) : null
      const watchPrefsCard = h('section', { className: 'bl-card' },
        h('div', { className: 'bl-card-head' },
          h('h2', { className: 'bl-card-title', title: '短视频给少量不同关键帧，中/长视频先给一张带时间码的联络表；长文字自动分页，无字幕时自动尝试本机转写。' }, '自适应看片'),
          h('span', { className: 'bl-pill ' + (watchDirty ? 'warn' : 'idle') },
            watchSaving ? '保存中…' : (watchDirty ? '有未保存的修改' : ('短视频 ≤ ' + snapWatchPrefs.shortMaxMin + ' 分钟 · 中视频 ≤ ' + snapWatchPrefs.mediumMaxMin + ' 分钟')))),
        h('p', { className: 'bl-desc', id: 'bl-watch-prefs-desc' }, '按视频时长和字幕量自动选择看片方式：短视频直接读字幕，给少量不同关键帧；中长视频先看一张带时间码的联络表，再按需看高清关键帧。长字幕会自动分页，无字幕时自动尝试本机转写。'),
        h('div', { className: 'bl-watch-groups' },
          WATCH_GROUPS.map((group) =>
            h('div', { className: 'bl-watch-group', key: group.title },
              h('h3', { className: 'bl-watch-group-title' }, group.title),
              h('div', { className: 'bl-frame-fields' },
                group.fields.map((f) => {
                  const lim = WATCH_LIMITS[f.key]
                  const label = WATCH_FIELD_LABELS[f.key]
                  const inputId = 'bl-watch-' + f.key
                  const rangeText = lim.min + '–' + lim.max + ' ' + f.unit
                  return h('div', { className: 'bl-frame-field', key: f.key },
                    h('label', { className: 'bl-frame-label', htmlFor: inputId }, label + '（' + rangeText + '）'),
                    h('input', {
                      id: inputId,
                      className: 'bl-num-input',
                      type: 'number',
                      min: lim.min,
                      max: lim.max,
                      step: 1,
                      inputMode: 'numeric',
                      value: watchInputs[f.key] == null ? '' : watchInputs[f.key],
                      disabled: watchSaving,
                      'aria-label': label + '（' + rangeText + '）',
                      'aria-describedby': 'bl-watch-prefs-desc ' + inputId + '-hint',
                      onChange: (e) => onWatchInput(f.key, e && e.target ? String(e.target.value) : ''),
                    }),
                    h('span', { className: 'bl-watch-hint', id: inputId + '-hint' }, f.hint))
                })
              )
            )
          )
        ),
        h('div', { className: 'bl-btn-row' },
          h('button', { type: 'button', className: 'bl-btn primary', disabled: watchSaving, onClick: saveWatchPrefs }, watchSaving ? '保存中…' : '保存')),
        watchErrorBlock)

      // ---------- 简报格式预设：下拉 + 编辑/新增弹窗 + 删除/恢复默认；每次保存只落盘当前这一项 ----------
      const activeBrief = briefRows.find((p) => p.id === briefOpenId) || briefRows[0] || null
      const briefAtLimit = briefRows.length >= BRIEF_PRESET_LIMITS.maxPresets
      const briefCountText = briefRows.length ? (briefRows.length + ' 个预设') : '未设预设 · 可自由写'
      const saveBriefRows = async (nextRows, successMsg) => {
        if (briefSaving) return { ok: false, canceled: true }
        const check = validateBriefPresets(nextRows)
        if (!check.ok) return { ok: false, error: check.error }
        setBriefSaving(true)
        let r
        try { r = await postUi('set_brief_presets', { presets: check.value }) }
        catch (e) { r = { ok: false, error: msgOf(e) } }
        if (!mountedRef.current) return { ok: false, canceled: true }
        if (!r.ok) { setBriefSaving(false); return { ok: false, error: r.error || '未知错误' } }
        const savedRaw = r.data && r.data.briefPresets
        const saved = normalizeBriefPresets(Array.isArray(savedRaw) ? savedRaw : check.value)
        setBriefRows(briefRowsOf(saved))
        if (typeof props.onBriefPresetsPatch === 'function') props.onBriefPresetsPatch(saved)
        if (typeof props.onNotice === 'function') props.onNotice('success', successMsg)
        setBriefSaving(false)
        if (typeof props.onRefresh === 'function') {
          try {
            const p = props.onRefresh()
            if (p && typeof p.catch === 'function') p.catch(() => { /* 快照刷新失败由上层提示，不影响保存成功 */ })
          } catch (e) { /* 刷新失败不影响保存成功 */ }
        }
        return { ok: true, saved }
      }
      const openEditBrief = () => {
        if (briefSaving || !activeBrief) return
        setBriefModal({ mode: 'edit', draft: { ...activeBrief } })
        setBriefModalError(null)
      }
      const openAddBrief = () => {
        if (briefSaving || briefRows.length >= BRIEF_PRESET_LIMITS.maxPresets) return
        setBriefModal({ mode: 'add', draft: { id: nextCustomPresetId(briefRows), name: '', when: '', prompt: '' } })
        setBriefModalError(null)
      }
      const closeBriefModal = () => {
        if (briefSaving) return
        setBriefModal(null)
        setBriefModalError(null)
      }
      const setBriefDraftField = (key, value) => {
        setBriefModal((prev) => (prev ? Object.assign({}, prev, { draft: Object.assign({}, prev.draft, { [key]: value }) }) : prev))
        if (briefModalError) setBriefModalError(null)
      }
      const saveBriefModal = async () => {
        if (briefSaving || !briefModal) return
        const d = briefModal.draft
        const check = validateBriefPresets([{ id: d.id, name: d.name, when: d.when, prompt: d.prompt }])
        if (!check.ok) { setBriefModalError(check.error); return }
        const clean = check.value[0]
        const mode = briefModal.mode
        let nextRows
        if (mode === 'add') {
          if (briefRows.length >= BRIEF_PRESET_LIMITS.maxPresets) { setBriefModalError('最多 ' + BRIEF_PRESET_LIMITS.maxPresets + ' 个预设'); return }
          if (briefRows.some((p) => p.id === clean.id)) { setBriefModalError('预设 id 已存在，请关闭后重试'); return }
          nextRows = briefRows.concat([clean])
        } else {
          if (!briefRows.some((p) => p.id === clean.id)) { setBriefModalError('这个预设已不存在，请关闭后重试'); return }
          nextRows = briefRows.map((p) => (p.id === clean.id ? clean : p))
        }
        setBriefModalError(null)
        if (briefError) setBriefError(null)
        const res = await saveBriefRows(nextRows, mode === 'add' ? '简报预设已新增' : '简报预设已保存')
        if (!mountedRef.current) return
        if (!res.ok) {
          if (!res.canceled) setBriefModalError('保存失败：' + (res.error || '未知错误'))
          return
        }
        setBriefOpenId(clean.id)
        setBriefModal(null)
        setBriefModalError(null)
      }
      const removeBriefPreset = async (id) => {
        if (briefSaving) return
        const nextRows = briefRows.filter((p) => p.id !== id)
        if (briefError) setBriefError(null)
        const res = await saveBriefRows(nextRows, '简报预设已删除')
        if (!mountedRef.current) return
        if (!res.ok) {
          if (!res.canceled) setBriefError('删除失败：' + (res.error || '未知错误'))
          return
        }
        setBriefOpenId((cur) => (cur === id ? null : cur))
      }
      const restoreDefaultBriefPresets = async () => {
        if (briefSaving) return
        if (briefError) setBriefError(null)
        setBriefModal(null)
        setBriefModalError(null)
        const res = await saveBriefRows(briefRowsOf(defaultBriefPresets()), '已恢复默认简报预设')
        if (!mountedRef.current) return
        if (!res.ok) {
          if (!res.canceled) setBriefError('恢复默认失败：' + (res.error || '未知错误'))
          return
        }
        setBriefOpenId(null)
      }
      const briefErrorBlock = briefError ? h('div', { className: 'bl-err-text', role: 'alert' }, briefError) : null
      const briefAddBtn = h('button', {
        type: 'button',
        className: 'bl-btn',
        disabled: briefSaving || briefAtLimit,
        title: briefAtLimit ? ('最多 ' + BRIEF_PRESET_LIMITS.maxPresets + ' 个预设') : '新增一个简报预设（弹窗里填写并保存）',
        onClick: openAddBrief,
      }, '＋ 新增')
      const briefBar = briefRows.length
        ? h('div', { className: 'bl-brief-bar' },
            h('select', {
              id: 'bl-brief-pick',
              className: 'bl-select bl-brief-select',
              value: activeBrief ? activeBrief.id : '',
              disabled: briefSaving,
              'aria-label': '选择简报预设',
              title: '选择要编辑或删除的简报预设',
              onChange: (e) => setBriefOpenId(e && e.target ? String(e.target.value) : null),
            }, briefRows.map((p) => h('option', { key: p.id, value: p.id }, p.name || '未命名预设'))),
            h('button', { type: 'button', className: 'bl-btn', disabled: briefSaving || !activeBrief, title: '在弹窗里编辑当前选中的预设', onClick: openEditBrief }, '编辑'),
            briefAddBtn,
            h('button', {
              type: 'button',
              className: 'bl-btn danger',
              disabled: briefSaving || !activeBrief,
              title: '删除当前选中的预设（立即保存）',
              'aria-label': '删除当前选中的预设',
              onClick: () => { if (activeBrief) removeBriefPreset(activeBrief.id) },
            }, '删除'))
        : h('div', { className: 'bl-brief-empty' },
            h('div', null, '还没有简报预设，写简报时可以直接自由写。'),
            h('div', { className: 'bl-brief-empty-actions' }, briefAddBtn))
      const briefModalEl = briefModal
        ? h('div', {
            className: 'bl-brief-modal-backdrop',
            onMouseDown: (e) => { if (e && e.target === e.currentTarget) closeBriefModal() },
          },
          h('div', {
            className: 'bl-brief-modal',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': briefModal.mode === 'add' ? '新增简报预设' : '编辑简报预设',
            tabIndex: -1,
            onKeyDown: (e) => { if (e && e.key === 'Escape') closeBriefModal() },
          },
            h('div', { className: 'bl-brief-modal-head' },
              h('h3', { className: 'bl-brief-modal-title' }, briefModal.mode === 'add' ? '新增简报预设' : '编辑简报预设'),
              h('span', { className: 'bl-brief-id bl-mono', title: '预设 id（只读）：写简报时用它指定预设' }, briefModal.draft.id)),
            (() => {
              const d = briefModal.draft
              const onInput = (key) => (e) => setBriefDraftField(key, e && e.target ? String(e.target.value) : '')
              return h('div', { className: 'bl-brief-fields' },
                h('div', { className: 'bl-brief-field' },
                  h('label', { className: 'bl-frame-label', htmlFor: 'bl-brief-modal-name' }, '名称'),
                  h('input', {
                    id: 'bl-brief-modal-name', className: 'bl-num-input bl-brief-input', type: 'text', value: d.name,
                    placeholder: '例如：深度观后感', disabled: briefSaving, onChange: onInput('name'),
                  })),
                h('div', { className: 'bl-brief-field' },
                  h('label', { className: 'bl-frame-label', htmlFor: 'bl-brief-modal-when' }, '适用场景（可选）'),
                  h('input', {
                    id: 'bl-brief-modal-when', className: 'bl-num-input bl-brief-input', type: 'text', value: d.when,
                    placeholder: '什么样的视频或什么时候适合用这个预设', disabled: briefSaving, onChange: onInput('when'),
                  })),
                h('div', { className: 'bl-brief-field' },
                  h('label', { className: 'bl-frame-label', htmlFor: 'bl-brief-modal-prompt' }, '写作提示'),
                  h('textarea', {
                    id: 'bl-brief-modal-prompt', className: 'bl-brief-textarea', rows: 6, value: d.prompt,
                    placeholder: '给模型的写作要求：风格、结构、要交代的证据边界……', disabled: briefSaving, onChange: onInput('prompt'),
                  })))
            })(),
            briefModalError ? h('div', { className: 'bl-err-text', role: 'alert' }, briefModalError) : null,
            h('div', { className: 'bl-brief-modal-actions' },
              h('span', { className: 'bl-brief-modal-hint' }, briefModal.mode === 'add' ? '保存后只新增这一项' : '保存后只更新这一项'),
              h('button', { type: 'button', className: 'bl-btn', disabled: briefSaving, onClick: closeBriefModal }, '取消'),
              h('button', { type: 'button', className: 'bl-btn primary', disabled: briefSaving, onClick: saveBriefModal }, briefSaving ? '保存中…' : '保存'))))
        : null
      const briefCard = h('section', { className: 'bl-card' },
        h('div', { className: 'bl-card-head' },
          h('h2', { className: 'bl-card-title' }, '简报格式预设'),
          h('span', { className: 'bl-pill ' + 'idle' }, briefSaving ? '保存中…' : briefCountText)),
        h('p', { className: 'bl-desc' }, '看片后可按内容挑一个预设写简报，也可以不选预设自由写。选择某个预设后，点「编辑」在弹窗里修改；保存只保存当前这一项，新增和删除也立即生效。'),
        briefBar,
        briefErrorBlock,
        h('div', { className: 'bl-brief-actions' },
          h('button', { type: 'button', className: 'bl-btn', disabled: briefSaving, title: '把 4 个内置预设填回下拉（立即保存，会覆盖当前预设列表）', onClick: restoreDefaultBriefPresets }, '恢复默认')),
        briefModalEl)
      return h(React.Fragment, null,
        pickerCard,
        framePrefsCard,
        watchPrefsCard,
        briefCard,

        // ---------------- B 站账号 ----------------
        h('section', { className: 'bl-card' },
          h('div', { className: 'bl-card-head' },
            h('h2', { className: 'bl-card-title' }, 'B站账号'),
            h('span', { className: 'bl-pill ' + (loggedIn ? 'ok' : 'idle') }, loggedIn ? '已登录' : '未登录')),
          h('div', { className: 'bl-account-line' + ((loggedIn && account) ? '' : ' is-muted'), role: 'status' },
            h('span', { className: 'bl-account-label' }, '当前账号：'),
            (loggedIn && account)
              ? [
                h('span', { key: 'name', className: 'bl-account-name' }, account.username),
                account.uid ? h('span', { key: 'uid', className: 'bl-account-uid' }, '（UID ' + account.uid + '）') : null,
              ]
              : h('span', { className: 'bl-account-name is-muted' }, loggedIn ? '正在获取…' : '未登录')),
          h('div', { className: 'bl-btn-row' },
            h('button', { type: 'button', className: 'bl-btn primary', disabled: checking || confirmBusy, onClick: handleLoginClick }, loggedIn ? '切换账号' : '扫码登录'),
            h('button', { type: 'button', className: 'bl-btn', disabled: checking || confirmBusy, onClick: handleCheck }, checking ? '检查中…' : '检查状态'),
            loggedIn ? h('button', { type: 'button', className: 'bl-btn danger', disabled: checking || confirmBusy, onClick: handleLogoutClick }, '退出登录') : null),
          statusError ? h('div', { className: 'bl-account-hint is-err', role: 'alert' }, '检查登录状态失败：' + statusError + '（可点击「检查状态」重试）') : null,
          (!statusError && autoRetryNote) ? h('div', { className: 'bl-account-hint', role: 'status' }, autoRetryNote) : null,
          (!statusError && !autoRetryNote && statusHint) ? h('div', { className: 'bl-account-hint', role: 'status' }, statusHint) : null,
          h('p', { className: 'bl-desc' }, '只保存 B 站扫码登录的凭证，仅用于向 B 站官方接口获取信息；不保存账号密码，不上传到其他任何地方。'),
          h('p', { className: 'bl-desc' }, '二维码在 B 站 App 的「我的 → 扫一扫」里扫描；登录状态会随页面每 5 秒自动同步。')),

        confirmModal)
    }

    // =====================================================================
    // 扫码登录弹窗：打开即 login_start；有二维码后每 2 秒 login_poll 一次
    // 同一时刻至多一个 login_start、一个 login_poll、一个 interval；关闭/过期/成功/卸载即清理
    // =====================================================================
    function QrLoginModal(props) {
      const [qr, setQr] = useState(null) // { key, pngDataUrl }
      const [starting, setStarting] = useState(true)
      const [startError, setStartError] = useState(null)
      const [state, setState] = useState('waiting')
      const [message, setMessage] = useState('')
      const [pollError, setPollError] = useState(null)

      const startAcRef = useRef(null)
      const startSeqRef = useRef(0)
      const onLoggedInRef = useRef(props.onLoggedIn)
      onLoggedInRef.current = props.onLoggedIn
      const onCloseRef = useRef(props.onClose)
      onCloseRef.current = props.onClose

      const qrKey = qr && qr.key ? qr.key : ''
      const active = !!qrKey && state !== 'expired' && state !== 'ok'

      const startLogin = useCallback(async () => {
        startSeqRef.current += 1
        const seq = startSeqRef.current
        const prevAc = startAcRef.current
        if (prevAc) { try { prevAc.abort() } catch (e) { /* ignore */ } }
        const ac = new AbortController()
        startAcRef.current = ac
        setQr(null) // 立刻丢弃旧二维码，顺带停掉它的轮询
        setStarting(true)
        setStartError(null)
        setPollError(null)
        setMessage('')
        setState('waiting')
        let r
        try { r = await postUi('login_start', {}, ac.signal) }
        catch (e) { r = { ok: false, error: msgOf(e) } }
        // 已被更新的点击 / 关闭 / 卸载淘汰的响应直接丢弃
        if (seq !== startSeqRef.current || ac.signal.aborted) return
        startAcRef.current = null
        setStarting(false)
        if (!r.ok) {
          if (!r.aborted) setStartError(r.error || '生成二维码失败')
          return
        }
        const d = r.data || {}
        const png = typeof d.pngDataUrl === 'string' ? d.pngDataUrl : ''
        if (!d.key || !/^data:image\//i.test(png)) {
          setStartError('生成二维码失败：宿主没有返回有效的二维码图片')
          return
        }
        setQr({ key: String(d.key), pngDataUrl: png })
        setState('waiting')
      }, [])

      // 打开弹窗即生成二维码；卸载 / ctx dispose 时取消未完成的 login_start
      useEffect(() => { startLogin() }, [startLogin])
      useDisposal(() => {
        startSeqRef.current += 1
        const ac = startAcRef.current
        if (ac) { startAcRef.current = null; try { ac.abort() } catch (e) { /* ignore */ } }
      })

      // 轮询：key 变化 / 过期 / 成功 / 卸载 → effect 清理（clearInterval + abort 在途请求）
      useEffect(() => {
        if (!active) return undefined
        let stopped = false
        let finished = false
        let pollAc = null
        // 本次轮询所属的「二维码代次」：点了刷新 / 关闭后 startSeqRef 会自增，
        // 旧二维码迟到的 login_poll 响应即使赶在 effect 清理之前返回也会被丢弃。
        const gen = startSeqRef.current

        const tick = async () => {
          if (stopped || finished || pollAc) return
          const ac = new AbortController()
          pollAc = ac
          let r
          try { r = await postUi('login_poll', { key: qrKey }, ac.signal) }
          catch (e) { r = { ok: false, error: msgOf(e) } }
          if (pollAc === ac) pollAc = null
          if (stopped || ac.signal.aborted) return
          if (gen !== startSeqRef.current) return
          if (!r.ok) {
            if (!r.aborted) setPollError(r.error || '查询登录状态失败')
            return // 网络抖动不停止轮询，2 秒后自动重试
          }
          setPollError(null)
          const d = r.data || {}
          const st = String(d.state || '')
          const msg = typeof d.message === 'string' ? d.message : ''
          if (st === 'ok') {
            finished = true
            setMessage('')
            setState('ok')
            const fn = onLoggedInRef.current
            // 宿主在 login_poll 成功时已解析账号：把 username/uid 一并交给上层，立即可显示
            if (fn) fn({
              username: typeof d.username === 'string' ? d.username : '',
              uid: (typeof d.uid === 'string' || typeof d.uid === 'number') ? String(d.uid) : '',
            })
          } else if (st === 'expired') {
            finished = true
            setMessage(msg)
            setState('expired')
          } else if (st === 'scanned') {
            setMessage(msg)
            setState('scanned')
          } else if (st === 'waiting') {
            setMessage(msg)
            setState('waiting')
          }
        }

        tick()
        const timer = setInterval(tick, LOGIN_POLL_MS)
        const cleanup = () => {
          if (stopped) return
          stopped = true
          clearInterval(timer)
          const ac = pollAc
          pollAc = null
          if (ac) { try { ac.abort() } catch (e) { /* ignore */ } }
        }
        const unregister = addDisposer(cleanup)
        return () => { unregister(); cleanup() }
      }, [qrKey, active])

      // 成功后停留约 1.1 秒展示「登录成功」，再自动关闭弹窗
      useEffect(() => {
        if (state !== 'ok') return undefined
        const t = setTimeout(() => {
          const fn = onCloseRef.current
          if (fn) fn()
        }, 1100)
        return () => clearTimeout(t)
      }, [state])

      const close = () => { const fn = onCloseRef.current; if (fn) fn() }

      let body
      if (startError) {
        body = h('div', { className: 'bl-errbox', role: 'alert' },
          h('div', { className: 'bl-errbox-title' }, '生成二维码失败'),
          h('div', { className: 'bl-errbox-text' }, startError),
          h('div', { className: 'bl-empty-actions', style: { justifyContent: 'flex-start', marginTop: 0 } },
            h('button', { type: 'button', className: 'bl-btn primary', disabled: starting, onClick: startLogin }, '重试')))
      } else if (starting && !qr) {
        body = h('div', { className: 'bl-loading', style: { padding: '30px 10px' } },
          h('span', { className: 'bl-spinner', 'aria-hidden': 'true' }),
          h('span', null, '正在生成二维码…'))
      } else if (qr) {
        body = h('div', { className: 'bl-qr' },
          h('div', { className: 'bl-qr-box' },
            h('img', { src: qr.pngDataUrl, alt: 'B 站登录二维码', draggable: false })),
          h('div', { className: 'bl-qr-state ' + state, role: 'status' },
            state === 'ok' ? h('span', { className: 'bl-qr-ok', 'aria-hidden': 'true' }, '✓') : null,
            h('span', null, LOGIN_STATE_TEXT[state] || LOGIN_STATE_TEXT.waiting)),
          (message && state !== 'ok' && state !== 'expired') ? h('div', { className: 'bl-qr-msg' }, message) : null,
          pollError ? h('div', { className: 'bl-err-text', role: 'status', style: { textAlign: 'center' } }, '查询登录状态失败：' + pollError + '（稍后自动重试）') : null,
          h('div', { className: 'bl-hint', style: { textAlign: 'center' } }, '二维码约 180 秒内有效；扫码后请在手机 B 站上确认登录。'))
      } else {
        body = h('div', { className: 'bl-loading', style: { padding: '30px 10px' } }, '等待二维码…')
      }

      const footer = (state === 'ok' && qr)
        ? [h('button', { key: 'done', type: 'button', className: 'bl-btn primary', onClick: close }, '完成')]
        : [
          h('button', { key: 'refresh', type: 'button', className: 'bl-btn', disabled: starting, onClick: startLogin }, starting ? '生成中…' : '刷新二维码'),
          h('button', { key: 'close', type: 'button', className: 'bl-btn', onClick: close }, '关闭'),
        ]

      return h(Modal, { title: 'B 站扫码登录', onClose: close, width: 430, footer: footer }, body)
    }

    // =====================================================================
    // 历史 / 收藏 页签 + 转发到会话
    // =====================================================================
    // 外链封面的缩略图：空 URL 或加载失败（onError）显示「无封面」占位
    function CoverThumb(props) {
      const url = typeof props.url === 'string' ? props.url : ''
      const usable = /^https?:\/\//i.test(url)
      const [failed, setFailed] = useState(false)
      useEffect(() => { setFailed(false) }, [url])
      const show = usable && !failed
      return h('div', { className: 'bl-thumb' },
        show
          ? h('img', { src: url, alt: (props.alt || '视频') + ' 的封面', loading: 'lazy', referrerPolicy: 'no-referrer', draggable: false, onError: () => setFailed(true) })
          : h('div', { className: 'bl-thumb-ph', role: 'img', 'aria-label': '无封面' }, '无封面'))
    }

    // 历史 / 收藏 共用的列表行：封面 + 标题（新窗口打开）+ UP/时长/（观看时间或已失效标签）+「转发」按钮
    function MediaRow(props) {
      const item = props.item || {}
      const bvid = typeof item.bvid === 'string' ? item.bvid : ''
      const title = item.title || bvid || '（无标题）'
      const videoUrl = bvid ? ('https://www.bilibili.com/video/' + bvid) : ''
      const invalid = item.valid === false // 收藏接口的 valid:false = 已失效/无有效 BV，不能转发
      const canOpen = !!bvid
      const canForward = canOpen && !invalid
      const openVideo = (e) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault()
        if (!canOpen) return
        try { window.open(videoUrl, '_blank', 'noopener') } catch (err) { /* 弹窗被浏览器拦截时忽略 */ }
      }
      const viewAtText = props.mode === 'history' ? fmtUnixTime(item.viewAt) : ''
      const forwardTitle = !canOpen ? '没有有效的 BV 号，不能转发' : (invalid ? '已失效视频，不能转发' : '转发到已绑定的会话')
      return h('article', { className: 'bl-row' },
        h(CoverThumb, { url: item.cover, alt: title }),
        h('div', { className: 'bl-row-main' },
          h('h3', { className: 'bl-row-title' },
            canOpen
              ? h('a', { className: 'bl-link', href: videoUrl, target: '_blank', rel: 'noopener noreferrer', title: '在新窗口打开原视频', onClick: openVideo }, title)
              : h('span', null, title)),
          h('div', { className: 'bl-meta' },
            h('span', { title: 'UP 主' }, 'UP：' + (item.author || '未知')),
            h('span', { className: 'bl-dot', 'aria-hidden': 'true' }, '·'),
            h('span', null, '时长 ' + fmtDuration(item.duration)),
            viewAtText
              ? h(React.Fragment, null,
                h('span', { className: 'bl-dot', 'aria-hidden': 'true' }, '·'),
                h('span', { title: '观看时间（本地时间）' }, '观看于 ' + viewAtText))
              : null,
            invalid ? h('span', { className: 'bl-chip invalid', title: '该收藏已失效，不能转发' }, '已失效') : null)),
        h('div', { className: 'bl-row-actions' },
          h('span', { style: { display: 'inline-flex' }, title: forwardTitle },
            h('button', {
              type: 'button',
              className: 'bl-btn',
              disabled: !canForward,
              title: forwardTitle,
              onClick: () => { if (canForward) props.onForward({ bvid: bvid, title: title }) },
            }, '转发'))))
    }

    // 历史页签：进入时自动请求 history；加载更多带 cursor 追加；刷新从第一页重新拉
    function HistoryTab(props) {
      const [items, setItems] = useState([])
      const [cursor, setCursor] = useState(null)
      const [loading, setLoading] = useState(true) // 首次 / 刷新（顶部按钮）请求在途
      const [loadingMore, setLoadingMore] = useState(false)
      const [error, setError] = useState(null)
      const [moreError, setMoreError] = useState(null)
      const seqRef = useRef(0) // 请求序号：只接受最新一次请求的响应
      const firstAcRef = useRef(null) // 首次/刷新请求的 AbortController
      const moreAcRef = useRef(null) // 加载更多请求的 AbortController

      const abortFirst = () => {
        const ac = firstAcRef.current
        if (ac) { firstAcRef.current = null; try { ac.abort() } catch (e) { /* ignore */ } }
      }
      const abortMore = () => {
        const ac = moreAcRef.current
        if (ac) { moreAcRef.current = null; try { ac.abort() } catch (e) { /* ignore */ } }
      }

      const loadFirst = async () => {
        abortFirst(); abortMore()
        const seq = ++seqRef.current
        const ac = new AbortController()
        firstAcRef.current = ac
        setItems([]); setCursor(null); setError(null); setMoreError(null); setLoading(true); setLoadingMore(false)
        let r
        try { r = await postUi('history', {}, ac.signal) } catch (e) { r = { ok: false, error: msgOf(e) } }
        if (firstAcRef.current === ac) firstAcRef.current = null
        if (ac.signal.aborted || seq !== seqRef.current) return
        setLoading(false)
        if (!r.ok) { if (!r.aborted) setError(r.error || '加载观看历史失败'); return }
        const d = r.data || {}
        setItems(Array.isArray(d.items) ? d.items : [])
        setCursor(d.cursor && typeof d.cursor === 'object' ? d.cursor : null)
      }

      const loadMore = async () => {
        if (!cursor || loadingMore || loading) return
        abortMore()
        const seq = ++seqRef.current
        const ac = new AbortController()
        moreAcRef.current = ac
        setLoadingMore(true); setMoreError(null)
        let r
        try { r = await postUi('history', { cursor: cursor }, ac.signal) } catch (e) { r = { ok: false, error: msgOf(e) } }
        if (moreAcRef.current === ac) moreAcRef.current = null
        if (ac.signal.aborted || seq !== seqRef.current) return
        setLoadingMore(false)
        if (!r.ok) { if (!r.aborted) setMoreError(r.error || '加载更多失败'); return }
        const d = r.data || {}
        setItems((prev) => prev.concat(Array.isArray(d.items) ? d.items : []))
        setCursor(d.cursor && typeof d.cursor === 'object' ? d.cursor : null)
      }

      // 首次切到本页签自动请求（不传 cursor）
      useEffect(() => { loadFirst() }, [])
      // 卸载 / ctx dispose：作废在途请求
      useDisposal(() => {
        seqRef.current += 1
        abortFirst(); abortMore()
      })

      let content
      if (loading) {
        content = h('div', { className: 'bl-loading' },
          h('span', { className: 'bl-spinner', 'aria-hidden': 'true' }),
          h('span', null, '正在加载观看历史…'))
      } else if (error) {
        content = h('div', { className: 'bl-errbox', role: 'alert' },
          h('div', { className: 'bl-errbox-title' }, '加载观看历史失败'),
          h('div', { className: 'bl-errbox-text' }, error),
          h('button', { type: 'button', className: 'bl-btn primary', onClick: loadFirst }, '重试'))
      } else if (items.length === 0) {
        content = h('div', { className: 'bl-empty' },
          h('div', { className: 'bl-empty-title' }, '暂无观看历史'),
          h('div', { className: 'bl-empty-sub' }, '用当前登录的 B 站账号看过视频后，这里会显示最近观看过的视频。'))
      } else {
        content = h(React.Fragment, null,
          h('div', { className: 'bl-list' }, items.map((it, i) => h(MediaRow, {
            key: ((it && it.bvid) || 'h') + '-' + i,
            item: it || {},
            mode: 'history',
            onForward: props.onForward,
          }))),
          h('div', { className: 'bl-more' },
            moreError ? h('div', { className: 'bl-err-text', role: 'alert', style: { textAlign: 'center', marginTop: 0 } }, '加载更多失败：' + moreError) : null,
            cursor ? h('button', { type: 'button', className: 'bl-btn', disabled: loadingMore, onClick: loadMore }, loadingMore ? '加载中…' : (moreError ? '重试加载更多' : '加载更多')) : null))
      }

      return h('div', { className: 'bl-history' },
        h('div', { className: 'bl-pane-head' },
          h('div', { className: 'bl-pane-title' }, '观看历史',
            (!loading && !error && items.length > 0) ? h('span', { className: 'bl-pane-count' }, '已加载 ' + items.length + ' 条') : null),
          h('button', { type: 'button', className: 'bl-btn', disabled: loading, title: '重新从第一页加载观看历史（重置列表与翻页游标）', onClick: loadFirst }, loading ? '刷新中…' : '刷新')),
        content)
    }

    // 收藏页签：进入时取收藏夹列表，默认加载第一个；切夹重置 page=1；旧夹的过期响应丢弃
    function FavoritesTab(props) {
      const [folders, setFolders] = useState([])
      const [foldersLoading, setFoldersLoading] = useState(true)
      const [foldersError, setFoldersError] = useState(null)
      const [selectedId, setSelectedId] = useState(null)
      const [items, setItems] = useState([])
      const [page, setPage] = useState(0)
      const [hasMore, setHasMore] = useState(false)
      const [total, setTotal] = useState(0)
      const [itemsLoading, setItemsLoading] = useState(false) // 当前收藏夹第 1 页在途（含切夹）
      const [itemsError, setItemsError] = useState(null)
      const [loadingMore, setLoadingMore] = useState(false)
      const [moreError, setMoreError] = useState(null)
      const foldersSeqRef = useRef(0)
      const itemsSeqRef = useRef(0)
      const foldersAcRef = useRef(null)
      const itemsAcRef = useRef(null)
      const moreAcRef = useRef(null)

      const abortFolders = () => {
        const ac = foldersAcRef.current
        if (ac) { foldersAcRef.current = null; try { ac.abort() } catch (e) { /* ignore */ } }
      }
      const abortItems = () => {
        const ac = itemsAcRef.current
        if (ac) { itemsAcRef.current = null; try { ac.abort() } catch (e) { /* ignore */ } }
      }
      const abortMore = () => {
        const ac = moreAcRef.current
        if (ac) { moreAcRef.current = null; try { ac.abort() } catch (e) { /* ignore */ } }
      }

      // 加载某个收藏夹的第 1 页（切夹 / 首次 / 重试共用）：中止旧夹的列表与加载更多请求并递增序号
      const loadFolderItems = async (folder) => {
        if (!folder) return
        const mediaId = Number(folder.id)
        abortItems(); abortMore()
        const seq = ++itemsSeqRef.current
        const ac = new AbortController()
        itemsAcRef.current = ac
        setItems([]); setPage(0); setHasMore(false); setTotal(0); setItemsError(null); setMoreError(null)
        setItemsLoading(true); setLoadingMore(false)
        let r
        try { r = await postUi('favorite_items', { mediaId: mediaId, page: 1 }, ac.signal) } catch (e) { r = { ok: false, error: msgOf(e) } }
        if (itemsAcRef.current === ac) itemsAcRef.current = null
        if (ac.signal.aborted || seq !== itemsSeqRef.current) return // 旧收藏夹的响应：丢弃
        setItemsLoading(false)
        if (!r.ok) { if (!r.aborted) setItemsError(r.error || '加载收藏内容失败'); return }
        const d = r.data || {}
        setItems(Array.isArray(d.items) ? d.items : [])
        setPage(Number(d.page) || 1)
        setHasMore(!!d.hasMore)
        setTotal(Number.isFinite(Number(d.total)) ? Number(d.total) : 0)
      }

      // 加载更多：带当前 mediaId 与 page+1，成功后追加；切夹后旧响应因序号不符被丢弃
      const loadMore = async () => {
        const folder = folders.find((f) => String(f && f.id) === String(selectedId))
        if (!folder || loadingMore || itemsLoading || !hasMore) return
        const mediaId = Number(folder.id)
        const nextPage = page + 1
        abortMore()
        const seq = ++itemsSeqRef.current
        const ac = new AbortController()
        moreAcRef.current = ac
        setLoadingMore(true); setMoreError(null)
        let r
        try { r = await postUi('favorite_items', { mediaId: mediaId, page: nextPage }, ac.signal) } catch (e) { r = { ok: false, error: msgOf(e) } }
        if (moreAcRef.current === ac) moreAcRef.current = null
        if (ac.signal.aborted || seq !== itemsSeqRef.current) return
        setLoadingMore(false)
        if (!r.ok) { if (!r.aborted) setMoreError(r.error || '加载更多失败'); return }
        const d = r.data || {}
        setItems((prev) => prev.concat(Array.isArray(d.items) ? d.items : []))
        setPage(Number(d.page) || nextPage)
        setHasMore(!!d.hasMore)
        if (Number.isFinite(Number(d.total))) setTotal(Number(d.total))
      }

      // 取收藏夹列表（首次进入 / 失败重试）；成功后默认选第一个并加载它的第 1 页
      const loadFolders = async () => {
        abortFolders(); abortItems(); abortMore()
        const seq = ++foldersSeqRef.current
        itemsSeqRef.current += 1 // 作废旧收藏夹任何在途的列表响应
        const ac = new AbortController()
        foldersAcRef.current = ac
        setFoldersLoading(true); setFoldersError(null)
        setFolders([]); setSelectedId(null)
        setItems([]); setPage(0); setHasMore(false); setTotal(0); setItemsError(null); setMoreError(null)
        setItemsLoading(false); setLoadingMore(false)
        let r
        try { r = await postUi('favorites', {}, ac.signal) } catch (e) { r = { ok: false, error: msgOf(e) } }
        if (foldersAcRef.current === ac) foldersAcRef.current = null
        if (ac.signal.aborted || seq !== foldersSeqRef.current) return
        setFoldersLoading(false)
        if (!r.ok) { if (!r.aborted) setFoldersError(r.error || '加载收藏夹失败'); return }
        const d = r.data || {}
        const list = (Array.isArray(d.folders) ? d.folders : []).filter((f) => f && f.id != null)
        setFolders(list)
        if (!list.length) return
        setSelectedId(list[0].id)
        loadFolderItems(list[0])
      }

      const onFolderChange = (e) => {
        const val = e && e.target ? String(e.target.value || '') : ''
        const folder = folders.find((f) => String(f && f.id) === val)
        if (!folder) return
        if (String(selectedId) === String(folder.id)) return
        setSelectedId(folder.id) // 切夹：重置列表/page 由 loadFolderItems 负责
        loadFolderItems(folder)
      }

      // 首次进入自动请求收藏夹列表
      useEffect(() => { loadFolders() }, [])
      useDisposal(() => {
        foldersSeqRef.current += 1
        itemsSeqRef.current += 1
        abortFolders(); abortItems(); abortMore()
      })

      const selectedFolder = folders.find((f) => String(f && f.id) === String(selectedId)) || null
      let content
      if (foldersLoading) {
        content = h('div', { className: 'bl-loading' },
          h('span', { className: 'bl-spinner', 'aria-hidden': 'true' }),
          h('span', null, '正在加载收藏夹…'))
      } else if (foldersError) {
        content = h('div', { className: 'bl-errbox', role: 'alert' },
          h('div', { className: 'bl-errbox-title' }, '加载收藏夹失败'),
          h('div', { className: 'bl-errbox-text' }, foldersError),
          h('button', { type: 'button', className: 'bl-btn primary', onClick: loadFolders }, '重试'))
      } else if (!folders.length) {
        content = h('div', { className: 'bl-empty' },
          h('div', { className: 'bl-empty-title' }, '还没有收藏夹'),
          h('div', { className: 'bl-empty-sub' }, '当前 B 站账号里没有可用的收藏夹。'))
      } else {
        const head = h('div', { className: 'bl-fav-head' },
          h('label', { className: 'bl-filter-label', htmlFor: 'bl-fav-select' }, '收藏夹'),
          h('select', {
            id: 'bl-fav-select',
            className: 'bl-select bl-filter-select',
            'aria-label': '选择收藏夹',
            value: selectedId === null ? '' : String(selectedId),
            onChange: onFolderChange,
          }, folders.map((f, i) => h('option', { key: String(f.id) + '-' + i, value: String(f.id), title: String(f.id) },
            (f.title || '未命名收藏夹') + '（' + (Number.isFinite(Number(f.count)) ? Number(f.count) : 0) + '）'))),
          (!itemsLoading && !itemsError && selectedFolder)
            ? h('span', { className: 'bl-fav-count' }, '共 ' + total + ' 条 · 已显示 ' + items.length + ' 条')
            : null)

        let listArea
        if (itemsLoading) {
          listArea = h('div', { className: 'bl-loading' },
            h('span', { className: 'bl-spinner', 'aria-hidden': 'true' }),
            h('span', null, '正在加载收藏内容…'))
        } else if (itemsError) {
          listArea = h('div', { className: 'bl-errbox', role: 'alert' },
            h('div', { className: 'bl-errbox-title' }, '加载收藏内容失败'),
            h('div', { className: 'bl-errbox-text' }, itemsError),
            h('button', { type: 'button', className: 'bl-btn primary', onClick: () => loadFolderItems(selectedFolder) }, '重试'))
        } else if (items.length === 0) {
          listArea = h('div', { className: 'bl-empty' },
            h('div', { className: 'bl-empty-title' }, '这个收藏夹里还没有视频'),
            h('div', { className: 'bl-empty-sub' }, '换一个收藏夹看看，或在 B 站里收藏视频后再回来。'))
        } else {
          listArea = h(React.Fragment, null,
            h('div', { className: 'bl-list' }, items.map((it, i) => h(MediaRow, {
              key: ((it && it.bvid) || 'f') + '-' + i,
              item: it || {},
              mode: 'favorites',
              onForward: props.onForward,
            }))),
            h('div', { className: 'bl-more' },
              moreError ? h('div', { className: 'bl-err-text', role: 'alert', style: { textAlign: 'center', marginTop: 0 } }, '加载更多失败：' + moreError) : null,
              hasMore ? h('button', { type: 'button', className: 'bl-btn', disabled: loadingMore, onClick: loadMore }, loadingMore ? '加载中…' : (moreError ? '重试加载更多' : '加载更多')) : null))
        }
        content = h(React.Fragment, null, head, listArea)
      }

      return h('div', { className: 'bl-favorites' }, content)
    }

    // 转发弹窗：历史 / 收藏共用。选项来自 App 当前 snapshot 的 boundSessions；成功后由上层关闭并提示
    function ForwardModal(props) {
      const item = props.item || {}
      const boundSessions = Array.isArray(props.boundSessions) ? props.boundSessions : []
      const bvid = String(item.bvid || '')
      const title = item.title || bvid || '（无标题）'
      const [target, setTarget] = useState(boundSessions.length === 1 ? boundSessions[0].sessionId : '')
      const [sending, setSending] = useState(false)
      const [sendError, setSendError] = useState(null)
      const sendingRef = useRef(false)
      const mountedRef = useRef(true)
      const acRef = useRef(null)
      const onCloseRef = useRef(props.onClose)
      onCloseRef.current = props.onClose
      const boundKey = boundSessions.map((b) => b.sessionId).join('\u0001')

      useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])

      // 可转发会话随 snapshot 更新：当前选择失效时重置；恰好只绑定 1 个会话时默认选它
      useEffect(() => {
        setTarget((cur) => {
          if (cur && boundSessions.some((b) => b.sessionId === cur)) return cur
          return boundSessions.length === 1 ? boundSessions[0].sessionId : ''
        })
      }, [boundKey])

      // 卸载 / ctx dispose：中止在途的转发请求
      useDisposal(() => {
        const ac = acRef.current
        if (ac) { acRef.current = null; try { ac.abort() } catch (e) { /* ignore */ } }
      })

      const previewText = forwardTextOf(bvid) // 预览先用本地拼的精确文本（与宿主构造一致）
      const targetValid = boundSessions.some((b) => b.sessionId === target)
      const canSend = !!bvid && !!target && targetValid && !sending
      const noTargets = boundSessions.length === 0

      const send = async () => {
        if (!canSend || sendingRef.current) return
        sendingRef.current = true
        setSending(true); setSendError(null)
        const ac = new AbortController()
        acRef.current = ac
        let r
        try { r = await postUi('forward', { bvid: bvid, sessionId: target }, ac.signal) } catch (e) { r = { ok: false, error: msgOf(e) } }
        if (acRef.current === ac) acRef.current = null
        sendingRef.current = false
        if (ac.signal.aborted || !mountedRef.current) return
        setSending(false)
        if (!r.ok) { if (!r.aborted) setSendError(r.error || '转发失败'); return }
        const d = r.data || {}
        const hit = boundSessions.find((b) => b.sessionId === target)
        const sessionTitle = d.sessionTitle || (hit && hit.title) || shortSid(target) || '所选会话'
        if (typeof props.onForwarded === 'function') {
          props.onForwarded({ bvid: bvid, sessionId: target, sessionTitle: sessionTitle, text: typeof d.text === 'string' ? d.text : previewText })
        }
      }
      const close = () => {
        if (sendingRef.current || sending) return
        const fn = onCloseRef.current
        if (fn) fn()
      }

      return h(Modal, {
        title: '转发视频到会话',
        onClose: sending ? null : close,
        width: 560,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'bl-btn', disabled: sending, onClick: close }, '取消'),
          h('button', { key: 'send', type: 'button', className: 'bl-btn primary', disabled: !canSend, onClick: send }, sending ? '发送中…' : '发送'),
        ],
      },
        h('div', { className: 'bl-fwd-label', style: { marginTop: 0 } }, '要转发的视频'),
        h('div', { className: 'bl-fwd-video' }, title),
        h('div', { className: 'bl-hint bl-mono', style: { marginTop: 3 } }, bvid),
        h('label', { className: 'bl-fwd-label', htmlFor: 'bl-forward-target' }, '转发给：'),
        h('select', {
          id: 'bl-forward-target',
          className: 'bl-select bl-fwd-select',
          value: target,
          disabled: noTargets || sending,
          onChange: (e) => { if (sending) return; setTarget(e && e.target ? String(e.target.value || '') : '') },
        },
          h('option', { value: '' }, '请选择要转发的会话'),
          boundSessions.map((b) => h('option', { key: b.sessionId, value: b.sessionId, title: b.sessionId }, b.title || shortSid(b.sessionId) || '未命名会话'))),
        noTargets ? h('div', { className: 'bl-fwd-note', role: 'note' },
          h('div', null, '还没有绑定任何会话。请先到「设置」勾选要接收视频的会话（只有被勾选的会话才能使用 dsh-bili-lite 工具接收转发）。'),
          typeof props.onGoSettings === 'function'
            ? h('button', { type: 'button', className: 'bl-btn small', style: { marginTop: 7 }, onClick: props.onGoSettings }, '去「设置」勾选会话')
            : null) : null,
        h('div', { className: 'bl-fwd-label' }, '消息预览'),
        h('div', { className: 'bl-preview' }, previewText),
        sendError ? h('div', { className: 'bl-err-text', role: 'alert' }, '转发失败：' + sendError) : null)
    }

    // =====================================================================
    // 主面板 App：数据加载 / 5 秒轮询 / 简报与登录弹窗都挂在这一层
    // =====================================================================
    function App() {
      const [tab, setTab] = useState('videos')
      const [snap, setSnap] = useState(null)
      const [loadError, setLoadError] = useState(null)
      const [refreshing, setRefreshing] = useState(false)
      const [lastSync, setLastSync] = useState(null)
      const [notice, setNotice] = useState(null) // { tone:'error'|'success'|'info', text, id }
      const [modal, setModal] = useState(null) // null | { type:'brief', ... } | { type:'login' } | { type:'forward', id, item }
      const [briefKey, setBriefKey] = useState(null) // 正在读取简报的条目键（sessionId + bvid，同一 BV 可属于多个会话）
      const [videoFilter, setVideoFilter] = useState(ALL_SESSIONS) // 视频页的会话筛选；默认「全部会话」
      const [loginNonce, setLoginNonce] = useState(0) // 每次扫码登录成功递增：即使新旧账号都还在 pending，也让设置页开启新一轮自动补查

      const liveRef = useRef(false)
      const inflightRef = useRef(null) // 快照请求的 AbortController；非空表示已有请求在途
      const pendingRefreshRef = useRef(false) // 在途请求结束后是否需要补拉一次
      const loadRef = useRef(null)
      const briefAcRef = useRef(null)
      const noticeIdRef = useRef(0)
      const authGenRef = useRef(0) // 登录态本地修正代次（logout / login_status / 扫码成功），防止旧快照覆盖新的登录态
      const frameGenRef = useRef(0) // 取帧设置本地修正代次（set_frame_prefs 保存成功），防止旧的快照响应覆盖刚保存的设置
      const watchGenRef = useRef(0) // 看片设置本地修正代次（set_watch_prefs 保存成功），防止旧的快照响应覆盖刚保存的设置
      const briefGenRef = useRef(0) // 简报格式预设本地修正代次（set_brief_presets 保存成功），防止旧的快照响应覆盖刚保存的预设
      const modalSeqRef = useRef(0) // 每次打开「转发」弹窗递增：作为 key 保证换一个视频转发时弹窗状态重置

      // ---- 页面级提示条（错误常驻，成功/信息 4.5 秒后自动收起）----
      const notify = useCallback((tone, text) => {
        noticeIdRef.current += 1
        setNotice({ tone: tone || 'info', text: String(text == null ? '' : text), id: noticeIdRef.current })
      }, [])

      // ---- 立即把登录态修正写入当前 snapshot（只改 loggedIn / account / accountPending 三字段）----
      // 用于：退出登录成功、login_status 结果、扫码登录成功。之后 5 秒轮询仍会用宿主快照重新校准。
      const applyAuthPatch = useCallback((patch) => {
        if (!patch) return
        authGenRef.current += 1
        setSnap((prev) => (prev ? Object.assign({}, prev, patch) : prev))
      }, [])

      // ---- 立即把取帧数量写入当前 snapshot（只改 framePrefs 字段，先规范化兜底）----
      // 用于：设置页保存成功后立即回显；之后 5 秒轮询 / 主动刷新仍会用宿主快照重新校准。
      const applyFramePrefsPatch = useCallback((prefs) => {
        if (!prefs) return
        frameGenRef.current += 1
        const next = normalizeFramePrefs(prefs)
        setSnap((prev) => (prev ? Object.assign({}, prev, { framePrefs: next }) : prev))
      }, [])

      // ---- 立即把自适应看片设置写入当前 snapshot（只改 watchPrefs 字段，先规范化兜底）----
      // 用于：设置页保存成功后立即回显；之后 5 秒轮询 / 主动刷新仍会用宿主快照重新校准。
      const applyWatchPrefsPatch = useCallback((prefs) => {
        if (!prefs) return
        watchGenRef.current += 1
        const next = normalizeWatchPrefs(prefs)
        setSnap((prev) => (prev ? Object.assign({}, prev, { watchPrefs: next }) : prev))
      }, [])

      // ---- 立即把简报格式预设写入当前 snapshot（只改 briefPresets 字段，先规范化兜底）----
      // 用于：设置页保存成功后立即回显；之后 5 秒轮询 / 主动刷新仍会用宿主快照重新校准。
      const applyBriefPresetsPatch = useCallback((presets) => {
        if (!Array.isArray(presets)) return
        briefGenRef.current += 1
        const next = normalizeBriefPresets(presets)
        setSnap((prev) => (prev ? Object.assign({}, prev, { briefPresets: next }) : prev))
      }, [])

      // ---- 拉取 snapshot：同一时刻只允许一个请求；期间有人要求刷新则结束后补拉一次 ----
      const loadSnapshot = useCallback(async () => {
        if (inflightRef.current) { pendingRefreshRef.current = true; return false }
        const ac = new AbortController()
        const authGenAtStart = authGenRef.current
        const frameGenAtStart = frameGenRef.current
        const watchGenAtStart = watchGenRef.current
        const briefGenAtStart = briefGenRef.current
        inflightRef.current = ac
        if (liveRef.current) setRefreshing(true)
        let ok = false
        try {
          const r = await postUi('snapshot', {}, ac.signal)
          // 过期 / 被取消的响应直接丢弃
          if (ac.signal.aborted || inflightRef.current !== ac) return false
          if (r.ok) {
            // 成功：整体替换为宿主返回的 snapshot（列表、绑定、登录状态都以它为准）
            setSnap((prev) => {
              const authStale = !!prev && authGenAtStart !== authGenRef.current
              const frameStale = !!prev && frameGenAtStart !== frameGenRef.current
              const watchStale = !!prev && watchGenAtStart !== watchGenRef.current
              const briefStale = !!prev && briefGenAtStart !== briefGenRef.current
              if (authStale || frameStale || watchStale || briefStale) {
                // 请求发出后本地又修正过登录态（退出 / 检查 / 扫码成功）或取帧 / 看片 / 简报预设（保存成功）：
                // 这份快照里对应字段可能还是旧的，保留本地修正；其余字段照常更新
                const next = Object.assign({}, r.data)
                if (authStale) {
                  next.loggedIn = prev.loggedIn
                  next.account = prev.account
                  next.accountPending = prev.accountPending
                }
                if (frameStale) next.framePrefs = normalizeFramePrefs(prev.framePrefs)
                if (watchStale) next.watchPrefs = normalizeWatchPrefs(prev.watchPrefs)
                if (briefStale) next.briefPresets = normalizeBriefPresets(prev.briefPresets)
                return next
              }
              return r.data
            })
            setLoadError(null)
            setLastSync(Date.now())
            ok = true
          } else if (!r.aborted) {
            // 失败：保留旧 snap（若已有数据），只记录错误给页面展示
            setLoadError(r.error || '快照加载失败')
          }
        } catch (e) {
          if (!ac.signal.aborted && inflightRef.current === ac) setLoadError('快照加载失败：' + msgOf(e))
        } finally {
          if (inflightRef.current === ac) {
            inflightRef.current = null
            if (liveRef.current) setRefreshing(false)
          }
          // 请求期间有人要求刷新（例如绑定成功后的重新拉取）→ 立即补一次
          if (!ac.signal.aborted && pendingRefreshRef.current && liveRef.current) {
            pendingRefreshRef.current = false
            const again = loadRef.current
            if (again) again()
          }
        }
        return ok
      }, [])
      loadRef.current = loadSnapshot

      // ---- 首次加载 + 每 5 秒自动同步；页面隐藏时跳过；卸载 / ctx dispose 时清理 ----
      useEffect(() => {
        liveRef.current = true
        let stopped = false
        const tick = () => {
          if (stopped) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          const fn = loadRef.current
          if (fn) fn()
        }
        const onVisibility = () => {
          if (stopped) return
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') tick()
        }
        tick()
        const timer = setInterval(tick, SNAPSHOT_POLL_MS)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        const dispose = () => {
          if (stopped) return
          stopped = true
          liveRef.current = false
          pendingRefreshRef.current = false
          clearInterval(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          const ac = inflightRef.current
          if (ac) {
            inflightRef.current = null
            try { ac.abort() } catch (e) { /* ignore */ }
          }
        }
        const unregister = addDisposer(dispose)
        return () => { unregister(); dispose() }
      }, [])

      // 卸载 / ctx dispose 时取消未完成的简报读取
      useDisposal(() => {
        const ac = briefAcRef.current
        if (ac) { briefAcRef.current = null; try { ac.abort() } catch (e) { /* ignore */ } }
      })

      // 非错误提示 4.5 秒后自动收起
      useEffect(() => {
        if (!notice || notice.tone === 'error') return undefined
        const timer = setTimeout(() => {
          setNotice((cur) => (cur && cur.id === notice.id ? null : cur))
        }, 4500)
        return () => clearTimeout(timer)
      }, [notice])

      const handleRefresh = useCallback(() => {
        const fn = loadRef.current
        if (fn) return fn()
        return Promise.resolve(false)
      }, [])

      // ---- 简报：读取成功后弹出页内弹窗；同一时刻只允许一个读取请求 ----
      const openBrief = useCallback(async (item) => {
        if (!item || !item.bvid || briefAcRef.current) return
        const ac = new AbortController()
        briefAcRef.current = ac
        const sid = String(item.sessionId || '')
        const sessionName = sessionDisplayTitle(sid, item.sessionTitle)
        setBriefKey(briefKeyOf(item))
        let r
        try { r = await postUi('read_brief', { bvid: item.bvid, sessionId: sid }, ac.signal) }
        catch (e) { r = { ok: false, error: msgOf(e) } }
        if (briefAcRef.current === ac) briefAcRef.current = null
        if (ac.signal.aborted) return
        setBriefKey(null)
        if (!r.ok) {
          if (!r.aborted) notify('error', '读取会话《' + sessionName + '》里《' + (item.title || item.bvid) + '》的简报失败：' + (r.error || '未知错误'))
          return
        }
        const d = r.data || {}
        setModal({
          type: 'brief',
          bvid: item.bvid,
          sessionId: sid,
          sessionTitle: sessionName,
          title: item.title || item.bvid,
          markdown: typeof d.markdown === 'string' ? d.markdown : '',
        })
      }, [notify])

      // 扫码登录成功后的回调：先用 login_poll 返回的 username/uid 立即更新显示，再刷新 snapshot；弹窗自己停留片刻后关闭
      const handleLoggedIn = useCallback((info) => {
        const rawName = info && typeof info.username === 'string' ? info.username.trim() : ''
        const rawUid = info && (typeof info.uid === 'string' || typeof info.uid === 'number') ? String(info.uid).trim() : ''
        applyAuthPatch({ loggedIn: true, account: rawName ? { username: rawName, uid: rawUid } : null, accountPending: !rawName })
        setLoginNonce((n) => n + 1)
        notify('success', 'B 站登录成功，凭证已保存')
        const fn = loadRef.current
        if (fn) fn()
      }, [notify, applyAuthPatch])

      // 打开「转发到会话」弹窗：选项用 App 当前 snapshot 的最新 boundSessions（用户可能刚在设置页改过绑定，顺手拉一次最新快照）
      const openForward = useCallback((item) => {
        if (!item || !item.bvid) return
        modalSeqRef.current += 1
        setModal({ type: 'forward', id: modalSeqRef.current, item: { bvid: String(item.bvid), title: item.title || '' } })
        const fn = loadRef.current
        if (fn) fn()
      }, [])

      // 转发成功：关闭弹窗 + 页面顶部成功提示（不清空、不刷新历史 / 收藏列表）
      const handleForwarded = useCallback((info) => {
        setModal((cur) => (cur && cur.type === 'forward' ? null : cur))
        const name = (info && info.sessionTitle) || '所选会话'
        notify('success', '已转发给《' + name + '》')
      }, [notify])

      const boundSessions = asBoundSessions(snap)
      const groups = snap && Array.isArray(snap.groups) ? snap.groups : []
      const archiveSessions = collectArchiveSessions(groups)
      const total = groups.reduce((n, g) => n + (g && Array.isArray(g.items) ? g.items.length : 0), 0)
      const archiveSessionsKey = archiveSessions.map((s) => s.sessionId).join('\u0001')
      // 顶部小圆点：未选任何会话 = 灰；全部已挂载 = 绿；有已选但尚未生效的 = 黄
      const mountDot = (!snap || boundSessions.length === 0)
        ? 'bl-dot-off'
        : (boundSessions.every((b) => b.attached) ? 'bl-dot-on' : 'bl-dot-warn')
      const syncPill = snap
        ? (loadError ? { tone: 'warn', text: '同步失败' } : { tone: 'ok', text: '已同步' })
        : (loadError ? { tone: 'err', text: '加载失败' } : { tone: '', text: '加载中…' })

      // 正在筛选的会话在归档里已经没有条目（例如最后一条被删了）→ 自动回到「全部会话」
      useEffect(() => {
        setVideoFilter((cur) => (cur === ALL_SESSIONS || archiveSessions.some((s) => s.sessionId === cur) ? cur : ALL_SESSIONS))
      }, [archiveSessionsKey])

      const header = h('div', { className: 'bl-head' },
        h('div', { className: 'bl-head-main' },
          h('div', { className: 'bl-brand' },
            h('span', { className: 'bl-logo' }, h(IconBili, { size: 24 })),
            h('h1', { className: 'bl-h1' }, '轻量看B站'),
            h('span', { className: 'bl-tag' }, 'dsh-bili-lite')),
          h('div', { className: 'bl-sub' },
            h('span', { className: mountDot, 'aria-hidden': 'true' }),
            h('span', { title: snap ? mountDetail(boundSessions) : undefined }, snap ? ('工具挂载：' + mountSummary(boundSessions)) : '工具挂载：加载中…'))),
        h('div', { className: 'bl-head-actions' },
          h('span', { className: 'bl-pill ' + syncPill.tone, title: lastSync ? ('最近同步：' + fmtDateTimeShort(new Date(lastSync))) : '尚未同步' }, syncPill.text),
          h('button', { type: 'button', className: 'bl-btn', disabled: refreshing, title: '立即同步归档列表（页面也会每 5 秒自动同步）', onClick: handleRefresh }, refreshing ? '刷新中…' : '刷新')))

      const tabs = h('div', { className: 'bl-tabs', role: 'tablist', 'aria-label': 'dsh-bili-lite 页面切换' },
        [{ id: 'videos', label: '视频' }, { id: 'history', label: '历史' }, { id: 'favorites', label: '收藏' }, { id: 'settings', label: '设置' }].map((t) =>
          h('button', {
            key: t.id,
            type: 'button',
            role: 'tab',
            'aria-selected': tab === t.id,
            className: 'bl-tab' + (tab === t.id ? ' on' : ''),
            onClick: () => setTab(t.id),
          }, t.label, t.id === 'videos' && snap ? h('span', { className: 'bl-count' }, String(total)) : null)))

      let body
      if (!snap) {
        body = h(SnapshotState, { error: loadError, refreshing: refreshing, onRetry: handleRefresh })
      } else if (tab === 'videos') {
        body = h(VideosTab, {
          snap: snap,
          briefKey: briefKey,
          sessionFilter: videoFilter,
          onSessionFilter: setVideoFilter,
          onRefresh: handleRefresh,
          onOpenBrief: openBrief,
          onNotice: notify,
          onGoSettings: () => setTab('settings'),
        })
      } else if (tab === 'history') {
        body = h(HistoryTab, { onForward: openForward })
      } else if (tab === 'favorites') {
        body = h(FavoritesTab, { onForward: openForward })
      } else {
        body = h(SettingsTab, {
          snap: snap,
          onRefresh: handleRefresh,
          onNotice: notify,
          onOpenLogin: () => setModal({ type: 'login' }),
          onAuthPatch: applyAuthPatch,
          onFramePrefsPatch: applyFramePrefsPatch,
          onWatchPrefsPatch: applyWatchPrefsPatch,
          onBriefPresetsPatch: applyBriefPresetsPatch,
          loginNonce: loginNonce,
        })
      }

      return h('div', { className: 'bl-root' },
        h('style', null, CSS),
        h('div', { className: 'bl-inner' },
          header,
          tabs,
          notice ? h('div', { className: 'bl-banner ' + notice.tone, role: notice.tone === 'error' ? 'alert' : 'status' },
            h('div', { className: 'bl-banner-main' }, h('span', null, (notice.tone === 'error' ? '⚠ ' : '') + notice.text)),
            h('button', { type: 'button', className: 'bl-banner-x', 'aria-label': '关闭提示', title: '关闭提示', onClick: () => setNotice(null) }, '✕')) : null,
          snap && loadError ? h('div', { className: 'bl-banner warn', role: 'alert' },
            h('div', { className: 'bl-banner-main' }, h('span', null, '同步失败（当前显示的是上次成功同步的数据）：' + loadError)),
            h('button', { type: 'button', className: 'bl-btn small', disabled: refreshing, onClick: handleRefresh }, refreshing ? '重试中…' : '重试')) : null,
          body),
        modal && modal.type === 'brief' ? h(BriefModal, { data: modal, onClose: () => setModal(null) }) : null,
        modal && modal.type === 'login' ? h(QrLoginModal, { onClose: () => setModal(null), onLoggedIn: handleLoggedIn }) : null,
        modal && modal.type === 'forward' ? h(ForwardModal, {
          key: modal.id,
          item: modal.item,
          boundSessions: boundSessions,
          onClose: () => setModal(null),
          onForwarded: handleForwarded,
          onGoSettings: () => { setModal(null); setTab('settings') },
        }) : null)
    }

    // =====================================================================
    // 样式：全部在组件内注入；颜色只用 DSH 主题 tokens（--dsw-alias-*）
    // =====================================================================
    const CSS = [
      // ---- 页面骨架 ----
      '.bl-root{height:100%;overflow:auto;box-sizing:border-box;padding:24px 30px 56px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13.5px;line-height:1.55}',
      '.bl-root *,.bl-root *::before,.bl-root *::after{box-sizing:border-box}',
      '.bl-inner{max-width:1040px;margin:0 auto}',
      '.bl-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap}',
      '.bl-head-main{min-width:0}',
      '.bl-brand{display:flex;align-items:center;gap:9px;flex-wrap:wrap}',
      '.bl-logo{display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-brand-primary)}',
      '.bl-h1{margin:0;font-size:22px;font-weight:650;letter-spacing:.2px;line-height:1.3}',
      '.bl-tag{display:inline-block;font-size:11px;padding:1px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;color:var(--dsw-alias-label-secondary);line-height:1.7;white-space:nowrap}',
      '.bl-sub{margin-top:7px;color:var(--dsw-alias-label-secondary);font-size:12.5px;display:flex;align-items:center;gap:7px;flex-wrap:wrap;line-height:1.6}',
      '.bl-dot-on{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary);flex:0 0 auto}',
      '.bl-dot-warn{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-warn-primary);flex:0 0 auto}',
      '.bl-dot-off{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:0 0 auto}',
      '.bl-head-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      // ---- 页签 ----
      '.bl-tabs{position:sticky;top:0;z-index:30;display:flex;gap:2px;border-bottom:1px solid var(--dsw-alias-border-l1);margin:16px 0;background:var(--dsw-alias-bg-base)}',
      '.bl-tab{appearance:none;background:none;border:none;border-bottom:2px solid transparent;padding:9px 14px;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:13.5px;margin-bottom:-1px;display:inline-flex;align-items:center;gap:6px}',
      '.bl-tab:hover{color:var(--dsw-alias-label-primary)}',
      '.bl-tab.on{color:var(--dsw-alias-brand-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}',
      '.bl-count{display:inline-block;min-width:18px;padding:0 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500;line-height:18px;text-align:center}',
      '.bl-tab:focus-visible,.bl-btn:focus-visible,.bl-icon-btn:focus-visible,.bl-link:focus-visible,.bl-select:focus-visible,.bl-close-btn:focus-visible,.bl-banner-x:focus-visible,.bl-checkbox:focus-visible,.bl-dd-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      // ---- 按钮 / 标签 ----
      '.bl-btn{appearance:none;cursor:pointer;font:inherit;font-size:12.5px;border-radius:7px;padding:5px 12px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);white-space:nowrap;line-height:1.5}',
      '.bl-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-1)}',
      '.bl-btn:disabled{opacity:.45;cursor:not-allowed}',
      '.bl-btn.primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff;font-weight:600}',
      '.bl-btn.primary:hover:not(:disabled){background:var(--dsw-alias-brand-primary);opacity:.9}',
      '.bl-btn.danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      '.bl-btn.small{padding:3px 9px;font-size:12px}',
      '.bl-icon-btn{appearance:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border-radius:7px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);flex:0 0 auto}',
      '.bl-icon-btn.danger{color:var(--dsw-alias-state-error-primary)}',
      '.bl-icon-btn:hover:not(:disabled){border-color:var(--dsw-alias-state-error-primary)}',
      '.bl-icon-btn:disabled{opacity:.45;cursor:not-allowed}',
      '.bl-pill{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;padding:1px 8px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);line-height:1.7;white-space:nowrap;flex:0 0 auto}',
      '.bl-pill.ok{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}',
      '.bl-pill.warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
      '.bl-pill.err{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      '.bl-pill.idle{color:var(--dsw-alias-label-secondary)}',
      '.bl-chip{display:inline-flex;align-items:center;font-size:11px;padding:0 6px;border-radius:5px;line-height:1.75;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.bl-chip.audio{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.bl-chip.session{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2);max-width:100%;white-space:normal;overflow-wrap:anywhere}',
      // ---- 提示条 / 空态 / 错误态 ----
      '.bl-banner{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;font-size:12.5px;margin:0 0 12px;padding:9px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);line-height:1.55}',
      '.bl-banner.error{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      '.bl-banner.warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
      '.bl-banner.success{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}',
      '.bl-banner.info{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}',
      '.bl-banner-main{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;overflow-wrap:anywhere;word-break:break-word}',
      '.bl-banner-x{appearance:none;border:none;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:12px;opacity:.75;padding:0 2px;line-height:1.6;flex:0 0 auto}',
      '.bl-banner-x:hover{opacity:1}',
      '.bl-empty{padding:34px 18px;text-align:center;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1)}',
      '.bl-empty-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary);margin-bottom:6px}',
      '.bl-empty-sub{font-size:12.5px;color:var(--dsw-alias-label-secondary);line-height:1.65;overflow-wrap:anywhere}',
      '.bl-empty-actions{margin-top:14px;display:flex;justify-content:center;gap:8px;flex-wrap:wrap}',
      '.bl-errbox{padding:16px 18px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
      '.bl-errbox-title{font-weight:600;color:var(--dsw-alias-state-error-primary);margin-bottom:5px}',
      '.bl-errbox-text{font-size:12.5px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;margin-bottom:12px;white-space:pre-wrap;line-height:1.65}',
      '.bl-loading{display:flex;align-items:center;justify-content:center;gap:9px;padding:40px 10px;color:var(--dsw-alias-label-secondary);font-size:13px}',
      '.bl-spinner{display:inline-block;width:14px;height:14px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);animation:blspin .8s linear infinite;flex:0 0 auto}',
      '@keyframes blspin{to{transform:rotate(360deg)}}',
      // ---- 归档列表 ----
      '.bl-filter{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 14px}',
      '.bl-filter-label{font-size:12px;color:var(--dsw-alias-label-secondary);font-weight:500;white-space:nowrap}',
      '.bl-filter-select{width:auto;flex:0 1 440px;min-width:190px;max-width:100%;padding:5px 10px;font-size:12.5px}',
      '.bl-filter-count{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.bl-month{margin-bottom:18px}',
      '.bl-month-head{display:flex;align-items:baseline;gap:8px;margin:0 2px 8px}',
      '.bl-month-title{margin:0;font-size:13px;font-weight:650;letter-spacing:.4px;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.bl-month-count{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.bl-list{display:flex;flex-direction:column;gap:10px}',
      '.bl-row{display:flex;flex-wrap:wrap;align-items:flex-start;gap:12px 14px;padding:12px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px}',
      '.bl-row:hover{border-color:var(--dsw-alias-border-l2)}',
      '.bl-thumb{position:relative;flex:0 0 148px;width:148px;aspect-ratio:16/10;border-radius:8px;overflow:hidden;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}',
      '.bl-thumb img{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:cover}',
      '.bl-thumb-ph{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary);font-size:12px;letter-spacing:.5px;background:var(--dsw-alias-bg-layer-2);text-align:center;padding:4px}',
      '.bl-row-main{flex:1 1 260px;min-width:0;display:flex;flex-direction:column;gap:6px}',
      '.bl-row-title{margin:0;font-size:14.5px;font-weight:600;line-height:1.45;overflow-wrap:anywhere;word-break:break-word}',
      '.bl-link{color:inherit;text-decoration:none;cursor:pointer}',
      '.bl-link:hover{color:var(--dsw-alias-brand-primary);text-decoration:underline}',
      '.bl-meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 7px;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.6}',
      '.bl-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px}',
      '.bl-dot{color:var(--dsw-alias-label-secondary);opacity:.7}',
      '.bl-row-actions{flex:0 0 auto;display:flex;flex-direction:column;align-items:stretch;gap:8px}',
      '.bl-row-actions .bl-icon-btn{align-self:center}',
      '.bl-footnote{margin-top:18px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11.5px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;line-height:1.6}',
      // ---- 设置卡片 ----
      '.bl-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:16px 18px;margin-bottom:14px}',
      '.bl-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px}',
      '.bl-card-title{margin:0;font-size:14px;font-weight:600}',
      '.bl-select{width:100%;max-width:560px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:7px 10px;font:inherit;font-size:13.5px;outline:none;cursor:pointer}',
      '.bl-select:focus{border-color:var(--dsw-alias-brand-primary)}',
      '.bl-select:disabled{opacity:.6;cursor:not-allowed}',
      // ---- 取帧数量（数字输入） ----
      '.bl-frame-fields{display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px 16px;margin-top:10px}',
      '.bl-frame-field{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.bl-frame-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}',
      '.bl-num-input{width:104px;max-width:100%;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:7px 10px;font:inherit;font-size:13.5px;line-height:1.5;outline:none}',
      '.bl-num-input:focus{border-color:var(--dsw-alias-brand-primary)}',
      '.bl-num-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.bl-num-input:disabled{opacity:.6;cursor:not-allowed}',
      // ---- 自适应看片（分组数字输入） ----
      '.bl-watch-groups{margin-top:2px}',
      '.bl-watch-group{min-width:0}',
      '.bl-watch-group-title{margin:12px 0 0;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary);line-height:1.6}',
      '.bl-watch-group .bl-frame-fields{margin-top:4px;gap:10px 18px;align-items:flex-start}',
      '.bl-watch-hint{max-width:230px;font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.55;overflow-wrap:anywhere}',
      // ---- 简报格式预设（下拉框选一个；下面只显示当前选中项的编辑区） ----
      '.bl-brief-id{font-weight:500;font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:999px;padding:1px 7px;font-family:var(--dsw-font-mono,ui-monospace,monospace)}',
      '.bl-brief-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}',
      '.bl-brief-select{flex:1 1 220px;width:auto;min-width:170px;max-width:360px}',
      '.bl-brief-bar .bl-btn{flex:0 0 auto;white-space:nowrap}',
      '.bl-brief-modal-backdrop{position:fixed;inset:0;z-index:2000;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(0,0,0,.42)}',
      '.bl-brief-modal{width:min(620px,100%);max-height:calc(100vh - 36px);overflow:auto;padding:16px 18px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 18px 48px rgba(0,0,0,.28)}',
      '.bl-brief-modal-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px}',
      '.bl-brief-modal-title{margin:0;font-size:14px;font-weight:600}',
      '.bl-brief-modal .bl-brief-fields{margin-top:0}',
      '.bl-brief-modal-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-top:14px}',
      '.bl-brief-modal-hint{margin-right:auto;font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.5}',
      '.bl-brief-fields{display:flex;flex-direction:column;gap:8px;margin-top:8px;min-width:0}',
      '.bl-brief-field{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.bl-brief-input{width:100%;max-width:100%}',
      '.bl-brief-textarea{display:block;width:100%;max-width:100%;min-height:96px;resize:vertical;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:7px 10px;font:inherit;font-size:13px;line-height:1.6;outline:none}',
      '.bl-brief-textarea:focus{border-color:var(--dsw-alias-brand-primary)}',
      '.bl-brief-textarea:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.bl-brief-textarea:disabled{opacity:.6;cursor:not-allowed}',
      '.bl-brief-empty{margin-top:10px;padding:18px 14px;text-align:center;border:1px dashed var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:12.5px;line-height:1.7;overflow-wrap:anywhere}',
      '.bl-brief-empty-actions{display:flex;justify-content:center;margin-top:8px}',
      '.bl-brief-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}',
      '.bl-status-line{margin-top:9px;font-size:12.5px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;line-height:1.6}',
      '.bl-inline-err{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px;padding:8px 11px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);font-size:12.5px;line-height:1.6}',
      '.bl-inline-err-main{min-width:0;overflow-wrap:anywhere;flex:1 1 180px}',
      // ---- 工具挂载会话下拉（Excel 筛选式勾选；面板绝对定位，不撑高页面、不被卡片裁切） ----
      '.bl-dd{position:relative;max-width:560px;margin-top:10px}',
      '.bl-dd-trigger{appearance:none;width:100%;display:flex;align-items:center;justify-content:space-between;gap:10px;text-align:left;cursor:pointer;font:inherit;font-size:13px;line-height:1.5;padding:8px 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.bl-dd-trigger:hover{border-color:var(--dsw-alias-brand-primary)}',
      '.bl-dd-trigger.open{border-color:var(--dsw-alias-brand-primary)}',
      '.bl-dd-summary{min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.bl-dd-summary.none{color:var(--dsw-alias-label-secondary)}',
      '.bl-dd-saving{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;flex:0 0 auto}',
      '.bl-dd-caret{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;color:var(--dsw-alias-label-secondary);transition:transform .15s ease}',
      '.bl-dd-caret.open{transform:rotate(180deg)}',
      '.bl-dd-panel{position:absolute;top:calc(100% + 6px);left:0;right:0;z-index:80;max-height:280px;overflow-y:auto;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.22);padding:4px 0}',
      '.bl-dd-empty{padding:14px 12px;font-size:12.5px;color:var(--dsw-alias-label-secondary);text-align:center;line-height:1.6}',
      '.bl-dd-panel .bl-check-row{padding:7px 11px}',
      '.bl-dd-panel .bl-check-name{font-size:12.5px}',
      '.bl-dd-panel .bl-check-sub{font-size:11px}',
      '.bl-dd-panel .bl-check-status{font-size:11px;padding:0 7px}',
      '.bl-dd-panel .bl-inline-err{margin:6px 8px}',
      '.bl-dd-panel .bl-err-text{margin:6px 10px}',
      '.bl-check-row{display:flex;align-items:flex-start;gap:9px;padding:8px 11px;border-bottom:1px solid var(--dsw-alias-border-l1);cursor:pointer;line-height:1.5}',
      '.bl-check-row:last-child{border-bottom:none}',
      '.bl-check-row:hover{background:var(--dsw-alias-bg-layer-1)}',
      '.bl-check-row.on{background:var(--dsw-alias-bg-layer-1)}',
      '.bl-check-row.busy{cursor:progress;opacity:.75}',
      '.bl-checkbox{appearance:auto;width:15px;height:15px;margin:2px 0 0;flex:0 0 auto;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}',
      '.bl-checkbox:disabled{cursor:not-allowed}',
      '.bl-check-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.bl-check-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}',
      '.bl-check-name{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.bl-check-tag{font-size:10.5px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary);line-height:1.6;white-space:nowrap}',
      '.bl-check-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary);display:flex;flex-wrap:wrap;gap:0 5px;overflow-wrap:anywhere}',
      '.bl-check-status{flex:0 0 auto;margin-top:1px}',
      '.bl-check-status.is-off{opacity:.55}',
      '.bl-desc{margin:8px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.7}',
      '.bl-hint{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.65;overflow-wrap:anywhere}',
      '.bl-err-text{margin:8px 0 0;font-size:12.5px;color:var(--dsw-alias-state-error-primary);line-height:1.6;overflow-wrap:anywhere;white-space:pre-wrap}',
      '.bl-btn-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}',
      // ---- B 站账号显示（当前账号：昵称（UID xxx）） ----
      '.bl-account-line{display:flex;align-items:baseline;flex-wrap:wrap;margin-top:9px;font-size:14.5px;line-height:1.5;color:var(--dsw-alias-label-primary)}',
      '.bl-account-label{font-size:12.5px;font-weight:500;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.bl-account-name{font-weight:650;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.bl-account-name.is-muted{font-weight:500;color:var(--dsw-alias-label-secondary)}',
      '.bl-account-uid{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.bl-account-hint{margin-top:6px;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.6;overflow-wrap:anywhere}',
      '.bl-account-hint.is-err{color:var(--dsw-alias-state-error-primary)}',
      // ---- 弹窗 ----
      '.bl-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px}',
      '.bl-modal{background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.25);width:min(720px,100%);max-height:86vh;display:flex;flex-direction:column;outline:none}',
      '.bl-modal-head{padding:13px 18px;border-bottom:1px solid var(--dsw-alias-border-l1);display:flex;justify-content:space-between;align-items:center;gap:10px;flex:0 0 auto}',
      '.bl-modal-title{font-weight:600;font-size:14px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.bl-close-btn{appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:13px;line-height:1;padding:4px 6px;border-radius:6px;flex:0 0 auto}',
      '.bl-close-btn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2)}',
      '.bl-modal-body{padding:15px 18px;overflow:auto;min-height:0;flex:1 1 auto}',
      '.bl-modal-foot{padding:10px 18px;border-top:1px solid var(--dsw-alias-border-l1);display:flex;justify-content:flex-end;gap:8px;flex:0 0 auto;flex-wrap:wrap}',
      '.bl-modal-p{font-size:13.5px;line-height:1.7;margin:0 0 8px;overflow-wrap:anywhere}',
      // ---- 简报 Markdown ----
      '.bl-brief-meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 7px;font-size:12px;color:var(--dsw-alias-label-secondary);margin-bottom:12px;padding-bottom:9px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.bl-brief-session{color:var(--dsw-alias-label-primary);font-weight:500;max-width:100%;overflow-wrap:anywhere}',
      '.bl-md{font-size:13.5px;line-height:1.7;overflow-wrap:anywhere;word-break:break-word}',
      '.bl-md-h{margin:18px 0 8px;font-weight:650;line-height:1.4}',
      '.bl-md-h:first-child{margin-top:0}',
      '.bl-md-h1{font-size:19px}',
      '.bl-md-h2{font-size:17px}',
      '.bl-md-h3{font-size:15px}',
      '.bl-md-h4,.bl-md-h5,.bl-md-h6{font-size:13.5px}',
      '.bl-md-p{margin:0 0 10px}',
      '.bl-md-list{margin:0 0 10px;padding-left:22px}',
      '.bl-md-list li{margin:2px 0}',
      '.bl-md-pre{margin:0 0 12px;padding:10px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);overflow:auto;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;line-height:1.6;white-space:pre;max-height:420px}',
      '.bl-md-code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;padding:1px 5px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}',
      '.bl-md-quote{margin:0 0 10px;padding:4px 12px;border-left:3px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:pre-wrap;line-height:1.65}',
      '.bl-md-hr{border:none;border-top:1px solid var(--dsw-alias-border-l1);margin:14px 0}',
      '.bl-md a.bl-link{color:var(--dsw-alias-brand-primary);text-decoration:underline;text-underline-offset:2px;word-break:break-all}',
      '.bl-md strong{font-weight:650}',
      // ---- 扫码 ----
      '.bl-qr{display:flex;flex-direction:column;align-items:center;gap:10px;padding:4px 0 2px}',
      '.bl-qr-box{width:236px;height:236px;max-width:100%;aspect-ratio:1;padding:6px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);display:flex;align-items:center;justify-content:center;overflow:hidden}',
      '.bl-qr-box img{display:block;width:100%;height:100%;object-fit:contain;border-radius:6px}',
      '.bl-qr-state{font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary);text-align:center;line-height:1.6;display:flex;align-items:center;justify-content:center;gap:6px;flex-wrap:wrap}',
      '.bl-qr-state.scanned{color:var(--dsw-alias-brand-primary)}',
      '.bl-qr-state.expired{color:var(--dsw-alias-state-warn-primary)}',
      '.bl-qr-state.ok{color:var(--dsw-alias-state-success-primary)}',
      '.bl-qr-msg{font-size:12px;color:var(--dsw-alias-label-secondary);text-align:center;line-height:1.6;overflow-wrap:anywhere}',
      // ---- 历史 / 收藏 / 转发弹窗 ----
      '.bl-pane-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin:0 0 12px}',
      '.bl-pane-title{margin:0;font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.bl-pane-count{margin-left:6px;font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}',
      '.bl-more{display:flex;flex-direction:column;align-items:center;gap:6px;margin:16px 0 4px}',
      '.bl-more .bl-btn{min-width:120px}',
      '.bl-fav-head{display:flex;align-items:center;gap:8px 10px;flex-wrap:wrap;margin:0 0 12px}',
      '.bl-fav-count{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.bl-chip.invalid{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
      '.bl-fwd-label{display:block;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);margin:11px 0 5px}',
      '.bl-fwd-video{font-size:14px;font-weight:600;line-height:1.5;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.bl-fwd-note{margin-top:8px;padding:9px 11px;border:1px solid var(--dsw-alias-state-warn-primary);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warn-primary);font-size:12.5px;line-height:1.65}',
      '.bl-preview{padding:9px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);font-size:12.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word;user-select:text;color:var(--dsw-alias-label-primary)}',
      // ---- 窄屏适配 ----
      '@media (max-width:640px){.bl-root{padding:18px 16px 44px}.bl-thumb{flex-basis:104px;width:104px}.bl-row-main{flex-basis:140px}.bl-row-actions{flex-direction:row;flex-basis:100%;justify-content:flex-end;align-items:center;border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px}.bl-row-actions .bl-icon-btn{align-self:auto}.bl-backdrop{padding:14px}.bl-check-row{flex-wrap:wrap}.bl-check-status{margin-left:24px}.bl-brief-item{padding:10px}.bl-brief-actions .bl-brief-save{margin-left:0}}',
    ].join('\n')

    return {
      inject: ['slots'],
      apply(ctx) {
        // ctx dispose 时兜底清理：轮询 timer、登录计时器、在途请求的 AbortController
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => disposeAll())
        }
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'dsh-bili-lite',
          order: 40,
          label: () => '轻量看B站',
        }, (p) => h(IconBili, { size: (p && p.size) || 18 })))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'dsh-bili-lite',
        }, () => h(App)))
      },
    }
  },
})
