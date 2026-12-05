import type { EngineInterface, Register } from 'claude-code'

// Reads Claude's replies aloud, sentence by sentence as they stream in, with natural voices:
// Piper (offline), Microsoft Edge (online) or the Windows voices. A band above the prompt turns
// it on or off for this session, stops it, and picks the voice.
// The speaking is done by speaker/speaker.py: one speaker for the machine, fed through text
// files in <data>/queue, where <data> is ~/.claude/read-aloud.

const ALL_KEY = 'allSessions' // $.store: new sessions start with it on

type Paths = { data: string; queue: string; stop: string; beat: string; config: string; list: string; python: string; root: string }
type Voice = { id: string; label: string }

let paths: Paths | null = null
let voices: Voice[] = []
let voice = ''
let speed = 1
let setup: 'idle' | 'running' | 'failed' = 'idle'

const ON = { plugin: 'read-aloud', key: 'on' } as const
const MUTED = { plugin: 'read-aloud', key: 'muted' } as const // stopped until the next prompt

// Markdown to something worth hearing.
function plain(md: string): string {
  return md
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/^\s{0,3}#{1,6}\s*/, '')
    .replace(/^\s*>\s?/, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
    .replace(/^\s*\|?[-:\s|]+\|?\s*$/, '')
    .replace(/\|/g, ', ')
    .replace(/[A-Za-z]:[\\/][^\s,)]+/g, p => p.replace(/:\d+$/, '').split(/[\\/]/).pop() ?? p)
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/(^|\s)[*_](\S)/g, '$1$2')
    .replace(/(\S)[*_](?=\s|$|[.,!?;:])/g, '$1')
    .replace(/^-{3,}$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const tag = Math.random().toString(36).slice(2, 8) // this session's name in the queue
let seq = 0

async function where($: EngineInterface): Promise<Paths> {
  if (paths) return paths
  const env = await $.process.hookEnv()
  const home = (await $.process.run(['cmd.exe', '/d', '/c', 'echo %USERPROFILE%'])).stdout.trim().replace(/\\/g, '/')
  const data = `${home}/.claude/read-aloud`
  const root = (env.CLAUDE_PLUGIN_ROOT ?? '').replace(/\\/g, '/')
  paths = {
    data, root,
    queue: `${data}/queue`, stop: `${data}/stop.flag`, beat: `${data}/speaker.beat`,
    config: `${data}/config.json`, list: `${data}/voices.json`,
    python: `${data}/venv/Scripts/python.exe`,
  }
  return paths
}

async function exists($: EngineInterface, path: string) {
  try { await $.fs.stat(path); return true } catch { return false }
}

async function loadVoices($: EngineInterface) {
  const p = await where($)
  try { voices = JSON.parse(await $.fs.read(p.list)) } catch { voices = [] }
  try {
    const c = JSON.parse(await $.fs.read(p.config))
    voice = c.voice ?? ''
    speed = Number(c.speed) || 1
  } catch { voice = '' }
  if (!voice && voices.length) voice = voices[0]?.id ?? ""
}

async function pickVoice($: EngineInterface, step: number) {
  await loadVoices($)
  if (!voices.length) return
  const i = Math.max(0, voices.findIndex(v => v.id === voice))
  voice = voices[(i + step + voices.length) % voices.length]?.id ?? voice
  const p = await where($)
  let config: Record<string, unknown> = {}
  try { config = JSON.parse(await $.fs.read(p.config)) } catch {}
  await $.fs.write(p.config, JSON.stringify({ ...config, voice }, null, 1))
  $.ui.invalidate('ui.render')
}

// Speed in steps of 0.1, from 0.5 to 2.5; the speaker reads it for each sentence.
async function setSpeed($: EngineInterface, step: number) {
  await loadVoices($)
  speed = Math.min(2.5, Math.max(0.5, Math.round((speed + step) * 10) / 10))
  const p = await where($)
  let config: Record<string, unknown> = {}
  try { config = JSON.parse(await $.fs.read(p.config)) } catch {}
  await $.fs.write(p.config, JSON.stringify({ ...config, voice, speed }, null, 1))
  $.ui.invalidate('ui.render')
}

async function runSetup($: EngineInterface) {
  const p = await where($)
  setup = 'running'
  $.ui.invalidate('ui.render')
  const r = await $.process.run(
    ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', `${p.root}/speaker/setup.ps1`],
    { timeoutMs: 600000 },
  )
  setup = r.exitCode === 0 ? 'idle' : 'failed'
  if (r.exitCode !== 0) $.ui.log(`read-aloud setup failed: ${r.stderr.slice(-800)}`, { to: 'debug' })
  await loadVoices($)
  $.ui.invalidate('ui.render')
}

async function isOn($: EngineInterface): Promise<boolean> {
  const { value } = await $.state.get(ON)
  if (value !== undefined) return value
  return Boolean(await $.store.get(ALL_KEY))
}

async function ensureSpeaker($: EngineInterface) {
  const p = await where($)
  let fresh = false
  try {
    const beat = Number(await $.fs.read(p.beat))
    fresh = Date.now() - beat < 3000
  } catch {}
  if (!fresh) {
    await $.process.run(
      ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', `${p.root}/speaker/launch.ps1`],
      { timeoutMs: 15000 },
    )
  }
}

async function enqueue($: EngineInterface, text: string) {
  const said = plain(text)
  if (!said || !/[\p{L}\p{N}]/u.test(said)) return
  const p = await where($)
  seq += 1
  const name = `${String(Date.now()).padStart(14, '0')}-${String(seq).padStart(6, '0')}-${tag}`
  await $.fs.write(`${p.queue}/${name}.tmp`, said)
  await $.fs.rename(`${p.queue}/${name}.tmp`, `${p.queue}/${name}.txt`)
}

async function stopSpeaking($: EngineInterface) {
  const p = await where($)
  try { await $.fs.write(p.stop, '1') } catch {}
}

async function setOn($: EngineInterface, value: boolean) {
  await $.state.set(ON, value, { lasts: 'transcript' })
  if (!value) await stopSpeaking($)
}

async function say($: EngineInterface, text: string, started: { done: boolean }) {
  if ((await $.state.get(MUTED)).value) return
  if (!started.done) { started.done = true; await ensureSpeaker($) }
  await enqueue($, text)
}

export const register: Register = on => {
  // A new prompt lifts Stop; the typed commands still work and never reach Claude.
  on('prompt.submit', async ($, e, next) => {
    await $.state.set(MUTED, false)
    // Wake the speaker now, so the first sentence does not wait for it to start.
    if (await isOn($)) void ensureSpeaker($).catch(() => {})
    const cmd = String(e.text ?? '').trim().toLowerCase().replace(/[.!]+$/, '')
    if (cmd === 'tts on') { await setOn($, true); return { drop: 'Read aloud is on for this session.' } }
    if (cmd === 'tts off') { await setOn($, false); return { drop: 'Read aloud is off for this session.' } }
    if (cmd === 'tts all') { await $.store.set(ALL_KEY, true); await setOn($, true); return { drop: 'Read aloud is on for every new session.' } }
    if (cmd === 'tts none') { await $.store.set(ALL_KEY, false); await setOn($, false); return { drop: 'Read aloud is off for new sessions, and here.' } }
    if (cmd === 'tts stop' || cmd === 'shh') { await stopSpeaking($); return { drop: 'Stopped.' } }
    return next(e)
  })

  // Speak each sentence as soon as it is whole.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId || !(await isOn($))) return yield* next(e)

    let buf = ''
    let inFence = false
    let block = -1
    const started = { done: false }

    const line = async (l: string) => {
      if (/^\s*(```|~~~)/.test(l)) { inFence = !inFence; return }
      if (!inFence) await say($, l, started)
    }
    const drain = async (final: boolean) => {
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i)
        buf = buf.slice(i + 1)
        await line(l)
      }
      if (final) { const l = buf; buf = ''; await line(l); return }
      // Part of a line: let whole sentences go now, unless it is code or a table row.
      if (inFence || /^\s*(```|~~~|\|)/.test(buf)) return
      let cut = -1
      const re = /[.!?](?:["')\]*_]*)\s+/g
      let m
      while ((m = re.exec(buf))) cut = m.index + m[0].length
      if (cut > 0) { const s = buf.slice(0, cut); buf = buf.slice(cut); await say($, s, started) }
    }

    const stream = next(e)
    for await (const c of stream) {
      yield c
      if (c.kind !== 'text') continue
      try {
        if (c.index !== block) { if (block >= 0) buf += '\n'; block = c.index }
        buf += c.text
        await drain(false)
      } catch (err) {
        $.ui.log(`read-aloud: ${err}`, { to: 'debug' })
      }
    }
    try { await drain(true) } catch (err) { $.ui.log(`read-aloud: ${err}`, { to: 'debug' }) }
    return stream.result
  })

  // The band above the prompt.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const p = await where($)
    const ready = await exists($, p.python)
    if (!ready) {
      return (
        <Box>
          <Text dimColor>Read aloud needs its voices first. </Text>
          {setup === 'running'
            ? <Text dimColor>Setting up, this takes a few minutes...</Text>
            : <Button key="setup" label={setup === 'failed' ? 'Setup failed, try again' : 'Set up voices (about 270 MB)'} onPress={() => runSetup($)} />}
        </Box>
      )
    }
    if (!voices.length) await loadVoices($)
    const active = await isOn($)
    const all = Boolean(await $.store.get(ALL_KEY))
    const label = voices.find(v => v.id === voice)?.label ?? 'default voice'
    return (
      <Box>
        <Text dimColor>Read aloud: {active ? 'on' : 'off'} </Text>
        <Button key="toggle" label={active ? 'Turn off' : 'Turn on'} onPress={() => setOn($, !active)} />
        <Text> </Text>
        <Button key="stop" label="Stop" onPress={async () => { await $.state.set(MUTED, true); await stopSpeaking($) }} />
        <Text dimColor>  Voice: </Text>
        <Button key="prev" label="<" onPress={() => pickVoice($, -1)} />
        <Text> {label} </Text>
        <Button key="next" label=">" onPress={() => pickVoice($, 1)} />
        <Text dimColor>  Speed: </Text>
        <Button key="slower" label="-" onPress={() => setSpeed($, -0.1)} />
        <Text> {speed.toFixed(1)}x </Text>
        <Button key="faster" label="+" onPress={() => setSpeed($, 0.1)} />
        <Text> </Text>
        <Button
          key="all"
          label={all ? 'New sessions: on' : 'New sessions: off'}
          onPress={async () => { await $.store.set(ALL_KEY, !all); $.ui.invalidate('ui.render') }}
        />
      </Box>
    )
  })
}
