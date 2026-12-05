# Read Aloud for Claude Code

Read Aloud is a Claude Code mod that reads Claude's replies aloud while they stream in, one sentence at a time, with natural-sounding voices. It works in the Claude desktop app's Code tab and in the terminal on Windows.

## What it does

- **Speaks as the text appears.** Each sentence is read as soon as Claude has finished writing it, including the short notes Claude writes between steps. Code blocks are skipped, links are read as "a link", and file paths as just the file name.
- **A band above the prompt** with:
  - **Turn on / Turn off**: read-aloud for this session.
  - **Stop**: cuts off what is being read; it stays quiet until your next message.
  - **Voice < >**: steps through the voices.
  - **Speed - +**: slower or faster, from 0.5x to 2.5x in steps of 0.1.
  - **New sessions: on/off**: whether new sessions start with it on.
- **Typed commands**, which never reach Claude: `tts on`, `tts off`, `tts all`, `tts none`, `tts stop` (or `shh`).
- **One voice at a time.** One speaker serves every session on the computer and finishes one session's reply before moving on to the next.

## Voices

| Kind | Voices | Notes |
| --- | --- | --- |
| Offline (Piper) | Lessac, Ryan, Cori (British), Alan (British) | Natural neural voices that run on your computer. Nothing leaves it. Lessac is the default. |
| Online (Microsoft Edge) | Ava, Andrew, Emma, Brian, Jenny, Guy, Sonia, Ryan (British), Natasha (Australian) | The best quality, but **the text of each reply is sent to Microsoft's Edge read-aloud service.** Pick an offline voice if that matters to you. |
| Windows | Whatever English voices Windows has installed (usually Zira) | Built in, robotic. |

If an online voice fails (no network), that sentence is read with Lessac instead.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install read-aloud --marketplace sysoutch/claude-read-aloud
```

Answer `y` to add the marketplace, then pick a scope. The mod then also loads in the desktop app's Code tab.

The first time, the band shows **Set up voices (about 270 MB)**. Press it once, and it sets up a Python environment with [Piper](https://github.com/OHF-Voice/piper1-gpl) and [edge-tts](https://github.com/rany2/edge-tts), and downloads the four Piper voices from [Hugging Face](https://huggingface.co/rhasspy/piper-voices). This takes a few minutes. You can also run it yourself:

```powershell
powershell -ExecutionPolicy Bypass -File speaker\setup.ps1
```

### Requirements

- Windows 10 or 11
- Python 3.12 (the `py` launcher or `python` on the PATH). Piper's onnxruntime lags new Python releases, so 3.12 is the safe pick.
- Claude Code with mods (hooks modules)

## How it works

- `hooks/register.tsx` is the mod. It watches Claude's reply as it streams (`turn.step`), cuts it into sentences, turns the markdown into plain speech, and writes each sentence as a small text file into `%USERPROFILE%\.claude\read-aloud\queue`.
- `speaker/speaker.py` is the speaker. It is started hidden through WMI (`speaker/launch.ps1`), so it outlives the hook that started it. A named mutex keeps it to one copy. It prepares the next sentences while the current one plays, plays them in order with Windows' own media player (MCI), and exits after a minute with nothing to say.
- `%USERPROFILE%\.claude\read-aloud` holds the Python environment, the voices, the queue, `config.json` (the voice and its `speed`, 1.0 by default) and `speaker.log`.

To uninstall, remove the plugin and delete `%USERPROFILE%\.claude\read-aloud`.

## License

MIT
