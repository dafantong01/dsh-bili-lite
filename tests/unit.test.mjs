// dsh-bili-lite 纯函数单元测试：node --test tests/
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.DSH_HOME = process.env.DSH_HOME || join(tmpdir(), 'dsh-bili-lite-test-dsh')
import test from 'node:test'
import assert from 'node:assert/strict'

const mod = await import('../index.js')
const { decideAudioFirst, normBvid, friendlyAuthError, slugTitle, monthKey, MUSIC_TIDS, hamHex, normalizeFramePrefs, validateFramePrefs, pickAutoFrameTimes } = mod

test('normBvid: 解析 BV 号与链接', () => {
  assert.equal(normBvid('BV1GJ411x7h7'), 'BV1GJ411x7h7')
  assert.equal(normBvid('https://www.bilibili.com/video/BV1GJ411x7h7/?share_source=copy'), 'BV1GJ411x7h7')
  assert.equal(normBvid('  bv1GJ411x7h7 '), '')
  assert.equal(normBvid('BV123'), '')
  assert.equal(normBvid(''), '')
  assert.equal(normBvid(undefined), '')
})

test('slugTitle: 去掉 Windows 非法字符并截断', () => {
  assert.equal(slugTitle('a/b\\c:d*e?f"g<h>i|j'), 'a b c d e f g h i j')
  assert.equal(slugTitle('1234567890123456789012345').length, 20)
  assert.equal(slugTitle(''), 'untitled')
  assert.equal(slugTitle('   '), 'untitled')
})

test('monthKey: 本地时区年月', () => {
  assert.equal(monthKey(new Date(2026, 11, 26)), '2026-12')
  assert.equal(monthKey(new Date(2027, 0, 1)), '2027-01')
})

test('hamHex: 汉明距离', () => {
  assert.equal(hamHex('0000000000000000', '0000000000000000'), 0)
  assert.equal(hamHex('0000000000000000', '000000000000000f'), 4)
  assert.equal(hamHex('ffffffffffffffff', '0000000000000000'), 64)
})

test('audio-first: 换画面<3 且时长>300s', () => {
  const base = { tid: 1, tname: '知识', title: '一条普通视频', description: '', tags: [] }
  assert.equal(decideAudioFirst({ ...base, duration: 301 }, { sampled: 30, changes: 2 }).value, true)
  assert.equal(decideAudioFirst({ ...base, duration: 600 }, { sampled: 30, changes: 2 }).value, true)
  assert.equal(decideAudioFirst({ ...base, duration: 300 }, { sampled: 30, changes: 2 }).value, false, '时长必须 >300 秒')
  assert.equal(decideAudioFirst({ ...base, duration: 600 }, { sampled: 30, changes: 3 }).value, false, '切换数必须 <3')
  assert.equal(decideAudioFirst({ ...base, duration: 100 }, { sampled: 30, changes: 0 }).value, false, '短于 5 分钟不算')
  assert.equal(decideAudioFirst({ ...base, duration: 600 }, { sampled: 0, changes: 0 }).value, false, '没有画面样本时不能用画面规则')
  assert.equal(decideAudioFirst({ ...base, duration: 600 }, { sampled: 0, changes: 0, error: 'no storyboard' }).value, false)
})

test('audio-first: 音乐区 tid 与关键词', () => {
  const base = { tid: 1, tname: '知识', title: '随便', description: '', tags: [] }
  assert.ok(MUSIC_TIDS.has(3))
  assert.equal(decideAudioFirst({ ...base, tid: 193, tname: 'MV' }, { sampled: 30, changes: 20 }).value, true, 'tid 193 是音乐区')
  assert.equal(decideAudioFirst({ ...base, tid: 31, tname: '翻唱' }, { sampled: 30, changes: 20 }).value, true)
  assert.equal(decideAudioFirst({ ...base, tid: 1, tname: '音乐' }, { sampled: 30, changes: 20 }).value, true)
  assert.equal(decideAudioFirst({ ...base, title: '【ASMR】雨声' }, { sampled: 30, changes: 20 }).value, true)
  assert.equal(decideAudioFirst({ ...base, tags: ['助眠'] }, { sampled: 30, changes: 20 }).value, true)
  assert.equal(decideAudioFirst({ ...base, description: '这是一档电台节目' }, { sampled: 30, changes: 20 }).value, true)
  assert.equal(decideAudioFirst({ ...base, title: '纯享版' }, { sampled: 30, changes: 20 }).value, true)
  assert.equal(decideAudioFirst({ ...base, title: '工具教程' }, { sampled: 30, changes: 20 }).value, false)
})

test('friendlyAuthError: 不再引导调用不存在的 bili_login 工具', () => {
  const r = friendlyAuthError('未登录B站！请先调用 bili_login 工具获取登录二维码，让用户扫码登录。')
  assert.match(r, /侧边栏/)
  assert.doesNotMatch(r, /bili_login/)
  assert.equal(friendlyAuthError('普通错误'), '普通错误')
})

test('framePrefs: 默认最少 4、最多 8，越界会被夹紧', () => {
  assert.deepEqual(normalizeFramePrefs(undefined), { minFrames: 4, maxFrames: 8 })
  assert.deepEqual(normalizeFramePrefs({ minFrames: 0, maxFrames: 99 }), { minFrames: 1, maxFrames: 24 })
  assert.deepEqual(normalizeFramePrefs({ minFrames: 10, maxFrames: 3 }), { minFrames: 10, maxFrames: 10 })
  assert.deepEqual(normalizeFramePrefs({ minFrames: '6', maxFrames: '12' }), { minFrames: 6, maxFrames: 12 })
})

test('framePrefs: 设置动作校验整数、范围与先后', () => {
  assert.deepEqual(validateFramePrefs({ minFrames: 2, maxFrames: 12 }), { ok: true, value: { minFrames: 2, maxFrames: 12 } })
  assert.equal(validateFramePrefs({ minFrames: 1.5, maxFrames: 8 }).ok, false)
  assert.equal(validateFramePrefs({ minFrames: 0, maxFrames: 8 }).ok, false)
  assert.equal(validateFramePrefs({ minFrames: 13, maxFrames: 12 }).ok, false)
  assert.equal(validateFramePrefs({ minFrames: 4, maxFrames: 25 }).ok, false)
  assert.equal(validateFramePrefs({ minFrames: 9, maxFrames: 8 }).ok, false)
})

test('pickAutoFrameTimes: 优先变化点，不足用均匀采样补齐，数量受上限约束', () => {
  // 变化点足够：取目标+2 个候选，全部来自变化点附近
  const many = pickAutoFrameTimes([5, 10, 15, 20, 25, 30, 35, 40], 60, 4)
  assert.equal(many.length, 6)
  for (const t of many) assert.ok(t >= 5 && t <= 40)
  // 变化点很少：用均匀时间补满到目标+2
  const few = pickAutoFrameTimes([10], 60, 4)
  assert.equal(few.length, 6)
  for (const t of few) assert.ok(t > 0 && t < 60)
  // 目标最大 24 时不会超过 24 个候选
  const big = pickAutoFrameTimes([], 600, 24)
  assert.equal(big.length, 24)
  // 没有变化点也没有时长：返回空，交给宿主/取帧组件兜底
  assert.deepEqual(pickAutoFrameTimes([], 0, 8), [])
})
