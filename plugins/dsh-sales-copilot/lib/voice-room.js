/**
 * Hands-free voice roleplay room.
 *
 * The one-shot `/meeting/voice-turn` hijacked dsh-live-captions, waited up to
 * 20s inside a single HTTP request, captured one line and always filed it as
 * the salesperson. This module replaces that with a real *conversation*:
 *
 *   - one background loop streams finalized mic lines from live-captions,
 *   - each user line is filed as sales or customer according to the meeting
 *     mode (the missing half of "我扮客户": there the AI is the salesperson),
 *   - the AI replies with the matching in-character turn (customer or seller),
 *   - the reply is spoken aloud with the existing Windows SAPI TTS engine,
 *   - the UI polls /voice-room/state and shows live transcripts + status.
 *
 * Only dsh-live-captions touches audio capture/ASR; we temporarily switch its
 * source to mic, start it, and restore the previous source/language on stop.
 */

const POLL_MS = 700
const MIN_LINE_LENGTH = 2
/**
 * The AI reply is played through the speakers while capture is mic-only, so the
 * mic hears its own playback and live-captions transcribes it as another user
 * turn. Without a guard the room replies to its own voice forever (see the
 * repeated "Let me confirm that..." lines in the bug report). A spoken reply
 * stays eligible for echo matching this long after we start saying it.
 */
const ECHO_WINDOW_MS = 120000
/**
 * Extra grace after a reply finishes playing, covering the ASR latency of the
 * final words reaching the caption stream. Captions seen in this window are
 * the AI's own voice and must not start a new turn.
 */
const ECHO_TAIL_MS = 1200
/** Minimum token-overlap ratio for treating a caption as the AI's own echo. */
const ECHO_OVERLAP = 0.8
/** Below this many tokens, overlap is not trustworthy; fall back to equality. */
const ECHO_MIN_TOKENS = 3

/** Detect the language of a recognised line: Latin script → en, CJK → zh. */
function detectLanguage(text) {
  const value = String(text ?? '')
  const cjk = (value.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length
  const latin = (value.match(/[a-zA-Z]/g) ?? []).length
  if (cjk === 0 && latin >= 2) return 'en'
  if (latin === 0 && cjk >= 1) return 'zh'
  // Mixed line: whichever script dominates.
  return latin > cjk * 2 ? 'en' : 'zh'
}

/** Lowercase, drop punctuation, collapse whitespace — for echo comparison. */
function normalizeForMatch(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[^\p{L}\p{N} ]/gu, '')
    .trim()
}

/** Latin words stay whole; CJK is compared character by character. */
function matchTokens(text) {
  return new Set(normalizeForMatch(text).match(/[a-z0-9]+|[\u3400-\u9fff\uf900-\ufaff]/g) ?? [])
}

/**
 * Is `heard` the microphone picking up a reply the AI just spoke aloud?
 * Containment catches cropped/prefixed echoes ("...exact number" vs
 * "...exact numbers", "How much, let me confirm..." vs "let me confirm...");
 * token overlap catches lightly mangled ASR. Exact equality also covers short
 * replies that are too small for a token-ratio test.
 */
function isEcho(heard, reply) {
  const a = normalizeForMatch(heard)
  const b = normalizeForMatch(reply)
  if (a === '' || b === '') return false
  if (a === b) return true
  if (Math.min(a.length, b.length) >= 12 && (a.includes(b) || b.includes(a))) return true
  const setA = matchTokens(a)
  const setB = matchTokens(b)
  if (setA.size < ECHO_MIN_TOKENS || setB.size < ECHO_MIN_TOKENS) return false
  let overlap = 0
  for (const token of setA) if (setB.has(token)) overlap += 1
  return overlap / Math.min(setA.size, setB.size) >= ECHO_OVERLAP
}

/** Is a freshly recognised line an echo of any reply spoken in the last few seconds? */
function isRecentEcho(current, text) {
  const cutoff = Date.now() - ECHO_WINDOW_MS
  current.recentReplies = current.recentReplies.filter((reply) => reply.at >= cutoff)
  return current.recentReplies.some((reply) => isEcho(text, reply.text))
}

export { isEcho, isRecentEcho }

export function createVoiceRoom({ store, meetingRunner, llm, tts, log, captionsGet, captionsPost, speakText, echoTailMs = ECHO_TAIL_MS }) {
  /** @type {{ meetingId: string, mode: string, speaker: string, language: string, since: number, deadline: number, seen: Set<number>, previous: object, busy: boolean, lastError: string|null, lastHeard: string, lastReply: string, replyLanguage: string, turns: number, recentlyEchoed: number, recentReplies: Array<{text: string, at: number}>, startedAt: string } | null} */
  let session = null
  let timer = null

  function state() {
    if (session === null) {
      return { running: false, supported: true, meetingId: '', heard: '', reply: '', error: null, turns: 0, echoed: 0, busy: false, tts: typeof tts?.state === 'function' ? tts.state() : null }
    }
    return {
      running: true,
      supported: true,
      meetingId: session.meetingId,
      speaker: session.speaker,
      mode: session.mode,
      heard: session.lastHeard,
      reply: session.lastReply,
      replyLanguage: session.replyLanguage,
      language: session.pinnedLanguage,
      error: session.lastError,
      busy: session.busy,
      turns: session.turns,
      echoed: session.recentlyEchoed,
      since: session.since,
      startedAt: session.startedAt,
      tts: typeof tts?.state === 'function' ? tts.state() : null,
    }
  }

  async function captureStatus() {
    const snapshot = (await captionsGet('/state?since=0')).state
    return String(snapshot?.status ?? 'idle')
  }

  async function start({ meeting, durationMs = 600000, language = 'auto' } = {}) {
    if (session !== null) return { ok: true, already: true, state: state() }
    if (meeting === null || typeof meeting?.id !== 'string') return { ok: false, error: '对练不存在' }

    let status = 'idle'
    try {
      status = await captureStatus()
    } catch (failure) {
      return { ok: false, error: `取不到字幕状态：${failure?.message ?? failure}` }
    }
    if (status !== 'idle') {
      return { ok: false, error: '实时字幕正在运行；语音对练需要独占麦克风，请先停止「实时」辅助再试' }
    }

    const snapshot = (await captionsGet('/state?since=0')).state
    const previous = {
      source: snapshot?.settings?.source ?? 'speaker',
      sourceLanguage: snapshot?.settings?.sourceLanguage ?? 'auto',
      targetLanguage: snapshot?.settings?.targetLanguage ?? 'zh',
      translate: snapshot?.settings?.translate ?? true,
    }
    // A pinned language makes SenseVoice far more accurate on short lines;
    // in auto mode we let ASR detect it and detect the reply language per line.
    const pinnedLanguage = language === 'en' || language === 'zh' ? language : 'auto'
    const asrLanguage = pinnedLanguage === 'auto' ? 'auto' : pinnedLanguage
    const mode = meeting.mode
    const speaker = mode === 'user-customer' ? 'customer' : 'sales'
    session = {
      meetingId: meeting.id,
      mode,
      speaker,
      pinnedLanguage,
      language: asrLanguage,
      since: 0,
      deadline: Date.now() + Math.min(Math.max(Number(durationMs) || 600000, 60000), 3600000),
      seen: new Set(),
      previous,
      busy: false,
      lastError: null,
      lastHeard: '',
      lastReply: '',
      replyLanguage: '',
      turns: 0,
      recentlyEchoed: 0,
      speakingUntil: 0,
      recentReplies: [],
      startedAt: new Date().toISOString(),
    }

    try {
      // Mic-only and a pinned source language (in auto mode let ASR decide).
      // Translation stays ON: the user wants the caption panel to show a
      // translation of what they say. The bundled free bridge handles it, and
      // we restore the exact previous translate/targetLanguage on stop.
      await captionsPost({
        action: 'settings',
        settings: { source: 'mic', sourceLanguage: asrLanguage },
      })
      if (previous.translate) {
        await captionsPost({
          action: 'settings',
          settings: { translate: true, targetLanguage: previous.targetLanguage },
        })
      }
      await captionsPost({ action: 'start' })
    } catch (failure) {
      const error = `开启麦克风失败：${failure?.message ?? failure}`
      log(`voice-room: ${error}`)
      session.lastError = error
      await stop({ silent: true })
      return { ok: false, error }
    }

    // Start the "since" marker at the current seq so a stale caption line from
    // before this session is never treated as the user's first utterance.
    try {
      const fresh = (await captionsGet('/state?since=0')).state
      const entries = Array.isArray(fresh?.entries) ? fresh.entries : []
      session.since = entries.reduce((max, entry) => Math.max(max, Number(entry?.seq) || 0), 0)
    } catch {
      // Non-fatal: the loop's dedup Set still prevents repeats.
    }

    schedule()
    log(`voice-room: started meeting=${meeting.id} mode=${mode} user=${speaker}`)
    return { ok: true, state: state() }
  }

  function schedule() {
    if (timer !== null) clearInterval(timer)
    timer = setInterval(() => {
      void tick().catch((error) => {
        if (session !== null) session.lastError = error?.message ?? String(error)
      })
    }, POLL_MS)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  async function tick() {
    const current = session
    if (current === null) return
    if (Date.now() > current.deadline) {
      log('voice-room: session timed out')
      await stop()
      return
    }
    if (current.busy) return

    let snapshot
    try {
      snapshot = (await captionsGet(`/state?since=${current.since}`)).state
    } catch (failure) {
      current.lastError = `字幕读取失败：${failure?.message ?? failure}`
      return
    }
    const status = String(snapshot?.status ?? 'idle')
    if (status === 'idle' || status === 'stopped' || status === 'error') {
      current.lastError = status === 'error' ? '语音识别出错，字幕已停止' : null
      await stop()
      return
    }

    const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : []
    const final = entries.find((entry) => {
      const seq = Number(entry?.seq)
      return entry?.draft !== true
        && Number.isFinite(seq)
        && seq > current.since
        && !current.seen.has(seq)
        && String(entry?.text ?? '').trim().length >= MIN_LINE_LENGTH
    })
    if (final === undefined) return

    const seq = Number(final.seq)
    current.since = seq
    current.seen.add(seq)
    const text = String(final.text).trim()
    current.lastHeard = text

    // The mic hears the AI reply played through the speakers and ASR files it
    // as another caption. Anything captured while the AI is speaking (or in the
    // tail just after) is its own voice, not the user — drop it before it can
    // become a bogus turn. This also catches cropped/partial echoes that the
    // token matcher cannot recognise on its own.
    if (Date.now() < (current.speakingUntil ?? 0)) {
      current.recentlyEchoed += 1
      current.lastError = null
      log(`voice-room: ignored caption during AI speech seq=${seq} "${text.slice(0, 40)}"`)
      return
    }
    // The mic picks up the AI reply spoken through the speakers. Drop that echo
    // instead of answering ourselves again — otherwise the room loops forever.
    if (isRecentEcho(current, text)) {
      current.recentlyEchoed += 1
      current.lastError = null
      log(`voice-room: ignored echoed AI line seq=${seq} "${text.slice(0, 40)}"`)
      return
    }
    current.busy = true
    current.lastError = null
    try {
      await handleLine(current, text)
    } catch (failure) {
      current.lastError = failure?.message ?? String(failure)
      log(`voice-room: turn failed: ${current.lastError}`)
    } finally {
      current.busy = false
    }
  }

  async function handleLine(current, text) {
    const meeting = store.getMeeting(current.meetingId)
    if (meeting === null) {
      await stop()
      return
    }
    // File the user's utterance under the role they are actually playing.
    const added = store.addMessage(meeting.id, {
      speaker: current.speaker,
      text,
      name: current.speaker === 'customer' ? '我（语音·客户）' : '我（语音·销售）',
    })
    let fresh = added.meeting
    current.turns += 1

    // Reply in the language the user actually spoke. In auto mode this is
    // detected from each line; a pinned zh/en setting still wins.
    const spokenLang = detectLanguage(text)
    const replyLang = current.pinnedLanguage === 'auto' ? spokenLang : current.pinnedLanguage
    current.replyLanguage = replyLang

    // The AI plays the opposite side: salesperson when the user plays customer,
    // customer when the user plays sales.
    const turn = current.mode === 'user-customer'
      ? await meetingRunner.salesTurn({ meeting: fresh, language: replyLang })
      : await meetingRunner.customerTurn({ meeting: fresh, language: replyLang })
    const replySpeaker = current.mode === 'user-customer' ? 'sales' : 'customer'
    const result = store.addMessage(fresh.id, {
      speaker: replySpeaker,
      text: turn.text,
      name: replySpeaker === 'sales' ? 'AI 销售' : turn.role?.name ?? '客户',
    })
    fresh = result.meeting
    current.lastReply = turn.text
    // Remember what we are about to say so the mic hearing it back is treated
    // as an echo, not as the user's next turn.
    current.recentReplies.push({ text: turn.text, at: Date.now() })
    if (current.recentReplies.length > 8) current.recentReplies.shift()
    if (typeof speakText === 'function') {
      // Speak the reply in the language it was actually written in. Await it:
      // while it plays, the mic will hear our own voice, so we must not fetch a
      // new caption or start another turn until playback has finished.
      const english = replyLang === 'en' || (replySpeaker === 'customer' && turn.role?.language === 'en')
      const voiceLang = english ? 'en' : 'zh'
      current.speakingUntil = Date.now() + 400
      try {
        await speakText(turn.text, voiceLang)
      } catch (failure) {
        current.lastError = `朗读失败：${failure?.message ?? failure}`
      } finally {
        // A short guard after playback covers the ASR latency of the tail of
        // the sentence, so a cropped echo is discarded instead of answered.
        current.speakingUntil = Date.now() + echoTailMs
      }
    }
    log(`voice-room: turn ${current.turns} heard="${text.slice(0, 40)}" replied="${turn.text.slice(0, 40)}"`)
  }

  /** Register speech produced outside the room (e.g. the panel's 朗读 button)
   *  so the mic does not mistake its echo for the user's next turn. */
  function noteSpoken(text, tailMs = echoTailMs) {
    if (session === null) return false
    const spoken = String(text ?? '').trim()
    if (spoken !== '') {
      session.recentReplies.push({ text: spoken, at: Date.now() })
      if (session.recentReplies.length > 8) session.recentReplies.shift()
    }
    session.speakingUntil = Date.now() + tailMs
    return true
  }

  async function stop({ silent = false } = {}) {
    const current = session
    if (current === null) return { ok: true, state: state() }
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    session = null
    try {
      await captionsPost({ action: 'stop' })
    } catch (failure) {
      if (!silent) log(`voice-room: stop capture failed: ${failure?.message ?? failure}`)
    }
    try {
      await captionsPost({ action: 'settings', settings: current.previous })
    } catch (failure) {
      log(`voice-room: restoring settings failed: ${failure?.message ?? failure}`)
    }
    log(`voice-room: stopped after ${current.turns} turns`)
    return { ok: true, state: state() }
  }

  return { start, stop, state, noteSpoken }
}
