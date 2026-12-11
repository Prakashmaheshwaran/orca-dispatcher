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

<p align="center"><img src="assets/listing/screenshot-panel.png" width="460" alt="Dispatcher panel in Orca" /></p>
<p align="center"><sub>Native panel inside Orca — targets with logos, paste-to-attach, one-click dispatch history</sub></p>

## What it does

- **Three kinds of targets, one box.** Projects (fresh worktree + agent chat), bots (normal message in the bot's Home chat), and the floating window (general chat, no project).
- **Image attachments.** Paste (`⌘V`) or drag screenshots onto the composer; they're saved locally and handed to the agent with the prompt.
- **Cycle targets fast.** `Ctrl+E` rotates projects → bots → floating and back, globally in Orca; `‹`/`›` buttons do the same in the panel.
- **Model &amp; reasoning picking** with a searchable model list — no separate server to run.
- **Optional classifier routing (Jev):** type naturally and a chip suggests the target with confidence; dispatch follows it, manual cycling always overrides (see below). Type `@project` or `@bot` at the start of the prompt to route offline instead.
- **Live status, everywhere.** Each job shows a live badge (working, waiting, blocked, done); a status-bar item mirrors the counts and desktop notifications fire when a task finishes or needs input.
- **Dispatch history with row actions:** click a job to reopen its worktree, floating chat or bot chat; Retry failed jobs, Clone or Edit any job, send a Follow-up, or Delete/Clear rows.

| Target | What happens |
|---|---|
| Project | New worktree + agent chat starts in the background; you stay put |
| Project (existing worktree) | Launches the agent into a worktree you pick — or the current workspace — without closing your terminals |
| Bot | Message lands in the bot's Home Chat; replies appear there. Project context is attached only when you tick **Attach project context** |
| Floating window | Agent chat opens in Orca's floating workspace |

## Install

Dispatcher is **standalone** — the plugin worker does all the work locally
by running the Orca CLI. No server to host, nothing else to run.

Requires Orca **1.4.291+** and the Orca CLI available (the worker uses
`$ORCA_CLI_COMMAND`, else the app's bundled CLI on macOS, else `orca` on
your PATH).

- **From the community catalog:** Settings → Plugins → search “Dispatcher”
  (publisher `Prakashmaheshwaran`), or
- **From this repo directly:** Settings → Plugins → Add → From a Git URL. Orca selects the latest version tag:

  ```
  https://github.com/Prakashmaheshwaran/orca-dispatcher
  ```

Orca will show the access it asks for before enabling: a trusted worker
that runs the Orca CLI with your account (to create worktrees and launch
agents), its own storage for your saved selections and dispatch history,
global `Ctrl+E` / `Ctrl+Shift+E` target-cycling commands, and the panel
itself.

## Usage

| Surface | Dispatch | New line | Cycle targets |
|---|---|---|---|
| Orca panel | `⏎` in the box, or the Dispatch button | `⇧⏎` | `‹`/`›` buttons, or global `Ctrl+E` (`⇧` reverses) |

- **Manual vs Auto route:** in Manual you pick target, agent, and model
  (the Classifier section is hidden). In Auto route the manual selectors
  hide instead — the classifier picks the target (chip shows it with
  confidence) and dispatch uses your default harness + default model.
  When classification is unavailable or below the confidence threshold,
  dispatch falls back to the Floating window. Any manual pick or
  `Ctrl+E` cycle switches back to Manual.
- **Existing worktrees:** in Manual, a worktree target offers **New
  worktree** or **Existing worktree** (a project dropdown plus a
  **Current workspace** shortcut). Existing launches use
  `orca agent launch --worktree id:<id>` and leave your terminals open.
- **Per-target defaults:** the agent, model and effort you pick are
  remembered per project/bot, so switching targets restores them.
- **Notifications:** toggle **Desktop notifications** in the plugin
  settings to silence finish/needs-input alerts.
- Bot dispatches prefer a normal Home-chat message (inline replies); until
  a bot's Home session is learned, they fall back to a Home handoff and
  learn from its reply. Learned mappings live in plugin storage.
- With a model picked, dispatch is two steps (Orca refuses `--model` for
  OpenCode on new-worktree creation); the job row notes what was applied.
- Attachments are saved under your system's temp directory
  (`orca-dispatch-attachments/`) and referenced by path in the prompt.

## Classifier routing (optional, Jev)

**Configure it in the UI:** open the panel's **Routing & cleanup**
section (or Settings → Plugins → Dispatcher for provider/model/threshold)
and paste your key there — it's stored in the plugin's encrypted secrets
store for the selected provider and base URL. Choose those before entering
a key. Returning to the same provider and URL restores its saved key;
**Clear** removes that selection's saved key. Classifier and cleanup keys
are stored independently. Re-enter any key saved before recipient scoping.
The section's **Test** button verifies routing end-to-end. Typing a task
suggests its target — project, bot, or floating window — in a chip above
the composer. Dispatch follows the chip. Manual cycling/picking always
overrides and teaches it via logged corrections kept in plugin storage.

The classifier starts on **Use environment**. A provider chosen in
the panel or Orca Settings overrides `ORCA_ROUTER_PROVIDER`. Choose
**Use environment** again to restore the fallback. Saved router settings
carry over on upgrade. Clear individual model, confidence, or timeout
values in Orca Settings to use their environment fallback again.

`TYPESAFE_API_KEY`, `OPENAI_API_KEY`, and `OPENROUTER_API_KEY`
apply only to their provider's default base URL. To use an
`ORCA_ROUTER_API_KEY` or `ORCA_CLEANUP_API_KEY`, explicitly set the
matching `ORCA_ROUTER_PROVIDER` or `ORCA_CLEANUP_PROVIDER`; also set the
matching `*_BASE_URL` for a custom endpoint. A generic key applies only
when that provider and URL are selected for its section. Use the final
HTTP(S) base URL without credentials, query parameters, or redirects.

Router settings: `ORCA_ROUTER_PROVIDER`
(`jev`|`openai`|`openrouter`|`ollama`|`off`, default `jev`),
`ORCA_ROUTER_MODEL` (default `jev-1.14.0`), `ORCA_ROUTER_BASE_URL`,
`ORCA_ROUTER_MIN_CONFIDENCE` (default `0.6`),
`ORCA_ROUTER_TIMEOUT_SEC` (default `2.5`). If a provider needs a key and
none matches, Auto-route dispatch falls back to the Floating window.
Ollama can run without a key.
Your task text is sent to the provider for classification; set the
provider to `off` to disable.

## How it works

- `panel/index.html` — the real-HTML panel: searchable target/model
  pickers with logos, paste/drag images, Enter-to-dispatch, job history.
- `src/worker.ts` — trusted worker that runs the Orca CLI locally
  (project/bot catalogs, worktree creation, agent launches, bot Home
  routing, image saving) and calls the classifier when configured.
  Read it yourself — it's the whole backend, no network calls beyond
  Orca's own services and your optional classifier provider.

## Privacy &amp; safety

- Everything runs on your machine, inside Orca. No analytics, no tracking,
  no external calls from plugin code beyond the optional classifier
  provider above (off by default without a key).
- The worker shells out to the `orca` CLI with your account — Orca shows
  exactly this access before you enable the plugin.
- Attachments you paste are saved to a temp folder on your machine and
  referenced by path in the agent prompt.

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
