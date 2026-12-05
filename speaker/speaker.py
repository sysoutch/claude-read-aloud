"""The read-aloud speaker: one per machine, fed by the read-aloud mod.

It speaks the text files in <data>/queue in name order, staying with the session it last
spoke for while that session has more. While one sentence plays, the next ones are already
being turned into audio. <data>/stop.flag cancels what is playing and empties the queue.
<data>/config.json picks the voice: {"voice": "piper:en_US-lessac-medium", "speed": 1.0}.
It writes <data>/speaker.beat (epoch ms) about once a second and exits after a minute idle.

Voices:
  piper:<model>  offline neural voices, <data>/voices/<model>.onnx
  edge:<name>    Microsoft Edge online neural voices (the text goes to Microsoft)
  sapi:<name>    the Windows built-in voices
"""
import asyncio
import ctypes
import json
import os
import subprocess
import sys
import threading
import time
import traceback
import wave
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

DATA = Path(os.environ.get('READ_ALOUD_DATA') or Path.home() / '.claude' / 'read-aloud')
QUEUE = DATA / 'queue'
CACHE = DATA / 'cache'
VOICES = DATA / 'voices'
STOP = DATA / 'stop.flag'
BEAT = DATA / 'speaker.beat'
CONFIG = DATA / 'config.json'
LIST = DATA / 'voices.json'
LOG = DATA / 'speaker.log'
IDLE_EXIT = 60
PREPARE_AHEAD = 3
DEFAULT_VOICE = 'piper:en_US-lessac-medium'

EDGE_VOICES = [
    ('en-US-AvaMultilingualNeural', 'Ava'),
    ('en-US-AndrewMultilingualNeural', 'Andrew'),
    ('en-US-EmmaMultilingualNeural', 'Emma'),
    ('en-US-BrianMultilingualNeural', 'Brian'),
    ('en-US-JennyNeural', 'Jenny'),
    ('en-US-GuyNeural', 'Guy'),
    ('en-GB-SoniaNeural', 'Sonia, British'),
    ('en-GB-RyanNeural', 'Ryan, British'),
    ('en-AU-NatashaNeural', 'Natasha, Australian'),
]
PIPER_NAMES = {
    'en_US-lessac-medium': 'Lessac',
    'en_US-ryan-medium': 'Ryan',
    'en_GB-cori-medium': 'Cori, British',
    'en_GB-alan-medium': 'Alan, British',
}


def log(msg):
    try:
        with open(LOG, 'a', encoding='utf-8') as f:
            f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {msg}\n")
    except OSError:
        pass


def single_instance():
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.CreateMutexW(None, False, 'Local\\ClaudeReadAloudSpeaker')
    if kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
        sys.exit(0)
    return handle


def sapi_voices():
    try:
        out = subprocess.run(
            ['powershell.exe', '-NoProfile', '-Command',
             'Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | '
             'Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -like "en-*" } | ForEach-Object { $_.VoiceInfo.Name }'],
            capture_output=True, text=True, timeout=20, creationflags=0x08000000)
        return [v.strip() for v in out.stdout.splitlines() if v.strip()]
    except Exception:
        return []


def write_voice_list():
    voices = []
    order = list(PIPER_NAMES)
    for model in sorted((p.stem for p in VOICES.glob('*.onnx')), key=lambda m: (order.index(m) if m in order else 99, m)):
        name = PIPER_NAMES.get(model) or model.split('-')[1].replace('_', ' ').title()
        voices.append({'id': f'piper:{model}', 'label': f'{name} (offline)'})
    try:
        import edge_tts  # noqa: F401
        voices += [{'id': f'edge:{v}', 'label': f'{n} (online)'} for v, n in EDGE_VOICES]
    except ImportError:
        pass
    for v in sapi_voices():
        voices.append({'id': f'sapi:{v}', 'label': f"{v.replace('Microsoft ', '').replace(' Desktop', '')} (Windows)"})
    LIST.write_text(json.dumps(voices, indent=1), encoding='utf-8')
    return voices


def config():
    try:
        c = json.loads(CONFIG.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        c = {}
    return c.get('voice') or DEFAULT_VOICE, float(c.get('speed') or 1.0)


# --- turning text into audio -------------------------------------------------------------

_piper = {}
_piper_lock = threading.Lock()


def piper_wav(model, text, speed, out):
    with _piper_lock:
        _piper_wav(model, text, speed, out)


def _piper_wav(model, text, speed, out):
    try:
        from piper_tts import PiperVoice
    except ImportError:
        from piper import PiperVoice
    voice = _piper.get(model)
    if voice is None:
        voice = _piper[model] = PiperVoice.load(str(VOICES / f'{model}.onnx'))
    with wave.open(str(out), 'wb') as w:
        try:  # piper-tts 1.3+
            try:
                from piper_tts import SynthesisConfig
            except ImportError:
                from piper import SynthesisConfig
            voice.synthesize_wav(text, w, syn_config=SynthesisConfig(length_scale=1 / speed))
        except ImportError:
            voice.synthesize(text, w, length_scale=1 / speed)


def edge_mp3(name, text, speed, out):
    import edge_tts
    rate = f'{round((speed - 1) * 100):+d}%'
    asyncio.run(edge_tts.Communicate(text, name, rate=rate).save(str(out)))


def sapi_wav(name, text, speed, out):
    src = out.with_suffix('.txt')
    src.write_text(text, encoding='utf-8')
    rate = max(-10, min(10, round((speed - 1) * 10)))
    script = (
        'Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; '
        f'$s.SelectVoice("{name}"); $s.Rate = {rate}; $s.SetOutputToWaveFile("{out}"); '
        f'$s.Speak([IO.File]::ReadAllText("{src}")); $s.Dispose()')
    subprocess.run(['powershell.exe', '-NoProfile', '-Command', script], timeout=120, creationflags=0x08000000)
    src.unlink(missing_ok=True)


def synthesize(text, n):
    voice, speed = config()
    engine, _, name = voice.partition(':')
    try:
        if engine == 'edge':
            out = CACHE / f'{n}.mp3'
            edge_mp3(name, text, speed, out)
        elif engine == 'sapi':
            out = CACHE / f'{n}.wav'
            sapi_wav(name, text, speed, out)
        else:
            out = CACHE / f'{n}.wav'
            piper_wav(name if (VOICES / f'{name}.onnx').exists() else DEFAULT_VOICE.split(':')[1], text, speed, out)
        return out
    except Exception as e:
        log(f'{voice} failed ({e!r}); falling back to Piper')
        out = CACHE / f'{n}.wav'
        piper_wav(DEFAULT_VOICE.split(':')[1], text, speed, out)
        return out


# --- playing it --------------------------------------------------------------------------

winmm = ctypes.windll.winmm


def mci(cmd):
    buf = ctypes.create_unicode_buffer(256)
    winmm.mciSendStringW(cmd, buf, 255, None)
    return buf.value


def play(path, stopped):
    alias = 'readaloud'
    mci(f'close {alias}')
    mci(f'open "{path}" type mpegvideo alias {alias}')
    mci(f'play {alias}')
    try:
        while mci(f'status {alias} mode') == 'playing':
            if stopped():
                mci(f'stop {alias}')
                return
            time.sleep(0.03)
    finally:
        mci(f'close {alias}')
        try:
            path.unlink()
        except OSError:
            pass


# --- the loop ----------------------------------------------------------------------------

class Speaker:
    def __init__(self):
        self.ready = deque()  # (generation, future of the audio path), in speaking order
        self.generation = 0
        self.lock = threading.Lock()
        self.session = ''
        self.last_work = time.time()
        self.n = 0

    def take_next(self):
        files = sorted(QUEUE.glob('*.txt'))
        if not files:
            return None
        same = [f for f in files if f.stem.endswith('-' + self.session)]
        f = (same or files)[0]
        self.session = f.stem.rsplit('-', 1)[-1]
        try:
            text = f.read_text(encoding='utf-8')
            f.unlink()
        except OSError:
            return None
        return text

    def check_stop(self):
        if not STOP.exists():
            return False
        try:
            STOP.unlink()
        except OSError:
            pass
        with self.lock:
            self.generation += 1
            while self.ready:
                _, job = self.ready.popleft()
                job.add_done_callback(lambda j: j.exception() or j.result().unlink(missing_ok=True))
        for f in QUEUE.glob('*.txt'):
            f.unlink(missing_ok=True)
        return True

    def preparer(self):
        # Several sentences are prepared at once (online voices take a second or more each);
        # they still play in order, as the futures sit in the queue in order.
        pool = ThreadPoolExecutor(PREPARE_AHEAD)
        while True:
            try:
                if len(self.ready) >= PREPARE_AHEAD:
                    time.sleep(0.03)
                    continue
                text = self.take_next()
                if text is None:
                    time.sleep(0.04)
                    continue
                self.n += 1
                job = pool.submit(synthesize, text.strip(), self.n)
                with self.lock:
                    self.ready.append((self.generation, job))
                self.last_work = time.time()
            except Exception:
                log(traceback.format_exc())
                time.sleep(0.5)

    def run(self):
        threading.Thread(target=self.preparer, daemon=True).start()
        last_beat = 0
        while True:
            now = time.time()
            if now - last_beat >= 1:
                BEAT.write_text(str(int(now * 1000)), encoding='utf-8')
                last_beat = now
            self.check_stop()
            item = None
            with self.lock:
                if self.ready:
                    item = self.ready.popleft()
            if item is None:
                busy = any(QUEUE.glob('*.txt'))
                if not busy and now - self.last_work > IDLE_EXIT:
                    break
                time.sleep(0.03)
                continue
            gen, job = item
            while not job.done():
                if self.check_stop():
                    break
                time.sleep(0.02)
            if gen != self.generation or not job.done():
                job.add_done_callback(lambda j: j.exception() or j.result().unlink(missing_ok=True))
                continue
            try:
                path = job.result()
            except Exception:
                log(traceback.format_exc())
                continue
            log(f'play {path.name}')
            play(path, self.check_stop)
            self.last_work = time.time()


def main():
    for d in (QUEUE, CACHE, VOICES):
        d.mkdir(parents=True, exist_ok=True)
    if '--list' in sys.argv:
        print(json.dumps(write_voice_list(), indent=1))
        return
    if '--say' in sys.argv:  # a quick test: speak the rest of the arguments now
        text = ' '.join(sys.argv[sys.argv.index('--say') + 1:])
        audio = synthesize(text, 'test')
        play(audio, lambda: False)
        return
    if '--file' in sys.argv:  # write the audio for a test: --file <out> <text>
        i = sys.argv.index('--file')
        audio = synthesize(' '.join(sys.argv[i + 2:]), 'test')
        Path(sys.argv[i + 1]).write_bytes(audio.read_bytes())
        audio.unlink(missing_ok=True)
        return
    _mutex = single_instance()
    for f in CACHE.glob('*'):
        f.unlink(missing_ok=True)
    log(f'speaker start pid {os.getpid()}')
    threading.Thread(target=write_voice_list, daemon=True).start()
    try:
        Speaker().run()
    finally:
        BEAT.unlink(missing_ok=True)
        log(f'speaker idle, exit pid {os.getpid()}')


if __name__ == '__main__':
    main()
