<p align="center"><img src="assets/listing/icon.png" width="96" alt="Dispatcher icon" /></p>

<h1 align="center">Dispatcher</h1>

<p align="center">
  Dispatch tasks to Orca projects, bots &amp; floating chats — from one native panel inside Orca.<br/>
  Paste a screenshot, press Enter, move on.
</p>

<p align="center">
  <a href="https://www.onorca.dev/plugins/Prakashmaheshwaran/orca-dispatcher">Plugin directory</a> ·
  <a href="https://github.com/Prakashmaheshwaran/orca-dispatcher/releases">Releases</a> ·
  <a href="LICENSE">MIT License</a>
</p>

<img src="assets/listing/cover.png" alt="Dispatcher panel inside Orca" />

## Screenshots

<table>
  <tr>
    <td><img src="assets/listing/screenshot-panel.png" alt="Dispatcher panel in Orca" /></td>
    <td><img src="assets/listing/screenshot-web.png" alt="Dispatcher in the browser" /></td>
  </tr>
  <tr>
    <td align="center"><sub>Native panel inside Orca — targets with logos, paste-to-attach</sub></td>
    <td align="center"><sub>Same backend in the browser — project picker with icons</sub></td>
  </tr>
</table>

## What it does

- **Three kinds of targets, one box.** Projects (fresh worktree + agent chat), bots (normal message in the bot's Home chat), and the floating window (general chat, no project).
- **Image attachments.** Paste (`⌘V`) or drag screenshots onto the composer in the browser UI; they're saved locally and handed to the agent with the prompt.
- **Cycle targets fast.** `Ctrl+E` rotates projects → bots → floating and back, everywhere; `‹`/`›` buttons do the same in the panel.
- **Model &amp; reasoning picking** with a searchable model list — plugins ships with the author's local dispatch server (see below).
- **Dispatch history** with one-click open for worktree jobs.

| Target | What happens |
|---|---|
| Project | New worktree + agent chat starts in the background; you stay put |
| Bot | Message lands in the bot's Home Chat; replies appear there |
| Floating window | Agent chat opens in Orca's floating workspace |

## Install

Dispatcher has two parts: this plugin (the panel) and a small local
dispatch server (all dispatch logic lives there). Both are in this repo.

### 1. Start the backend server

```sh
git clone https://github.com/Prakashmaheshwaran/orca-dispatcher.git
cd orca-dispatcher
python3 server/server.py   # serves http://127.0.0.1:4789
```

For always-on use, run it under launchd as `local.orca-dispatch.server`
(KeepAlive + start-at-login) — see the author's setup notes in
`server/server.py`'s README section below.

### 2. Install the plugin in Orca

- **From the community catalog:** Settings → Plugins → search “Dispatcher”
  (publisher `Prakashmaheshwaran`), or
- **From this repo directly:** Settings → Plugins → Add → From a Git URL:

  ```
  https://github.com/Prakashmaheshwaran/orca-dispatcher#v0.3.0
  ```

Orca will show the access it asks for before enabling: a trusted worker
whose only job is calling the local server on `127.0.0.1:4789`, its own
storage for your saved selections, global `Ctrl+E` / `Ctrl+Shift+E`
target-cycling commands, and the panel itself.

## Usage

| Surface | Dispatch | New line | Cycle targets |
|---|---|---|---|
| Browser UI | `⏎` | `⇧⏎` | `⌘E` / `Ctrl+E`, `⇧` reverses |
| Orca panel | button or `⌘⏎` in the box | `⏎` | `‹`/`›` buttons, or global `Ctrl+E` |

- Bot dispatches prefer a normal Home-chat message (inline replies); until
  a bot's Home session is learned, they fall back to a Home handoff and
  learn from its reply. Learned mappings live in `bot-homes.json`.
- With a model picked, dispatch is two steps server-side (Orca refuses
  `--model` for OpenCode on new-worktree creation); the job card notes
  what was actually applied.

## Backend server

`server/server.py` (stdlib-only Python) owns everything: project/bot
catalogs from the Orca CLI, model lists, the two-step model launch,
seeded-shell cleanup, bot dispatcher identity, and image attachments
(saved under `server/attachments/`, referenced in the prompt).

```sh
python3 server/server.py
# optional: ORCA_DISPATCH_PORT / ORCA_DISPATCH_HOST / ORCA_DISPATCH_FROM
```

## Privacy &amp; safety

- Localhost only: the panel and browser UI talk to `127.0.0.1:4789` on your
  own machine. No analytics, no tracking, no external calls from plugin code
  beyond that server (the browser page loads project avatars from GitHub, as
  Orca itself does).
- The plugin worker is a thin proxy — read `src/worker.ts` yourself; it only
  forwards requests to the local server.
- Attachments you paste are stored under `server/attachments/` on your
  machine and referenced by path in the agent prompt.

## Classifier routing (optional, Jev)

With a TypeSafe API key configured, typing a task suggests its target —
project, bot, or floating window — in a chip above the composer, and
dispatch follows the chip (manual cycling/picking always overrides and
teaches it via logged corrections in `route-examples.json`).

```sh
launchctl setenv TYPESAFE_API_KEY <your-key>
launchctl kickstart -k gui/$(id -u)/local.orca-dispatch.server
```

Config (server env, all optional): `ORCA_ROUTER_PROVIDER`
(`jev`|`openai`|`openrouter`|`ollama`|`off`, default `jev`),
`ORCA_ROUTER_MODEL` (default `jev-1.14.0`), `ORCA_ROUTER_BASE_URL`,
`ORCA_ROUTER_MIN_CONFIDENCE` (default `0.6`),
`ORCA_ROUTER_TIMEOUT_SEC` (default `2.5`). Without a key the router
reports unavailable and both UIs fall back to manual selection silently.
Your task text is sent to the provider for classification; set
`ORCA_ROUTER_PROVIDER=off` to disable.

## Develop

```sh
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin dev load . --approve <fingerprint>   # load into Orca (approval required)
orca plugin open local.dispatcher
orca plugin dev unload .
```

Save a file and Orca reloads the panel; worker changes restart the worker.

## License

[MIT](LICENSE) © 2026 Prakash Maheshwaran
