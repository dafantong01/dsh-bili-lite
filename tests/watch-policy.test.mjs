import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WATCH_DEFAULTS, normalizeWatchPrefs, validateWatchPrefs,
  classifyVideoTier, chooseWatchMode, shouldAutoTranscribe, pageText, pageLines, splitGraphemes,
  sanitizeWellFormed, isWellFormedText, graphemeLength,
  encodeCursor, decodeCursor,
} from '../lib/watch-policy.mjs'

test('watch prefs: defaults, clamping and cross-field repair on load', () => {
  assert.deepEqual(normalizeWatchPrefs(undefined), WATCH_DEFAULTS)
  assert.deepEqual(normalizeWatchPrefs({}), WATCH_DEFAULTS)
  const fixed = normalizeWatchPrefs({ shortMaxMin: 99, mediumMaxMin: 0, subtitleCharsPerPage: 1, probeTiles: 999, windowTiles: 1, detailFramesPerBatch: 0 })
  assert.equal(fixed.shortMaxMin, 14)
  assert.equal(fixed.mediumMaxMin, 15, 'medium must be repaired to be greater than short')
  assert.equal(fixed.subtitleCharsPerPage, 2000)
  assert.equal(fixed.probeTiles, 36)
  assert.equal(fixed.windowTiles, 4)
  assert.equal(fixed.detailFramesPerBatch, 1)
  assert.equal(WATCH_DEFAULTS.detailFramesPerBatch, 12)
  assert.equal('noNewStopBatches' in fixed, false)
  assert.equal('maxExpansionBatches' in fixed, false)
})

test('watch prefs: strict save validation', () => {
  assert.deepEqual(validateWatchPrefs({ ...WATCH_DEFAULTS }), { ok: true, value: { ...WATCH_DEFAULTS } })
  assert.equal(validateWatchPrefs({ ...WATCH_DEFAULTS, shortMaxMin: 15 }).ok, false)
  assert.equal(validateWatchPrefs({ ...WATCH_DEFAULTS, shortMaxMin: 15, mediumMaxMin: 30 }).ok, false, 'short must stay < medium')
  assert.equal(validateWatchPrefs({ ...WATCH_DEFAULTS, mediumMaxMin: 5 }).ok, false)
  assert.equal(validateWatchPrefs({ ...WATCH_DEFAULTS, subtitleCharsPerPage: 1.5 }).ok, false)
  assert.equal(validateWatchPrefs({ ...WATCH_DEFAULTS, subtitleCharsPerPage: 'abc' }).ok, false)
  assert.equal(validateWatchPrefs({ ...WATCH_DEFAULTS, probeTiles: 5 }).ok, false)
  assert.equal(validateWatchPrefs({ ...WATCH_DEFAULTS, detailFramesPerBatch: 13 }).ok, false)
  assert.equal(validateWatchPrefs(null).ok, false)
  // numeric strings are accepted at save (UI inputs submit numbers after Number(), API remains lenient)
  assert.equal(validateWatchPrefs({ ...WATCH_DEFAULTS, subtitleCharsPerPage: '9000' }).value.subtitleCharsPerPage, 9000)
})

test('tiers use exact inclusive duration boundaries and accept custom thresholds', () => {
  assert.equal(classifyVideoTier(0, WATCH_DEFAULTS), 'short')
  assert.equal(classifyVideoTier(300, WATCH_DEFAULTS), 'short')
  assert.equal(classifyVideoTier(300.1, WATCH_DEFAULTS), 'medium')
  assert.equal(classifyVideoTier(900, WATCH_DEFAULTS), 'medium')
  assert.equal(classifyVideoTier(901, WATCH_DEFAULTS), 'long')
  assert.equal(classifyVideoTier(36000, WATCH_DEFAULTS), 'long', '10h is still long')
  const custom = { ...WATCH_DEFAULTS, shortMaxMin: 3, mediumMaxMin: 10 }
  assert.equal(classifyVideoTier(180, custom), 'short')
  assert.equal(classifyVideoTier(181, custom), 'medium')
  assert.equal(classifyVideoTier(600, custom), 'medium')
  assert.equal(classifyVideoTier(601, custom), 'long')
})

test('modes: direct / mapped / staged and oversize medium promotion', () => {
  assert.deepEqual(chooseWatchMode(300, 50000, WATCH_DEFAULTS), { tier: 'short', mode: 'direct' })
  assert.deepEqual(chooseWatchMode(301, 8000, WATCH_DEFAULTS), { tier: 'medium', mode: 'mapped' })
  assert.deepEqual(chooseWatchMode(900, 8001, WATCH_DEFAULTS), { tier: 'medium', mode: 'staged' })
  assert.deepEqual(chooseWatchMode(901, 0, WATCH_DEFAULTS), { tier: 'long', mode: 'staged' })
  assert.equal(typeof chooseWatchMode(100, 0, WATCH_DEFAULTS).mode, 'string')
})

test('auto transcription is limited to short/medium durations (default <=15min); long videos never auto-start', () => {
  assert.equal(shouldAutoTranscribe(0, WATCH_DEFAULTS), false)
  assert.equal(shouldAutoTranscribe(35, WATCH_DEFAULTS), true)
  assert.equal(shouldAutoTranscribe(900, WATCH_DEFAULTS), true)
  assert.equal(shouldAutoTranscribe(901, WATCH_DEFAULTS), false)
  assert.equal(shouldAutoTranscribe(6969, WATCH_DEFAULTS), false)
  assert.equal(shouldAutoTranscribe(901, { ...WATCH_DEFAULTS, mediumMaxMin: 30 }), true)
})

const TRICKY = '开头🐳👨‍👩‍👧‍👦🏳️‍🌈🇨🇳𠀀e\u0301🐳🐳结尾\n第二行👩🏽‍💻一些文字\n第三行🐋'

test('grapheme helpers keep emoji, ZWJ families, flags, rare CJK and combining marks intact', () => {
  const gs = splitGraphemes(TRICKY)
  assert.equal(gs.includes('👨‍👩‍👧‍👦'), true)
  assert.equal(gs.includes('🏳️‍🌈'), true)
  assert.equal(gs.includes('🇨🇳'), true)
  assert.equal(gs.includes('𠀀'), true)
  assert.equal(gs.includes('e\u0301'), true)
  assert.equal(graphemeLength('👨‍👩‍👧‍👦'), 1)
  assert.equal(graphemeLength('🇨🇳'), 1)
  assert.equal(graphemeLength('𠀀'), 1)
  assert.ok(gs.length < TRICKY.length, 'grapheme clusters count differs from UTF-16 code units')
})

test('pageText is lossless across pages and never splits a grapheme cluster', () => {
  const clean = sanitizeWellFormed(TRICKY)
  const gs = splitGraphemes(clean)
  for (const budget of [1, 2, 3, 5, 8, 13, 50]) {
    let offset = 0
    let combined = ''
    let guard = 0
    while (offset !== null && guard++ < 500) {
      const page = pageText(clean, budget, offset)
      assert.equal(page.text, gs.slice(page.start, page.end).join(''), 'budget=' + budget + ' offset=' + offset)
      assert.ok(page.end > page.start, 'no infinite loop')
      assert.ok(isWellFormedText(page.text), 'well-formed page')
      assert.equal(page.shownGraphemes, page.end - page.start)
      combined += page.text
      offset = page.nextOffset
    }
    assert.equal(combined, clean, 'roundtrip equals source at budget=' + budget)
  }
})

test('pageText prefers paragraph boundaries and sanitizes lone surrogates', () => {
  const p = pageText('一二三四五\n六七八九十', 8)
  assert.equal(p.text, '一二三四五\n')
  assert.equal(p.start, 0)
  assert.equal(p.nextOffset, 6)
  const next = pageText('一二三四五\n六七八九十', 8, p.nextOffset)
  assert.equal(next.text, '六七八九十')
  assert.equal(next.done, true)
  const lone = 'a\uD83D'
  assert.equal(isWellFormedText(lone), false)
  const fixed = sanitizeWellFormed(lone)
  assert.equal(fixed, 'a\uFFFD')
  assert.equal(isWellFormedText(fixed), true)
  // JSON serialization of a sanitized page always parses back
  const page = pageText('🐳🐳🐳' + lone, 3)
  assert.doesNotThrow(() => JSON.parse(JSON.stringify({ text: page.text })))
  assert.equal(isWellFormedText(JSON.parse(JSON.stringify({ text: page.text })).text), true)
})

test('cursor tokens are self-contained and reject malformed input', () => {
  const payload = { v: 1, bvid: 'BV1GJ411x7h7', field: 'subtitle', sourceSig: 'abc', line: 3, offset: 2 }
  const token = encodeCursor(payload)
  assert.deepEqual(decodeCursor(token), { ok: true, value: payload })
  assert.equal(decodeCursor('').ok, false)
  assert.equal(decodeCursor('nope').ok, false)
  assert.equal(decodeCursor('blc1.%%%%').ok, false)
  const badVersion = encodeCursor({ ...payload, v: 2 })
  assert.equal(decodeCursor(badVersion).ok, false)
})

test('pageLines pages subtitle-like records losslessly and splits oversized lines safely', () => {
  const lines = [
    { from: 0, to: 2, text: '开头🐳👨‍👩‍👧‍👦' },
    { from: 2, to: 4, text: '超长行' + '🏳️‍🌈𠀀e\u0301'.repeat(5) },
    { from: 4, to: 6, text: '结尾🐋' },
  ]
  const clean = lines.map((l) => sanitizeWellFormed(l.text))
  for (const budget of [1, 3, 7, 25, 100]) {
    let start = { line: 0, offset: 0 }
    let guard = 0
    const rebuilt = ['', '', '']
    while (guard++ < 1000) {
      const page = pageLines(lines, budget, start)
      assert.ok(page.shownGraphemes <= budget)
      for (const item of page.lines) {
        assert.ok(isWellFormedText(item.text))
        // locate original index by from timestamp to verify ordering and metadata
        const idx = lines.findIndex((l) => l.from === item.from)
        assert.ok(idx >= 0)
        assert.equal(item.to, lines[idx].to)
        rebuilt[idx] += item.text
      }
      if (page.done) break
      assert.ok(page.next)
      start = page.next
    }
    assert.deepEqual(rebuilt, clean, 'budget=' + budget)
  }
  const small = pageLines(lines, 4, { line: 0, offset: 0 })
  assert.equal(small.done, false)
  assert.deepEqual(small.next, { line: 1, offset: 0 })
})
