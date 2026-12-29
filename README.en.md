<div align="center">

<img src="apps/web/public/plein-icon.png" width="112" alt="Plein" />

# Plein

**Open-source AI infinite canvas where stories unfold.**<br/>
Start from a single idea, lay out the script, storyboard, shots and voiceover on the canvas, and finish your work together with an AI agent.

[![CI](https://github.com/hoobnn/plein/actions/workflows/ci.yml/badge.svg)](https://github.com/hoobnn/plein/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/hoobnn/plein)](https://github.com/hoobnn/plein/releases)
![Platform](<https://img.shields.io/badge/platform-macOS%20(Apple%20silicon)%20%7C%20self--hosted-lightgrey>)

[简体中文](README.md) · **English**

[Website](https://plein.ikuyu.com/en/) · [Quick start](#quick-start) · [Features](#features) · [Docs](#docs) · [Contributing](CONTRIBUTING.md)

</div>

Plein is an open-source (AGPL-3.0) AI short-drama creation tool built around an infinite canvas: idea, script, characters, storyboard, shot images, video, voiceover and the final cut are all wired-up nodes that you can inspect, edit and re-run one at a time. It ships as a macOS (Apple silicon) desktop app and can also be self-hosted with Docker; your data stays on your machine, and generation uses your own accounts on Volcengine Ark, Doubao Speech, Alibaba Cloud Model Studio, MiniMax, OpenAI and DeepSeek.

> [!NOTE]
> Plein is in a **testing and iteration phase**; the latest release for macOS (Apple silicon) is on [Releases](https://github.com/hoobnn/plein/releases/latest). The full pipeline has been verified end to end on real platforms (Alibaba Cloud Model Studio, Doubao Speech, MiniMax), but the data format and interactions may still change between versions, so export project packages regularly for important work.
>
> The app UI and most docs are currently in Simplified Chinese only.

![Canvas: storyboard frames, videos and line-by-line voiceover for each shot](docs/images/canvas.png)

## Why Plein

- **The pipeline is on the canvas**: script, character cards, storyboard, shot images, videos, voiceover and the sequence are all wired-up nodes on the canvas. No black boxes. Change one step and you can see exactly what downstream needs a re-run.
- **Change one thing, redo only that**: after editing the script, a line or a character, "View impact" lists the affected shots with suggestions, redoes only what you tick and leaves everything else as is. Before generating you can see the exact prompt and reference images sent to the model.
- **Review before you spend**: templates only lay out the structure without calling models. Each generator shows the selected model's configured cost estimate before a single-node run; review the storyboard and shot images first, then generate videos and voiceover in batches, swapping candidates, regenerating, or replacing any shot manually.
- **Your data stays yours**: the SQLite database and assets live on the machine running Plein. API keys stay on the server and never enter the canvas or the browser.
- **Multiple model platforms out of the box**: Volcengine Ark, Doubao Speech, Alibaba Cloud Model Studio (Bailian), MiniMax, OpenAI and DeepSeek are built in, and node parameters adapt to the selected model; more platforms can be added via plugins.
- **Let AI operate the canvas**: the built-in agent "Xiaoman" reads the canvas, creates nodes, batch-generates the storyboard and processes media. You can also hand the work to a locally signed-in Claude Code / Codex, or let Cursor and Claude Desktop drive the canvas over MCP.

## Features

### Canvas

- Infinite canvas rendered with PixiJS (WebGL) on a Yjs document model: undo / redo, survives refresh and restart, syncs across tabs
- Drag, paste or import whole folders of images, videos, audio, Markdown, TXT and DOCX; custom video and audio players
- Minimap, frame navigation, layers panel, Story / Subjects / Shots / Film pages, auto-arrange, multi-select toolbar, ⌘K command palette, light / dark themes

### Generation nodes

- Text, image, video, voiceover and music nodes; forms are generated from the selected model, 9 aspect ratios
- Video modes: text-to-video, first frame, first + last frame or multimodal reference (image / video / audio), with candidate count and synced audio
- Region edit: box-select or paint an area for native mask repainting while keeping the rest unchanged (Bailian Wanx image edit)
- Continue a shot: branch the next shot from the last frame or any second of a video, keeping model and aspect ratio; one-click first-frame refresh when the parent video is regenerated
- Storyboard groups: number, reorder and auto-layout images in a frame, then stitch them locally into a pixel-labelled collage; grid splits form a group automatically
- Shot and style bar: prompt presets for camera move, shot size, angle, lighting and style, with conflict warnings and reusable style cards
- `@` references character / scene / prop / style cards in prompts (with duplicate-name disambiguation); `/` at line start applies presets such as three-view turnaround, expression grid, multi-angle and four-panel story
- Set a default model per capability in Settings and override per node; enabling a new platform never switches existing models
- Prompt enhancement and translation; every run keeps candidates and history, and downstream only uses the adopted version
- AI image refinement: native upscaling / outpainting with Bailian and transparent subject layers with Seedream

### Short drama pipeline

- Five pages take a short film end to end: write and split the script into shots (Story), define characters, scenes and props (Subjects), confirm shot images (Images) and videos (Videos) with background regeneration, then add voiceover, music and subtitles and export (Film)
- Add, remove, duplicate and drag shots at any time; regenerate, revise with instructions or upload replacements; reuse characters across episodes and fill in missing images, videos and voiceover in batch
- Everything is also nodes and links on the canvas for free exploration and dependency inspection
- 3D composition (experimental): block out characters, poses, props and camera angles with motion previsualization, capture immutable reference screenshots for shots, and exchange scenes / renders with Blender
- Five-track editing timeline (picture, dialogue, SFX, music, subtitles) with in / out points, per-clip transitions and speed, music ducking, loudness normalization, subtitle styles and in-browser preview
- Server-side ffmpeg export to MP4 (9:16 / 16:9, 1080p / 720p) with burned-in Chinese subtitles, speech-recognition timing alignment and sentence-by-sentence editing
- Export editing projects (OTIO / FCPXML / SRT) packaged with their assets

### Media processing

- Image: crop, rotate, mirror, grid split
- Video: trim, speed change, extract frames to the library, split audio / video, local region patch and clip replacement
- Audio: trim, manual split (with intervals prepared from speech recognition), pitch-preserving speed change

Every operation creates a new asset with provenance recorded; originals are never modified. The "Media tools" menu groups local processing, AI drafts and prompt recipes, supports multi-select batch runs, and never calls models automatically when creating AI drafts.

### Projects and asset library

- One project can hold multiple canvases; local installations can assign a [project folder](docs/guide/data-maintenance.md#设置项目目录) to mirror canvases and referenced assets
- [Online canvas sync](docs/guide/external-canvases.md) supports Jimeng's all-in-one and short drama canvases as well as Kling AI Canvas, mapping subjects and timelines to native Plein nodes with diffing, asset transfer and conflict resolution
- Settings → Data and backups covers scheduled / manual backups, restore, storage stats, unused asset recycling and symlink cleanup; see [Local data maintenance](docs/guide/data-maintenance.md) (Chinese)
- Reusable asset library for characters, scenes, props, styles and effects across canvases and projects, with two-way per-field sync or version pinning
- Character image slots: create drafts for full-body, half-body, turnaround and emotion-grid slots, adopt candidates back to the character and set a dedicated cover
- Scene angle profiles: save named camera angles, descriptions and reference images per location (including cropping views from 2:1 panoramas) and reference them with `@scene/angle`
- Voice management: clone voices from samples on MiniMax or Doubao, design new voices, or register existing platform voices for character cards and voiceover nodes
- Local third-party plugins: place plugins in `plugins/` inside the data directory and enable them after reviewing permissions; plugins run in isolated processes with manifest-gated network and key access, see [Plugins](docs/dev/plugins.md) (Chinese)
- Project packages (`.plein`): export a whole project (canvases, assets, library items, adopted results and run history, optionally past candidates) to move between machines; imports verify versions and file hashes and list missing models, voices and plugins without including API keys

### Runs and jobs

- Run a single node, run up to here (with upstream), run downstream or run a group; matching cached results are reused
- Job queue persisted in SQLite continues after closing the page and resumes polling remote tasks after a server restart
- Actual-input preview and impact analysis: inspect model, cost estimate, expanded `@` prompt and included / dropped reference images before running; after edits, view affected nodes with suggestions (redo / review / keep) and re-run only ticked items in dependency order
- Failure recovery: never resubmits automatically on unknown outcomes or download failures (avoiding double billing), offering "Check again", "Refetch" and advanced lookup options

### Agent "Xiaoman"

- Built-in agent: drives the canvas with the default chat model (requires tool calling), no extra software needed
- Local CLI: calls Claude Code or Codex signed in on this machine using your own account and quota
- MCP server: lets Claude Code, Claude Desktop, Cursor and other MCP clients connect to your local Plein
- Supports plan mode, per-turn canvas undo and configurable approval modes for generation and deletion
- Change plans: lists fields to edit, nodes to redo and estimated calls up front, editable per item and approved by scope (text only / candidate images / everything)

See [Agent and MCP](docs/guide/agent.md) (Chinese).

### Model platforms

| Platform                   | Chat                     | Image                        | Video                                | Speech and audio                              |
| -------------------------- | ------------------------ | ---------------------------- | ------------------------------------ | --------------------------------------------- |
| Volcengine Ark             | Doubao Seed              | Seedream                     | Seedance                             | —                                             |
| Doubao Speech              | —                        | —                            | —                                    | TTS, Seed Audio music & SFX, fast recognition |
| Alibaba Cloud Model Studio | Qwen (with tool calling) | Qwen Image, Wan, Kling, Vidu | Wan, HappyWan, Kling, Vidu, PixVerse | Qwen Audio, CosyVoice, speech recognition     |
| MiniMax                    | M series                 | MiniMax images               | H3 series                            | speech series, speech recognition             |
| OpenAI                     | GPT series               | GPT Image                    | —                                    | —                                             |
| DeepSeek                   | DeepSeek                 | —                            | —                                    | —                                             |

Parameter mapping and capability limits per platform are in [Model platforms](docs/guide/providers.md) (Chinese). New platforms, nodes and templates can be added as plugins, see [Plugins](docs/dev/plugins.md) (Chinese).

## Quick start

### Desktop app (macOS, recommended)

On an Apple silicon Mac running macOS 13 or later, download `Plein-<version>-macOS-arm64.dmg` from [Releases](https://github.com/hoobnn/plein/releases/latest) and drag Plein into Applications. The app is signed and notarized by Apple, ships with ffmpeg and checks for updates on launch. You can also choose “Plein → Check for Updates…” in the menu.

On Windows or Intel Macs, [self-host with Docker](#self-host-with-docker).

The `pnpm dist:desktop` command builds macOS packages only. Before packaging on a Mac, prepare the build tools and bundled ffmpeg and ffprobe as described in the [desktop guide](docs/dev/desktop.md) (Chinese).

### Self-host with Docker

```bash
git clone https://github.com/hoobnn/plein.git && cd plein
docker compose up -d
```

Compose builds the image from source with ffmpeg and CJK fonts. Open <http://localhost:8787> on the machine running Docker. The `plein-data` volume holds canvases, assets and the database. Run `docker compose stop` before copying the entire volume.

By default, Plein accepts local connections only and needs no login. If Docker runs on a separate server, follow the comments in [compose.yaml](compose.yaml) to change the port binding and remove `PLEIN_AUTH`, then run `docker compose up -d` to apply the changes. Open the server's address and port in your browser and create the owner account on first visit.

### Run from source

Requires Node ≥ 24, pnpm 12 and a local ffmpeg (for video posters, audio waveforms and export; burning subtitles needs a build with libass).

```bash
pnpm install && pnpm build && pnpm start   # http://localhost:8787
```

### Connect models

1. Open Settings → "Model platforms", enter your keys, save and enable. Built-in model platforms are off by default, and keys do not need environment variables. For Bailian, Doubao Speech and DeepSeek, the connection test only checks that a key is filled in (shown as "Filled in, not verified"); the key is truly verified on the first generation.
2. Create a project, then start with the "Script" card, "Let Xiaoman build it for me", or a blank canvas. For a first drama, follow [Make your first short drama](docs/guide/first-drama.md) (Chinese).
3. Check "Default models" at the top of "Model platforms" (enabling a platform fills in its declared default model). New nodes start with the default model; you can pick another in a node's generator, then run it.

<details>
<summary><b>Environment variables</b></summary>

| Variable                                   | Default                                   | Description                                                                             |
| ------------------------------------------ | ----------------------------------------- | --------------------------------------------------------------------------------------- |
| `PLEIN_HOST` / `PLEIN_PORT`                | `127.0.0.1` / `8787`                      | Listen address                                                                          |
| `PLEIN_DATA_DIR`                           | `./data`                                  | Data directory                                                                          |
| `PLEIN_AUTH`                               | `none` on localhost, `password` otherwise | With `password`, login via Better Auth, single owner account                            |
| `PLEIN_PUBLIC_URL`                         | Inferred from the request                 | Public URL behind a reverse proxy                                                       |
| `PLEIN_ALLOWED_HOSTS`                      | Empty                                     | Extra host names allowed in no-login mode, comma separated                              |
| `PLEIN_IMPORT_ROOTS`                       | User home directory                       | Directories external AI may read from / save to by local path, path-delimiter separated |
| `PLEIN_MAX_UPLOAD_MB`                      | `2048`                                    | Per-file upload limit                                                                   |
| `PLEIN_MAX_JOBS`                           | `12`                                      | Max node jobs running at once                                                           |
| `PLEIN_FFMPEG_PATH` / `PLEIN_FFPROBE_PATH` | Looked up in `PATH`                       | ffmpeg / ffprobe executables                                                            |
| `PLEIN_SUBTITLE_FONT`                      | Noto Sans CJK SC from fontconfig          | Subtitle font file, shared by export and editor preview                                 |
| `PLEIN_AGENT`                              | On in no-login mode                       | Set to `0` to disable the local CLI agent                                               |

</details>

<details>
<summary><b>Where data is stored</b></summary>

- Docker: the `plein-data` volume
- From source: `data/` in the repo, override with `PLEIN_DATA_DIR`
- Desktop: macOS `~/Library/Application Support/plein/data`, Windows `%APPDATA%\plein\data`, Linux `~/.config/plein/data`

All three layouts include `plein.db` (SQLite), `assets/` (media), `exports/` and platform settings. In local mode without login, use Settings → Data and backups to make a [consistent snapshot](docs/guide/data-maintenance.md) (Chinese). To move data manually, quit Plein completely or stop the service before copying the entire data directory. Copying only `plein.db` while Plein is running can miss changes still in SQLite's write-ahead log (WAL).

</details>

## FAQ

**What is Plein?** An open-source AI short-drama creation tool built around an infinite canvas. Script, storyboard, shots, video, voiceover and the final cut are nodes that can be re-run individually.

**Is Plein free?** Yes, it is free and open source under AGPL-3.0. Image, video and voice generation uses your own model-platform accounts and is billed by those platforms. Plein reuses cached results when available. Choosing to regenerate sends a new request to your provider.

**Which AI models does it support?** Volcengine Ark (Doubao Seed, Seedream, Seedance), Doubao Speech, Alibaba Cloud Model Studio (Qwen, Qwen Image, Wan, Qwen Audio, plus Kling, Vidu and PixVerse), MiniMax (M series, images, H3 video and speech), OpenAI (GPT, GPT Image) and DeepSeek. See [Model platforms](#model-platforms) for details. More platforms can be added as plugins.

**What systems does it run on?** The desktop app needs an Apple silicon Mac on macOS 13 or later. On Windows, Intel Macs or Linux, [self-host with Docker](#self-host-with-docker).

**Where are my data and API keys stored?** Data stays on the machine running Plein. Only the server stores API keys. See [Local data maintenance](docs/guide/data-maintenance.md) (Chinese) for backups. To copy data manually, stop the service first and copy the entire data directory.

**Can an AI agent operate the canvas?** Yes: the built-in agent "Xiaoman", a locally signed-in Claude Code / Codex, or Cursor and Claude Desktop over MCP. External MCP tokens have separate read, edit, run and delete permissions. Video generation and deletion require confirmation. Individual image, text and voice generations may incur charges immediately.

**Is the UI available in English?** Not yet. The app UI and most docs are in Simplified Chinese only.

## Docs

The full index is in [docs/](docs/README.md) (Chinese). Most used:

- [Make your first short drama](docs/guide/first-drama.md): a ten-step tutorial from install to MP4 export (Chinese)
- [Model platforms](docs/guide/providers.md): capabilities, configuration and limits per platform
- [Agent and MCP](docs/guide/agent.md): Xiaoman, local CLI, MCP server
- [Architecture](docs/dev/architecture.md): document model, rendering, workflows, backend

## Contributing

Dev setup, commands, code layout, branch and commit conventions are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Tech stack

React 19 · Vite+ · Tailwind v4 · PixiJS v8 · Yjs · Hono · SQLite (Drizzle) · Better Auth · ffmpeg · Electron

## License

[GNU AGPL v3.0](LICENSE): commercial use, modification and distribution are allowed, but derivative works (including services provided over a network) must be open-sourced under the same license.
