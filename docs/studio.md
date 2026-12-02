# Studio: animated video channels

AgentOS Studio turns a project into an **animation channel**. The same control plane that runs a
software team (PM, tasks, reviews, approvals, runs, guardrails) runs a production crew that takes
an episode from idea to a publish-ready file, with you approving at the gates that matter.

```
Channel (project, kind=studio)
 ├ docs: bible, style guide, pronunciation dictionary, pipeline
 ├ crew: Producer (PM) · Writer · Fact Checker · Art Director/Animator · Sound Designer · Editor/Publisher
 └ Episode EP05 (epic)
     ├ idea ✋ → research → script ✋ → storyboard ✋ → voice → visuals → preview ✋ → final → package ✋
     │   each stage is a task: assigned to a crew member, reviewed, merged on its own branch
     ├ media: previews, stills, voice tracks, thumbnails (uploaded by the runner, played in the dashboard)
     └ licenses: every third-party asset with its license
```

## Concepts

| Studio | AgentOS |
|---|---|
| Channel | Project with `kind = "studio"` and studio settings (`project.studio`) |
| Bible, style guide, dictionary | Project docs (`read_doc`); the pipeline is mirrored to the `pipeline` doc |
| Episode | Epic. Its title starts with the episode code (`EP05 Goosebumps Have a Second Job`) |
| Stage | Task with `stage` (e.g. `P4`) and `gate`; each stage depends on the previous one |
| Gate ✋ | Approval of kind `gate`, opened when a gated stage passes review. Approve → the stage merges and the next starts. Reject with notes → back to the assignee |
| Full auto | `gateMode: "auto"` while the project is **Autonomous**: gates pass by themselves and a decision is logged for later review |
| Render queue | Runs on a runner (with live logs, retries and hand-back on failure) |
| Asset library, version history | The channel's git repository (branch per stage) plus registered media |

## Pipeline

The default pipeline has nine stages (see `DEFAULT_PIPELINE` in `server/src/services/studio.ts`). A
channel replaces it with its own, for example a P0–P12 process, in its studio settings:

```jsonc
// PATCH /api/projects/:id/studio
{
  "pipeline": [
    { "key": "P0", "title": "Idea & package", "role": "producer", "gate": true,
      "description": "… {dir} expands to the episode folder …", "acceptance": "…" },
    { "key": "P1", "title": "Research", "role": "writer", "reviewer": "factcheck", "gate": false, "description": "…", "acceptance": "…" }
  ],
  "gateMode": "manual",                 // or "auto"
  "episodeDir": "episodes/{code}-{slug}",
  "tts": { "provider": "kokoro", "voice": "af_heart", "speed": 1, "lang": "a" },
  "render": { "previewHeight": 540, "finalHeight": 1080, "fps": 30, "aspect": "16:9" },
  "loudness": { "integratedLufs": -14, "truePeakDb": -1, "lra": 11 },
  "imageApi": { "enabled": false, "provider": null },   // paid image generation stays off: art is SVG in code
  "maxUploadMb": 1024
}
```

`role` and `reviewer` are crew handles. Creating a channel creates the Producer plus every role the
pipeline uses.

## Agent tools (MCP, studio projects only)

| Tool | Purpose |
|---|---|
| `get_studio_config` | Pipeline, gates, voice, render and loudness settings, CLI usage |
| `register_media` | Register a file in the worktree (video, audio, image, subtitles). The runner uploads it when the run ends; `upload=false` records only the runner path (for huge finals) |
| `list_media` | Media of a task or a whole episode |
| `log_asset_license` | Log a music/SFX/font/image asset and its license before using it. "Unknown" or "all rights reserved" is refused |
| `list_asset_licenses` | Licenses of an episode or the channel |

## The `agentos-studio` toolkit

The runner puts `studio/bin` on `PATH` for studio runs, so agents call `agentos-studio` from their
shell (Git Bash on Windows works too). Every command prints JSON.

```
agentos-studio doctor
agentos-studio tts --lines voice/lines.json --out voice [--dict pronunciations.json] [--voices voices.json]
agentos-studio captions --timings voice/timings.json --out voice/captions.srt
agentos-studio lipsync --timings voice/timings.json --out voice/visemes.json
agentos-studio audio mix --voice voice/voice.wav --music music/bed.mp3 --duck --sfx sfx.json --out mix.wav
agentos-studio audio loudnorm --in mix.wav --out mix.norm.wav --lufs -14 --tp -1
agentos-studio preview --in render/final.mp4 --out render/preview.mp4 --height 540
agentos-studio mux --video render/final.mp4 --audio mix.norm.wav --subs voice/captions.srt --out out/EP05.mp4
```

- **TTS providers** are pluggable. Built in: `kokoro` (default, local and free), `elevenlabs`
  (paid, optional), `test-tone` (no speech; for dry runs). Any module whose default export
  implements `TtsProvider` (`studio/src/tts/provider.ts`) works too: `--provider ./my-tts.mjs`.
  Lines are cached by content, so editing one line re-synthesizes only that line.
- **Pronunciation dictionary**: `{ "Moona": { "ipa": "mˈunə" }, "MoonaLab": "Moona Lab" }`. IPA is
  passed to Kokoro as inline phonemes; other providers get the respelling. Captions always show the
  script's original words.
- **Lip-sync** cues use Rhubarb Lip Sync's format (mouth shapes A–H, X). With `rhubarb` on PATH they
  come from the audio; otherwise from word timings.
- **Loudness** is a two-pass EBU R128 `loudnorm` (YouTube plays back at about −14 LUFS).

## Runner setup (e.g. a Windows PC with the render environment)

1. Install Node 22.13+, Git for Windows, the Claude Code CLI and ffmpeg (on `PATH`).
2. Kokoro: `pip install kokoro soundfile` (and espeak-ng). If that Python is not the default one,
   set `AGENTOS_STUDIO_PYTHON=C:\path\to\python.exe` before starting the runner.
3. Optional: Rhubarb Lip Sync on `PATH` (or `AGENTOS_STUDIO_RHUBARB`), Manim/Remotion as your
   channel uses them.
4. Build AgentOS (`npm run build`) and start the runner: `node server/dist/cli.js runner --server https://your-agentos --token …`.
5. Run `agentos-studio doctor` (from `studio/bin`) to check the machine.

Variables named `AGENTOS_STUDIO_*` on the runner reach studio agents. To expose anything else (for
example a TTS provider key), list it in `AGENTOS_STUDIO_ENV=ELEVENLABS_API_KEY,…`. Agents can read
what you expose, so only list keys you accept them seeing. Claude credentials are never passed.

Windows runners now pass the system variables child processes need (`SystemRoot`, `PATHEXT`,
`APPDATA`, `TEMP`, …, and `CLAUDE_CODE_GIT_BASH_PATH`).

Uploads go to the control plane's data directory (`<data>/media/<project>/`). If nginx sits in front,
raise `client_max_body_size` to at least `maxUploadMb`. Files over the limit stay on the runner and
show their runner path.

## Dashboard

- **Episodes** tab: every episode with its stage chips (✋ = gate, amber ring = waiting for you),
  media gallery, a gate-mode switch (I approve / Full auto), new-episode form (start at any stage, e.g.
  when the outline already exists) and the asset license log.
- **Approvals**: gate cards play the stage's videos, images and audio inline.
- **Task drawer**: media of the stage.
- **New channel** (clapperboard icon next to Projects).

## API

| Method | Path | |
|---|---|---|
| GET | `/api/studio/presets` | Crew roles, default pipeline and settings |
| POST | `/api/studio/channels` | Create a channel (`name`, `account_id`, `repo_url`, `studio`, `docs`) |
| GET/PATCH | `/api/projects/:id/studio` | Studio settings |
| GET/POST | `/api/projects/:id/episodes` | List / create episodes (`title`, `code`, `brief`, `start_stage`) |
| GET | `/api/episodes/:epicId` | One episode with stages, gates and media counts |
| GET | `/api/tasks/:id/media`, `/api/projects/:id/media` | Media lists |
| GET | `/api/media/:id/file` | The file, with HTTP range support |
| GET | `/api/projects/:id/licenses` | Asset licenses |
| GET | `/api/runner/v1/runs/:id/media` | Runner: what to upload after a run |
| PUT | `/api/runner/v1/media/:id` | Runner: upload (application/octet-stream) |
| POST | `/api/runner/v1/media/:id/local` · `/failed` | Runner: kept locally / failed |

## Not in this version yet

Timeline editor, Shorts auto-cut, multi-language versions, publishing calendar, analytics import
and the 80/20 learning loop are planned on top of this foundation.
