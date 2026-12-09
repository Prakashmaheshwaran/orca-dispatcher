# Dispatcher (Orca plugin)

A native Orca sidebar panel that dispatches tasks the same way the Chrome
web UI at <http://127.0.0.1:4789> does: pick a project (new worktree + agent
chat, model/reasoning supported) or a bot (Home Chat handoff), type the task,
dispatch, stay put.

## Architecture

- `src/panel.tsx` — declarative TSX panel (no build step; Orca transpiles
  on load). Target/agent/model/reasoning selects, task input
  (Enter submits), dispatched-jobs list (press to open in Orca).
- `src/worker.ts` — trusted worker that proxies panel requests to the local
  dispatch server at `http://127.0.0.1:4789` (`~/orca-dispatch/server.py`,
  run by launchd). All dispatch logic — model two-step launch, bot
  dispatcher identity, seeded-shell cleanup — lives server-side.
- `src/protocol.ts` — the shared panel/worker request types.

The server must be running for the panel to work; it shows a plain
"unreachable" error otherwise.

## Backend server

The panel talks to a small local dispatch server (included in this repo
under `server/`). Run it before using the panel:

```sh
python3 server/server.py   # serves http://127.0.0.1:4789
```

On the author's machine it runs under launchd (`local.orca-dispatch.server`)
so it survives sleep/reboots. All dispatch logic — model two-step launch,
bot Home routing, image attachments — lives server-side.

## Develop

```sh
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin dev load .     # loads into Orca (approval required: trusted worker)
orca plugin open local.orca-dispatch-panel
orca plugin dev unload .
```

Save a file and Orca reloads the panel; worker changes restart the worker.
