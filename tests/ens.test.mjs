import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allRules, events, ensNow, ensStop, ENS, signal, describe } from '../src/lib/lab.js'

const DAY = 86_400_000
function coin(closes, base = 'AAA', vol = 5e6) {
  const t = closes.map((_, i) => Date.UTC(2023, 0, 1) + i * DAY)
  return { base, t, c: closes, o: closes.map((x, i) => (i ? closes[i - 1] : x)), h: closes.map((x, i) => Math.max(x, i ? closes[i - 1] : x)), l: closes.map((x, i) => Math.min(x, i ? closes[i - 1] : x)), v: closes.map(() => vol) }
}
// flat for 400 days, a steady climb, then a collapse
const flat = Array.from({ length: 400 }, (_, i) => 100 + (i % 2))
const up = Array.from({ length: 120 }, (_, i) => 102 + (i + 1) * 2)
const down = Array.from({ length: 80 }, (_, i) => Math.max(20, 342 - (i + 1) * 12))
const series = [...flat, ...up, ...down]

test('the ensemble is one rule in the menu', () => {
  const ens = allRules().filter(r => r.kind === 'ens')
  assert.equal(ens.length, 1); assert.match(describe(ens[0]), /Trend ensemble/)
})

test('it buys the breakout, rides the trend and sells when the midpoint stop is hit', () => {
  const c = coin(series)
  const ev = events({ kind: 'ens' }, { coins: [c] })
  assert.ok(ev.length >= ENS.lookbacks.length - 1)                 // a slice for (nearly) every look-back
  const long = ev.find(e => e.n === 360), short = ev.find(e => e.n === 5 && e.t === long.t)
  assert.ok(long && short)
  assert.equal(long.t, c.t[400])                                    // first close above the old highs
  assert.ok(long.g > 0.5, `long slice should keep most of the climb, got ${long.g}`)
  assert.ok(short.exitT <= long.exitT)                              // the tight slice gets out first
  assert.ok(ev.every(e => e.sp >= ENS.minStop && e.exitT > e.t))
})

test('new or thinly traded coins are left out', () => {
  assert.equal(events({ kind: 'ens' }, { coins: [coin(series.slice(300))] }).filter(e => e.t < Date.UTC(2023, 0, 1) + 365 * DAY).length, 0)
  assert.equal(events({ kind: 'ens' }, { coins: [coin(series, 'THIN', 1e5)] }).length, 0)
})

test('live signal: longest broken look-back and a stop below the price', () => {
  const c = coin(series.slice(0, 401))
  const s = ensNow(c, 400)
  assert.equal(s.n, 360); assert.ok(s.stop < c.c[400])
  assert.equal(signal({ kind: 'ens' }, c, null, 400, {}), true)
  assert.equal(ensNow(c, 399), null)
  assert.ok(ensStop(c, 5) > ensStop(c, 360) - 1e-9)
})
