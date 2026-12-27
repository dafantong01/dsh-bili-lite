import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultBriefPresets, normalizeBriefPresets, validateBriefPresets } from '../lib/brief-presets.mjs'

test('brief presets: defaults are four optional, non-rigid formats', () => {
  const defs = defaultBriefPresets()
  assert.deepEqual(defs.map((p) => p.id), ['review', 'short', 'knowledge', 'story'])
  assert.ok(defs.find((p) => p.id === 'short').prompt.includes('不要硬套'))
  assert.notEqual(defs, defaultBriefPresets(), 'returns fresh copy')
})

test('brief presets: validation accepts custom and empty list, rejects bad data', () => {
  assert.deepEqual(validateBriefPresets([]), { ok: true, value: [] })
  const good = [{ id: 'my-take', name: '我的看法', when: '随便聊', prompt: '写短一点。' }]
  assert.deepEqual(validateBriefPresets(good), { ok: true, value: good })
  assert.equal(validateBriefPresets(null).ok, false)
  assert.equal(validateBriefPresets([{ ...good[0], id: 'bad id!' }]).ok, false)
  assert.equal(validateBriefPresets([good[0], { ...good[0], name: '重复' }]).ok, false)
  assert.equal(validateBriefPresets([{ ...good[0], name: '   ' }]).ok, false)
  assert.equal(validateBriefPresets([{ ...good[0], prompt: '' }]).ok, false)
  assert.equal(validateBriefPresets([{ ...good[0], prompt: '字'.repeat(4001) }]).ok, false)
  assert.equal(validateBriefPresets(Array.from({ length: 31 }, (_, i) => ({ ...good[0], id: 'p' + i }))).ok, false)
})

test('brief presets: tolerant load drops bad entries, absent falls back to defaults, explicit [] stays empty', () => {
  assert.equal(normalizeBriefPresets(undefined).length, 4)
  assert.deepEqual(normalizeBriefPresets([]), [])
  const mixed = normalizeBriefPresets([
    { id: 'ok', name: ' 可用 ', when: '  ', prompt: ' 正文 ' },
    { id: 'bad id', name: '坏', prompt: 'x' },
    { id: 'ok', name: '重复', prompt: 'x' },
    { id: 'no-prompt', name: '空', prompt: ' ' },
  ])
  assert.deepEqual(mixed, [{ id: 'ok', name: '可用', when: '', prompt: '正文' }])
})

