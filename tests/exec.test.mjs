// Run: node --test tests/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { validateOrder, idemKey } from '../api/_lib/exec/risk.js'
import { CoinSpotAdapter, ALLOWED, sign, nextNonce } from '../api/_lib/exec/coinspot.js'
import { executionMode } from '../api/_lib/exec/adapter.js'
import { runExecution, spent24h } from '../api/_lib/exec/engine.js'

const NOW = Date.UTC(2026, 10, 21, 6)
const S = { kill_switch: false, max_order_aud: 25, max_daily_spend_aud: 100, min_wallet_buffer_aud: 50, max_slippage_pct: 1, max_signal_age_min: 90, require_proven: true,
  crypto_source_lab: 'daytrade', crypto_source_account: 'john', share_source_lab: 'stocks', share_order_aud: 500, share_fee_aud: 2 }
const ctx = (over = {}) => ({ mode: 'live', settings: S, now: NOW, spent24h: 0, walletAud: 200, quoteRate: 100, proven: true, ...over })
const buy = (over = {}) => ({ side: 'BUY', aud: 25, signalPrice: 100, signalAt: NOW - 60_000, ...over })

// ---------- risk validator
test('passes a normal order', () => assert.equal(validateOrder(buy(), ctx()).ok, true))
test('kill switch blocks everything, buys and sells', () => {
  const c = ctx({ settings: { ...S, kill_switch: true } })
  assert.equal(validateOrder(buy(), c).rule, 'kill_switch')
  assert.equal(validateOrder({ side: 'SELL', aud: 10 }, c).rule, 'kill_switch')
})
test('per-order cap', () => assert.equal(validateOrder(buy({ aud: 25.01 }), ctx()).rule, 'max_order'))
test('order exactly at the cap is allowed', () => assert.equal(validateOrder(buy({ aud: 25 }), ctx()).ok, true))
test('rolling 24h spend cap', () => {
  assert.equal(validateOrder(buy(), ctx({ spent24h: 80 })).rule, 'daily_cap')
  assert.equal(validateOrder(buy(), ctx({ spent24h: 75 })).ok, true)
})
test('wallet buffer is never touched', () => {
  assert.equal(validateOrder(buy(), ctx({ walletAud: 74 })).rule, 'buffer')
  assert.equal(validateOrder(buy(), ctx({ walletAud: 75 })).ok, true)
  assert.equal(validateOrder(buy(), ctx({ walletAud: undefined })).rule, 'balance')
})
test('slippage beyond the limit is rejected, either direction', () => {
  assert.equal(validateOrder(buy(), ctx({ quoteRate: 101.5 })).rule, 'slippage')
  assert.equal(validateOrder(buy(), ctx({ quoteRate: 98.5 })).rule, 'slippage')
  assert.equal(validateOrder(buy(), ctx({ quoteRate: 100.9 })).ok, true)
  assert.equal(validateOrder(buy(), ctx({ quoteRate: undefined })).rule, 'quote')
})
test('duplicate signal is suppressed', () => assert.equal(validateOrder(buy(), ctx({ duplicate: true })).rule, 'duplicate'))
test('stale signal is rejected', () => assert.equal(validateOrder(buy({ signalAt: NOW - 91 * 60_000 }), ctx()).rule, 'stale'))
test('live mode refuses unproven rules; paper mode allows them', () => {
  assert.equal(validateOrder(buy(), ctx({ proven: false })).rule, 'unproven')
  assert.equal(validateOrder(buy(), ctx({ proven: false, mode: 'paper' })).ok, true)
})
test('unknown mode is refused', () => assert.equal(validateOrder(buy(), ctx({ mode: 'yolo' })).rule, 'mode'))
test('mode can only be live when the environment says exactly "live"', () => {
  assert.equal(executionMode({}), 'paper'); assert.equal(executionMode({ EXECUTION_MODE: 'LIVE' }), 'paper'); assert.equal(executionMode({ EXECUTION_MODE: 'live' }), 'live')
})

// ---------- CoinSpot adapter
test('withdrawal and send endpoints are blocked before any request', async () => {
  let called = false
  const a = new CoinSpotAdapter({ mode: 'live', key: 'k', secret: 's', fetch: async () => { called = true } })
  for (const p of ['/api/v2/my/coin/withdraw/send', '/api/v2/my/coin/withdraw/senddetails', '/api/v2/my/coin/withdraw/send/async', '/api/v2/my/coin/deposit', '/api/v2/my/swap/now'])
    await assert.rejects(() => a.post(p), /blocked/)
  assert.equal(called, false)
  for (const p of ALLOWED) assert.ok(!/withdraw|send|deposit|swap/i.test(p))
})
test('signature is HMAC-SHA512 of the exact body; nonce strictly increases', async () => {
  const body = '{"nonce":1}'
  assert.equal(sign(body, 'secret'), createHmac('sha512', 'secret').update(body).digest('hex'))
  const a = nextNonce(1000), b = nextNonce(1000), c = nextNonce(999)
  assert.ok(b > a && c > b)
  let seen
  const ad = new CoinSpotAdapter({ mode: 'live', key: 'KEY', secret: 'SEC', fetch: async (url, init) => { seen = { url, init }; return { status: 200, text: async () => '{"status":"ok","balances":[{"AUD":{"balance":120}},{"BTC":{"balance":0.01}}]}' } } })
  const w = await ad.getWalletBalance()
  assert.equal(w.aud, 120); assert.equal(w.coins.BTC, 0.01)
  assert.equal(seen.init.headers.key, 'KEY')
  assert.equal(seen.init.headers.sign, createHmac('sha512', 'SEC').update(seen.init.body).digest('hex'))
  assert.ok(JSON.parse(seen.init.body).nonce > 0)
})
test('paper mode never calls private endpoints', async () => {
  const urls = []
  const a = new CoinSpotAdapter({ mode: 'paper', fetch: async url => { urls.push(url); return { json: async () => ({ prices: { bid: 99, ask: 101, last: 100 } }) } } })
  const q = await a.getQuote('BTC', 'BUY', 25)
  const f = await a.placeOrder({ coin: 'BTC', side: 'BUY', aud: 25, rate: q.rate })
  assert.equal(q.rate, 101); assert.equal(f.status, 'paper_filled')
  assert.ok(urls.every(u => u.includes('/pubapi/')))
})
test('paper quote falls back to the reference price when CoinSpot\'s feed lacks the coin', async () => {
  const a = new CoinSpotAdapter({ mode: 'paper', fetch: async () => ({ json: async () => ({ status: 'error', prices: {} }) }) })
  const q = await a.getQuote('HYPE', 'BUY', 25, 100)
  assert.equal(q.source, 'estimated'); assert.equal(q.rate, 100.5)
  assert.equal((await a.getQuote('HYPE', 'SELL', 25, 100)).rate, 99.5)
  await assert.rejects(() => a.getQuote('HYPE', 'BUY', 25), /no CoinSpot price/)
})
test('exchange error status is surfaced, not treated as a fill', async () => {
  const a = new CoinSpotAdapter({ mode: 'live', key: 'k', secret: 's', fetch: async () => ({ status: 200, text: async () => '{"status":"error","message":"Insufficient funds"}' }) })
  await assert.rejects(() => a.placeOrder({ coin: 'BTC', side: 'BUY', aud: 25, rate: 100, thresholdPct: 1 }), /Insufficient funds/)
})

// ---------- engine: end-to-end with fakes
function fakeStore(orders = []) {
  const rows = new Map(orders.map(o => [o.idem_key, o]))
  return { orders, rows, put: async (row, upd) => { if (rows.has(row.idem_key)) { if (!upd) return 'duplicate'; Object.assign(rows.get(row.idem_key), row); return 'updated' } rows.set(row.idem_key, { created_at: new Date(NOW).toISOString(), ...row }); return 'inserted' } }
}
function fakeCrypto() {
  const calls = []
  return { calls, getWalletBalance: async () => ({ aud: 500, coins: { SOL: 1 } }), getQuote: async () => ({ rate: 150 }),
    placeOrder: async o => { calls.push(o); return { status: 'filled', filledRate: 150, filledAmount: o.side === 'BUY' ? o.aud / 150 : o.amount, feeAud: 0.03, raw: {} } } }
}
const lab = (positions, closed = []) => ({ audPerUsd: 1.5, rules: [{ v: 6, id: 'rev', practice: false, rigor: { passedAll: true } }], accounts: { john: { positions, closed } } })
const pos = { base: 'SOL', t: NOW - 30 * 60_000, entryPx: 100, v: 6 }

test('engine buys once per signal; a second run is suppressed', async () => {
  const store = fakeStore(), crypto = fakeCrypto()
  const deps = { mode: 'live', settings: S, store, crypto, shares: null, cryptoLab: lab([pos]), now: NOW }
  await runExecution(deps)
  await runExecution(deps)
  assert.equal(crypto.calls.length, 1)
  const row = store.rows.get(idemKey({ lab: 'daytrade', account: 'john', base: 'SOL', openedAt: pos.t, side: 'BUY' }))
  assert.equal(row.status, 'filled'); assert.equal(row.requested_aud, 25)
})
test('engine logs a guardrail rejection and never calls the exchange', async () => {
  const store = fakeStore(), crypto = fakeCrypto()
  await runExecution({ mode: 'live', settings: { ...S, kill_switch: true }, store, crypto, cryptoLab: lab([pos]), now: NOW })
  assert.equal(crypto.calls.length, 0)
  const row = [...store.rows.values()][0]
  assert.equal(row.status, 'rejected'); assert.match(row.reason, /kill switch/)
})
test('engine sells exactly what it bought when the lab closes the position', async () => {
  const store = fakeStore(), crypto = fakeCrypto()
  await runExecution({ mode: 'live', settings: S, store, crypto, cryptoLab: lab([pos]), now: NOW })
  store.orders.splice(0, store.orders.length, ...store.rows.values())
  await runExecution({ mode: 'live', settings: S, store, crypto, cryptoLab: lab([], [{ ...pos, exitPx: 101 }]), now: NOW + 3_600_000 })
  const sell = crypto.calls.find(c => c.side === 'SELL')
  assert.ok(sell); assert.ok(Math.abs(sell.amount - 25 / 150) < 1e-12)
})
test('daily cap counts orders placed earlier in the same run', async () => {
  const store = fakeStore(), crypto = fakeCrypto()
  const many = ['A', 'B', 'C', 'D', 'E'].map((b, i) => ({ ...pos, base: b, t: pos.t + i }))
  await runExecution({ mode: 'live', settings: S, store, crypto, cryptoLab: lab(many), now: NOW })
  assert.equal(crypto.calls.length, 4)                       // 4 × A$25 = A$100 cap
  assert.equal([...store.rows.values()].filter(r => r.status === 'rejected' && /cap/.test(r.reason)).length, 1)
  assert.equal(spent24h(store.orders, 'live', NOW), 100)
})

test('a buy whose expected gain does not beat the real round-trip cost is refused', () => {
  assert.equal(validateOrder(buy({ expected: 0.0005, cost: 0.03 }), ctx()).rule, 'cost')
  assert.equal(validateOrder(buy({ expected: 0.04, cost: 0.03 }), ctx()).ok, true)
  assert.equal(validateOrder(buy(), ctx()).ok, true)          // no estimate (e.g. a manual test): not blocked
})
test('live fill reports CoinSpot\'s 1% instant fee', async () => {
  const a = new CoinSpotAdapter({ mode: 'live', key: 'k', secret: 's', fetch: async () => ({ status: 200, text: async () => '{"status":"ok","amount":"0.00011148","total":"10"}' }) })
  const f = await a.placeOrder({ coin: 'BTC', side: 'BUY', aud: 10, rate: 88811.85, thresholdPct: 1 })
  assert.ok(Math.abs(f.feeAud - 0.099) < 0.001)
})

// ---------- one account per person
import { envFor, ownerOf, ownersFrom, keyPrefix, settingsFor } from '../api/_lib/exec/owners.js'
test('each person gets only their own keys and mode; nobody else falls back to John\'s', () => {
  const env = { COINSPOT_API_KEY: 'JK', COINSPOT_API_SECRET: 'JS', EXECUTION_MODE: 'live', COINSPOT_API_KEY_MARK: 'MK', COINSPOT_API_SECRET_MARK: 'MS' }
  assert.equal(envFor(env, 'john').COINSPOT_API_KEY, 'JK')
  assert.equal(envFor(env, 'john').EXECUTION_MODE, 'live')
  assert.equal(envFor(env, 'mark').COINSPOT_API_KEY, 'MK')
  assert.equal(envFor(env, 'mark').EXECUTION_MODE, undefined)            // → paper
  assert.equal(executionMode(envFor(env, 'mark')), 'paper')
  assert.equal(envFor({ COINSPOT_API_KEY: 'JK' }, 'mark').COINSPOT_API_KEY, undefined)
})
test('owners come from ADMIN_EMAILS by first name', () => {
  assert.equal(ownerOf('john.ahchee@gmail.com'), 'john')
  assert.equal(ownerOf('mark.a.mclean@live.com.au'), 'mark')
  assert.deepEqual(ownersFrom({ ADMIN_EMAILS: 'john.ahchee@gmail.com, mark.a.mclean@live.com.au' }).map(o => o.owner), ['john', 'mark'])
  assert.equal(keyPrefix('john'), ''); assert.equal(keyPrefix('mark'), 'mark~')
  assert.equal(settingsFor([], 'mark').max_order_aud, 25)
})
test('two people mirroring the same lab trade get separate orders, each tagged with its owner', async () => {
  const lab = { audPerUsd: 1.5, rules: [{ v: 1, id: 'r', rigor: { passedAll: true } }], accounts: { john: { positions: [{ base: 'SOL', t: NOW - 60_000, entryPx: 100, v: 1 }], closed: [] } } }
  const S = { ...ctx().settings, crypto_source_lab: 'daytrade', crypto_source_account: 'john' }
  const john = fakeStore(), mark = fakeStore()
  for (const [owner, st] of [['john', john], ['mark', mark]]) await runExecution({ owner, mode: 'paper', settings: S, store: st, crypto: fakeCrypto(), shares: null, cryptoLab: lab, shareLab: null, now: NOW })
  const jk = [...john.rows.keys()], mk = [...mark.rows.keys()]
  assert.equal(jk.length, 1); assert.equal(mk.length, 1)
  assert.ok(!jk[0].includes('~')); assert.ok(mk[0].startsWith('mark~daytrade:john:SOL:'))
  assert.equal(mark.rows.get(mk[0]).owner, 'mark')
})

// ---------- alerts
import { notify, orderAlert, alertsReady } from '../api/_lib/exec/notify.js'
test('alerts go only to the account owner, and are off until configured', async () => {
  assert.equal(alertsReady({ TELEGRAM_BOT_TOKEN: 't' }, 'mark'), false)
  assert.equal(alertsReady({ TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' }, 'mark'), false)      // never John's chat
  assert.equal(alertsReady({ TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' }, 'john'), true)
  const sent = []
  const r = await notify('mark', 'hi', { TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_CHAT_ID_MARK: '42' }, async (url, init) => { sent.push([url, JSON.parse(init.body)]); return { ok: true, json: async () => ({ ok: true }) } })
  assert.equal(r.ok, true); assert.equal(sent[0][1].chat_id, '42'); assert.ok(sent[0][0].includes('/botT/sendMessage'))
  assert.equal((await notify('mark', 'x', {})).ok, false)
})
test('alerts are for real fills and failures only (not paper, not blocks)', () => {
  const before = { mode: 'live', venue: 'coinspot', side: 'BUY', asset: 'SOL', requested_aud: 10, source: 'daytrade/john v6', stop_usd: 95 }
  assert.match(orderAlert('john', { status: 'filled', filled_rate: 150 }, before), /bought A\$10\.00 of SOL.*Stop-loss US\$95/s)
  assert.equal(orderAlert('john', { status: 'rejected' }, before), null)
  assert.equal(orderAlert('john', { status: 'paper_filled' }, { ...before, mode: 'paper' }), null)
  assert.match(orderAlert('john', { status: 'failed', reason: 'Insufficient funds' }, before), /FAILED.*Insufficient funds/)
  const sell = orderAlert('john', { status: 'filled', filled_rate: 165, filled_amount: 0.06 }, { ...before, side: 'SELL', parent_idem: 'b' }, () => ({ filled_rate: 150 }))
  assert.match(sell, /sold .* SOL at A\$165\.00 \(10\.0% vs the buy price/)
})
test('a real buy records its stop-loss and exit time for the watchdog', async () => {
  const lab = { audPerUsd: 1.5, rules: [{ v: 1, id: 'r', rigor: { passedAll: true } }], accounts: { john: { positions: [{ base: 'SOL', t: NOW - 60_000, entryPx: 100, stop: 95, exitT: NOW + 3_600_000, v: 1 }], closed: [] } } }
  const st = fakeStore()
  await runExecution({ mode: 'live', settings: { ...ctx().settings, crypto_source_lab: 'daytrade', crypto_source_account: 'john' }, store: st, crypto: fakeCrypto(), shares: null, cryptoLab: lab, shareLab: null, now: NOW })
  const row = [...st.rows.values()][0]
  assert.equal(row.stop_usd, 95); assert.ok(row.exit_by)
})

test('an admin whose address starts with "john" controls the original john account; others are unaffected', async () => {
  const { ownerOf, ownersFrom } = await import('../api/_lib/exec/owners.js')
  const env = { ADMIN_EMAILS: 'johnsmithson@example.com, mark.a.mclean@example.com' }
  assert.equal(ownerOf('johnsmithson@example.com', env), 'john')
  assert.equal(ownerOf('mark.a.mclean@example.com', env), 'mark')
  assert.deepEqual(ownersFrom(env).map(o => o.owner), ['john', 'mark'])
  // a real john.x@ address keeps the name, and then a johnny is a separate person
  const env2 = { ADMIN_EMAILS: 'john.x@example.com,johnny@example.com' }
  assert.equal(ownerOf('johnny@example.com', env2), 'johnny')
  assert.equal(ownerOf('sam@example.com', { ADMIN_EMAILS: 'sam@example.com', OWNER_ALIASES: 'sam=john' }), 'john')
})
