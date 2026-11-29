/**
 * Regression test for the voice-room acoustic echo guard.
 *
 * The AI reply is spoken through the speakers while capture is mic-only, so the
 * mic hears the playback and live-captions transcribes it as another user turn.
 * isEcho decides whether a freshly recognised line is the AI's own voice.
 *
 *   node scripts/echo-test.mjs
 */
import { isEcho } from '../lib/voice-room.js'

let passed = 0
let failed = 0

function check(label, actual, expected) {
  const ok = actual === expected
  if (ok) passed += 1
  else failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  → ${actual}${ok ? '' : ` (expected ${expected})`}`)
}

const REPLY = 'Let me confirm that and get back to you with exact numbers.'

console.log('\n[1] real lines from the bug report must be recognised as echoes')
check('exact echo', isEcho('Let me confirm that and get back to you with exact numbers.', REPLY), true)
check('lower-case echo', isEcho('let me confirm that and get back to you with exact numbers', REPLY), true)
check('prefixed echo', isEcho('How much, let me confirm that and get back to you with exact numbers', REPLY), true)
check('ASR cropped echo', isEcho('Let me confirm that and get back to you with exact number', REPLY), true)
check('punctuation-only difference', isEcho('Let me confirm that, and get back to you with exact numbers!', REPLY), true)
check('lightly mangled ASR', isEcho('let me confirm and get back with exact numbers', REPLY), true)

console.log('\n[2] genuine user lines must NOT be suppressed')
check('unrelated question', isEcho('Can you give us a better price?', REPLY), false)
check('short greeting', isEcho('Hello', REPLY), false)
check('partial overlap only', isEcho('Let me confirm the delivery time', REPLY), false)
check('different numbers question', isEcho('how much does it cost', REPLY), false)

console.log('\n[3] Chinese replies')
check('exact Chinese echo', isEcho('标准版年费是六万八千元。', '标准版年费是六万八千元。'), true)
check('cropped Chinese echo', isEcho('标准版年费是六万八千', '标准版年费是六万八千元。'), true)
check('unrelated Chinese', isEcho('能对接我们的 ERP 吗', '标准版年费是六万八千元。'), false)

console.log('\n[4] degenerate inputs')
check('empty heard', isEcho('', REPLY), false)
check('empty reply', isEcho('Hello', ''), false)
check('whitespace-only', isEcho('   ', REPLY), false)

console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'}  passed=${passed} failed=${failed}\n`)
process.exit(failed === 0 ? 0 : 1)
