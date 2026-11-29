/**
 * Regression tests for the realtime FAQ card logic.
 *
 * Covers two reported behaviours:
 *  1. A garbled ASR original must still match via the caption's clean machine
 *     translation ("FAQ 匹配消失" when the customer speaks Chinese).
 *  2. Enabling AI assistance must never remove an FAQ match from a card — the
 *     AI answer is additive.
 *
 *   node scripts/realtime-test.mjs
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Store } from '../index.js'
import { createRealtime } from '../lib/realtime.js'

const store = new Store(mkdtempSync(join(tmpdir(), 'copilot-rt-test-')), () => {})
let askCalls = 0
const llm = {
  available: () => true,
  describe: () => ({ available: true, provider: 'test', model: 'test-model' }),
  ask: async () => {
    askCalls += 1
    return '{"zh":"AI 要点","en":"AI line"}'
  },
  parseJson: (s) => JSON.parse(s),
}

let passed = 0
let failed = 0
function check(label, ok, detail) {
  if (ok) passed += 1
  else failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  → ${JSON.stringify(detail)}`}`)
}

let seq = 0
function card(entry) {
  const rt = createRealtime({ store, llm, log: () => {}, getOrigin: () => 'http://127.0.0.1:1' })
  // Feed one entry through the real polling/ingest path without opening a socket.
  const row = { seq: (seq += 1), at: new Date().toISOString(), draft: false, ...entry }
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ state: { status: 'running', session: { id: 's' }, entries: [row] } }),
  })
  rt.start()
  return new Promise((resolve) => {
    setTimeout(() => {
      const items = rt.snapshot().items
      void rt.stop()
      resolve(items[0])
    }, 1200)
  })
}

console.log('\n[1] garbled ASR original matches via clean translation')
const viaTrans = await card({ text: 'How do you keep our data sec', translation: '您如何保证我们的数据安全' })
check('matched via translation', viaTrans.matched === true, viaTrans)
check('FAQ matched the right question', /数据安全/.test(viaTrans.faq?.question ?? ''), viaTrans.faq)

console.log('\n[2] AI assist keeps the FAQ match (additive, not replacing)')
askCalls = 0
let aiCard = null
{
  const rt = createRealtime({ store, llm, log: () => {}, getOrigin: () => 'http://127.0.0.1:2' })
  const row = { seq: (seq += 1), at: new Date().toISOString(), draft: false, text: '标准版多少钱', translation: 'how much' }
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ state: { status: 'running', session: { id: 's' }, entries: [row] } }),
  })
  rt.setAi(true)
  rt.start()
  await new Promise((resolve) => setTimeout(resolve, 1300))
  aiCard = rt.snapshot().items[0]
  await rt.stop()
}
check('FAQ still matched with AI on', aiCard?.matched === true && !!aiCard?.faq, aiCard)
check('AI answer present too', aiCard?.aiState === 'done' && !!aiCard?.ai, aiCard)
check('the model was actually called', askCalls === 1, askCalls)

console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'}  passed=${passed} failed=${failed}\n`)
process.exit(failed === 0 ? 0 : 1)
