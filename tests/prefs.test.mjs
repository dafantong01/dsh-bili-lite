import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'dsh-bili-lite-prefs-test-'))
process.env.DSH_HOME = process.env.DSH_HOME || join(root, 'dsh-home')
process.env.DSH_BILI_LITE_CACHE = join(root, 'cache')
process.env.DSH_BILI_LITE_ARCHIVE = join(root, 'archive')

const mod = await import('../index.js')

test('prefs: old framePrefs-only file migrates with default watchPrefs, both survive saves', () => {
  const cache = process.env.DSH_BILI_LITE_CACHE
  mkdirSync(cache, { recursive: true })
  const file = join(cache, 'prefs.json')
  writeFileSync(file, JSON.stringify({ minFrames: 6, maxFrames: 10 }), 'utf8')
  const old = mod.loadPrefs()
  assert.deepEqual(old.frame, { minFrames: 6, maxFrames: 10 })
  assert.deepEqual(old.watch, mod.WATCH_DEFAULTS)

  const watch = { ...mod.WATCH_DEFAULTS, shortMaxMin: 4, mediumMaxMin: 20, subtitleCharsPerPage: 9000, probeTiles: 30, windowTiles: 12, detailFramesPerBatch: 8 }
  mod.savePrefs({ minFrames: 2, maxFrames: 12 }, watch)
  const after = mod.loadPrefs()
  assert.deepEqual(after.frame, { minFrames: 2, maxFrames: 12 })
  assert.deepEqual(after.watch, watch)
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(raw.watch.detailFramesPerBatch, 8)
  assert.equal('maxExpansionBatches' in raw.watch, false)
  assert.equal(raw.minFrames, 2)

  // saving one half must not drop the other half
  mod.savePrefs({ minFrames: 3, maxFrames: 9 }, after.watch)
  assert.deepEqual(mod.loadPrefs().watch, watch)
  // malformed watch on disk loads as safe defaults without losing frame prefs
  writeFileSync(file, JSON.stringify({ minFrames: 5, maxFrames: 7, watch: { shortMaxMin: 99, mediumMaxMin: 0 } }), 'utf8')
  const repaired = mod.loadPrefs()
  assert.deepEqual(repaired.frame, { minFrames: 5, maxFrames: 7 })
  assert.equal(repaired.watch.shortMaxMin, 14)
  assert.equal(repaired.watch.mediumMaxMin, 15)
  assert.equal(repaired.watch.subtitleCharsPerPage, mod.WATCH_DEFAULTS.subtitleCharsPerPage)
  // old untouched default 6 HD frames migrates to 12; an explicit 6 saved with v2 is preserved
  writeFileSync(file, JSON.stringify({ minFrames: 4, maxFrames: 8, watch: { ...mod.WATCH_DEFAULTS, detailFramesPerBatch: 6 } }), 'utf8')
  assert.equal(mod.loadPrefs().watch.detailFramesPerBatch, 12)
  mod.savePrefs({ minFrames: 4, maxFrames: 8 }, { ...mod.WATCH_DEFAULTS, detailFramesPerBatch: 6 })
  assert.equal(mod.loadPrefs().watch.detailFramesPerBatch, 6)
  // briefPresets defaults for old files, explicit [] preserved, editable custom list validated
  assert.equal(old.presets.length, 4)
  assert.equal(old.presets[0].id, 'review')
  const custom = [{ id: 'my-take', name: '我的看法', when: '随便聊聊', prompt: '写短一点，轻松一点。' }]
  mod.savePrefs({ minFrames: 3, maxFrames: 9 }, watch, custom)
  assert.deepEqual(mod.loadPrefs().presets, custom)
  mod.savePrefs({ minFrames: 3, maxFrames: 9 }, watch, [])
  assert.deepEqual(mod.loadPrefs().presets, [])
  rmSync(root, { recursive: true, force: true })
})
