"""Orca Dispatch: a tiny localhost web UI that dispatches tasks into Orca.

Chrome page -> this server (127.0.0.1 only) -> Orca CLI, in the background:
  mode=worktree: `orca worktree create --project .. --agent .. [--model ..]
                 [--effort ..] --prompt ..` with NO --activate
  mode=bot:      `orca orchestration send --to bot:<id> --type handoff
                 --chat new --subject .. --body ..`
You stay on the page, clear the box, and dispatch the next one.

Stdlib only. Run:  python3 server.py   then open http://127.0.0.1:4789
"""
import base64
import hashlib
import json
import mimetypes
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

BASE_DIR = Path(__file__).resolve().parent
INDEX_FILE = BASE_DIR / "static" / "index.html"
STATE_FILE = BASE_DIR / "dispatches.json"
DISPATCHER_FILE = BASE_DIR / "dispatcher.json"
BOT_HOMES_FILE = BASE_DIR / "bot-homes.json"
ATTACH_DIR = BASE_DIR / "attachments"
ROUTE_EXAMPLES_FILE = BASE_DIR / "route-examples.json"
ICONS_DIR = BASE_DIR / "icons"
MASCOTS_DIR = ICONS_DIR / "mascots"
HOST = os.environ.get("ORCA_DISPATCH_HOST", "127.0.0.1")
PORT = int(os.environ.get("ORCA_DISPATCH_PORT", "4789"))
MAX_BODY = 65536
MAX_DISPATCH_BODY = 12 * 1024 * 1024
MAX_ATTACHMENTS = 4
MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
MAX_PROMPT = 8000
ROUTER_PROVIDER = os.environ.get("ORCA_ROUTER_PROVIDER", "jev").strip().lower()
ROUTER_MODEL = os.environ.get("ORCA_ROUTER_MODEL", "jev-1.14.0").strip()
ROUTER_BASE_URL = os.environ.get("ORCA_ROUTER_BASE_URL", "").strip().rstrip("/")
try:
    ROUTER_TIMEOUT = float(os.environ.get("ORCA_ROUTER_TIMEOUT_SEC", "2.5"))
except ValueError:
    ROUTER_TIMEOUT = 2.5
try:
    ROUTER_THRESHOLD = min(1.0, max(0.0, float(os.environ.get("ORCA_ROUTER_MIN_CONFIDENCE", "0.6"))))
except ValueError:
    ROUTER_THRESHOLD = 0.6
MODELS_CACHE_TTL = 600

LOCK = threading.Lock()
JOBS = []
_DISPATCHER_HANDLE = None
MODELS_CACHE = {}


def resolve_orca():
    env = os.environ.get("ORCA_CLI_COMMAND")
    if env:
        return env
    app_bin = "/Applications/Orca.app/Contents/Resources/bin/orca"
    if os.path.exists(app_bin):
        return app_bin
    return shutil.which("orca") or "orca"


ORCA = resolve_orca()


def run_orca(args, timeout=120, clean_env=False, extra_env=None):
    """Run the orca CLI with an argv list (never a shell). Returns (rc, parsed, stdout, stderr).

    clean_env strips inherited ORCA_* session variables: a CLI running inside
    an agent session is fenced to that session as caller, so an explicit
    --from dispatcher identity is refused unless the session env is dropped.
    """
    env = None
    if clean_env:
        env = {k: v for k, v in os.environ.items() if not k.startswith("ORCA_")}
    if extra_env:
        env = {**(env if env is not None else os.environ), **extra_env}
    try:
        proc = subprocess.run(
            [ORCA] + list(args),
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
        )
    except FileNotFoundError:
        return 127, None, "", "orca CLI not found at: %s" % ORCA
    except subprocess.TimeoutExpired:
        return 124, None, "", "orca timed out after %ss" % timeout
    parsed = None
    try:
        parsed = json.loads(proc.stdout)
    except (ValueError, TypeError):
        parsed = None
    return proc.returncode, parsed, proc.stdout, proc.stderr


def slugify(text, fallback="task"):
    s = re.sub(r"[^a-z0-9]+", "-", str(text).strip().lower()).strip("-")
    s = s[:40].strip("-")
    return s or fallback


def dig(obj, *path):
    cur = obj
    for key in path:
        if not isinstance(cur, dict):
            return None
        cur = cur.get(key)
    return cur


def find_first(obj, key):
    if isinstance(obj, dict):
        if key in obj and obj[key]:
            return obj[key]
        for val in obj.values():
            found = find_first(val, key)
            if found:
                return found
    elif isinstance(obj, list):
        for item in obj:
            found = find_first(item, key)
            if found:
                return found
    return None


def load_jobs():
    global JOBS
    try:
        data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        if isinstance(data, list):
            JOBS = data
            return
    except (OSError, ValueError):
        pass
    JOBS = []


def save_jobs_locked():
    STATE_FILE.write_text(json.dumps(JOBS[-100:], indent=2), encoding="utf-8")


def update_job(job_id, **fields):
    with LOCK:
        for job in JOBS:
            if job.get("id") == job_id:
                job.update(fields)
                break
        save_jobs_locked()


def _project_icon(project):
    ri = project.get("repoIcon") or {}
    src = ri.get("src") if ri.get("type") == "image" else None
    if not src:
        return None
    if src.startswith("http://") or src.startswith("https://"):
        return src
    if src.startswith("data:"):
        try:
            header, b64 = src.split(",", 1)
            if "svg" in header:
                ext = "svg"
            elif "jpeg" in header or "jpg" in header:
                ext = "jpg"
            elif "webp" in header:
                ext = "webp"
            else:
                ext = "png"
            slug = re.sub(r"[^a-z0-9]+", "-", str(project.get("id") or "project").lower()).strip("-")[:40]
            fname = "%s.%s" % (slug, ext)
            path = ICONS_DIR / fname
            if not path.exists():
                ICONS_DIR.mkdir(parents=True, exist_ok=True)
                path.write_bytes(base64.b64decode(b64))
            return "/icons/" + fname
        except Exception:
            return None
    return None


def fetch_projects():
    rc, parsed, out, err = run_orca(["project", "list", "--json"], timeout=60)
    if rc != 0 or not parsed:
        raise RuntimeError("orca project list failed: %s" % (err or out or rc))
    rows = dig(parsed, "result", "projects") or []
    return [
        {
            "id": p.get("id"),
            "displayName": p.get("displayName") or p.get("id"),
            "icon": _project_icon(p),
            "badgeColor": p.get("badgeColor"),
            "sourceRepoIds": p.get("sourceRepoIds") or [],
        }
        for p in rows
        if p.get("id")
    ]


def fetch_agents():
    rc, parsed, out, err = run_orca(["agent", "installed", "--json"], timeout=60)
    if rc != 0 or not parsed:
        raise RuntimeError("orca agent installed failed: %s" % (err or out or rc))
    rows = dig(parsed, "result", "agents") or []
    return [
        {"id": a.get("id"), "name": a.get("name") or a.get("id"), "default": bool(a.get("default"))}
        for a in rows
        if a.get("id")
    ]


def fetch_models(agent_id):
    now = time.time()
    hit = MODELS_CACHE.get(agent_id)
    if hit and now - hit[0] < MODELS_CACHE_TTL:
        return hit[1]
    rc, parsed, out, err = run_orca(["agent", "models", "--agent", agent_id, "--json"], timeout=180)
    if rc != 0 or not parsed:
        raise RuntimeError("orca agent models failed: %s" % (err or out or rc))
    rows = dig(parsed, "result", "models") or []
    models = [
        {
            "id": m.get("id"),
            "label": m.get("label") or m.get("id"),
            "isDefault": bool(m.get("isDefault")),
            "efforts": [
                {"value": e.get("value"), "label": e.get("label") or e.get("value")}
                for e in (m.get("efforts") or [])
                if e.get("value")
            ],
        }
        for m in rows
        if m.get("id")
    ]
    MODELS_CACHE[agent_id] = (now, models)
    return models


def _bot_avatar_codes():
    codes = {}
    bots_dir = Path.home() / ".orca" / "bots"
    try:
        candidates = bots_dir.glob("*/bot.json")
    except OSError:
        return codes
    for bj in candidates:
        try:
            data = json.loads(bj.read_text(encoding="utf-8"))
            av = str(data.get("avatar") or "")
            code = av.split(":")[-1].strip().upper() if av else ""
            if data.get("id") and code:
                codes[data["id"]] = code
        except (OSError, ValueError):
            pass
    return codes


def fetch_bots():
    rc, parsed, out, err = run_orca(["bot", "list", "--json"], timeout=60)
    if rc != 0 or not parsed:
        raise RuntimeError("orca bot list failed: %s" % (err or out or rc))
    rows = dig(parsed, "result", "bots") or []
    codes = _bot_avatar_codes()
    out_rows = []
    for b in rows:
        if not (b.get("id") or b.get("name")):
            continue
        code = codes.get(b.get("id"))
        icon = None
        if code and (MASCOTS_DIR / ("%s.svg" % code)).is_file():
            icon = "/icons/mascots/%s.svg" % code
        out_rows.append(
            {
                "id": b.get("id"),
                "name": b.get("name") or b.get("id"),
                "agent": b.get("agent"),
                "paused": bool(b.get("paused")),
                "specialty": b.get("specialty") or "",
                "chats": dig(b, "chats", "count"),
                "avatarCode": code,
                "icon": icon,
            }
        )
    return out_rows


def _worktree_id_from(result):
    worktree_id = (
        dig(result, "worktree", "id")
        or result.get("worktreeId")
        or find_first(result, "worktreeId")
    )
    if not worktree_id and isinstance(result.get("id"), str) and "::" in result["id"]:
        worktree_id = result["id"]
    return worktree_id


def _launch_handle_from(result):
    return (
        dig(result, "launch", "outcome", "handle")
        or result.get("agentTerminalHandle")
        or find_first(result.get("launch") or {}, "handle")
        or find_first(result, "handle")
    )


def _orca_error(parsed, out, err, rc):
    return str(
        dig(parsed or {}, "error", "message")
        or dig(parsed or {}, "result", "error")
        or (err or out or "orca exited %s" % rc)
    )[:500]


def _close_seeded_shell(worktree_id, slug, keep_handle=None):
    """Close the default shell tab Orca seeds when a worktree is created.

    Only terminals titled exactly like the new worktree, with no agent
    identity, and not the launched agent's own terminal are touched.
    """
    if not worktree_id:
        return
    rc, parsed, out, err = run_orca(
        ["terminal", "list", "--worktree", "id:" + worktree_id, "--include-visual-layouts", "--json"],
        timeout=60,
    )
    if rc != 0 or not parsed:
        return
    rows = dig(parsed, "result", "terminals") or []
    for t in rows:
        handle = t.get("handle")
        if not handle or handle == keep_handle:
            continue
        if t.get("agentIdentity"):
            continue
        if slug and t.get("title") != slug:
            continue
        run_orca(["terminal", "close", "--terminal", handle, "--tab", "--json"], timeout=30)


_ROUTE_CACHE = {}
_ROUTE_CATALOG_CACHE = {"ts": 0, "opts": []}
_README_CACHE = {}


def _repo_paths():
    rc, parsed, out, err = run_orca(["repo", "list", "--json"], timeout=60)
    if rc != 0 or not parsed:
        return {}
    return {r.get("id"): r.get("path") for r in (dig(parsed, "result", "repos") or []) if r.get("id") and r.get("path")}


def _readme_desc(path):
    if not path or path in _README_CACHE:
        return _README_CACHE.get(path, "")
    text = ""
    for name in ("README.md", "readme.md", "README"):
        try:
            text = (Path(path) / name).read_text(encoding="utf-8", errors="ignore")
            break
        except OSError:
            continue
    lines = []
    for line in text.splitlines():
        s = re.sub(r"!\[.*?\]\(.*?\)", "", line)
        s = re.sub(r"\[([^\]]+)\]\(.*?\)", r"\1", s)
        s = s.strip(" #>*`_~-").strip()
        if s and not s.startswith("<"):
            lines.append(s)
        if len(" ".join(lines)) > 300:
            break
    desc = " ".join(lines)[:300]
    _README_CACHE[path] = desc
    return desc


def _route_catalog():
    now = time.time()
    if _ROUTE_CATALOG_CACHE["opts"] and now - _ROUTE_CATALOG_CACHE["ts"] < 60:
        return _ROUTE_CATALOG_CACHE["opts"]
    repos = _repo_paths()
    opts = []
    for p in fetch_projects():
        path = None
        for rid in p.get("sourceRepoIds") or []:
            if repos.get(rid):
                path = repos[rid]
                break
        opts.append({
            "value": "project:" + p["id"],
            "label": p["displayName"],
            "desc": _readme_desc(path) or p["displayName"],
            "icon": p.get("icon"),
        })
    for b in fetch_bots():
        if b.get("paused"):
            continue
        opts.append({
            "value": "bot:" + b["id"],
            "label": b["name"],
            "desc": (b.get("specialty") or b["name"])[:300],
            "icon": b.get("icon"),
        })
    opts.append({"value": "floating", "label": "Floating window", "desc": "General chat in Orca's floating workspace, no project or bot", "icon": None})
    _ROUTE_CATALOG_CACHE.update({"ts": now, "opts": opts})
    return opts


def _load_route_examples():
    try:
        data = json.loads(ROUTE_EXAMPLES_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except (OSError, ValueError):
        return []


def _save_route_examples(examples):
    try:
        ROUTE_EXAMPLES_FILE.write_text(json.dumps(examples[-50:], indent=2), encoding="utf-8")
    except OSError:
        pass


def _route_state(text, has_attachments, opts):
    lines = ["Dispatch this task in Orca Dispatch. Pick the single best target."]
    lines.append("Targets (value = label — what it is for):")
    for o in opts:
        lines.append("- %s = %s — %s" % (o["value"], o["label"], o["desc"]))
    examples = _load_route_examples()
    if examples:
        lines.append("Past routing examples (user-corrected):")
        for e in examples[-12:]:
            lines.append("- %r -> %s" % (str(e.get("text", ""))[:120], e.get("targetValue", "")))
    lines.append("Task: " + text)
    if has_attachments:
        lines.append("(The task includes attached image(s).)")
    return "\n".join(lines)


def _clean_prompt(text, opts):
    t = text.strip()
    labels = sorted({o["label"] for o in opts}, key=len, reverse=True)
    for lab in labels:
        patterns = (
            r"^(send|route|dispatch|give|file|log|post|ask|tell)\s+(to\s+)?" + re.escape(lab) + r"\s*[:\-—]\s*",
            r"^" + re.escape(lab) + r"\s*[:\-—]\s*",
        )
        for pat in patterns:
            cleaned = re.sub(pat, "", t, count=1, flags=re.I)
            if cleaned != t and cleaned.strip():
                return cleaned.strip()
    return t


def _http_json(url, payload, headers):
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST"
    )
    with urllib.request.urlopen(req, timeout=ROUTER_TIMEOUT) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _classify_jev(text, has_attachments, opts):
    key = (os.environ.get("TYPESAFE_API_KEY") or os.environ.get("ORCA_ROUTER_API_KEY") or "").strip()
    if not key:
        return None, "missing TYPESAFE_API_KEY"
    base = ROUTER_BASE_URL or "https://api.typesafe.ai"
    criteria = {o["value"]: ("%s — %s" % (o["label"], o["desc"]))[:300] for o in opts}
    payload = {
        "model": ROUTER_MODEL,
        "state": _route_state(text, has_attachments, opts),
        "questions": {
            "route": {
                "type": "choice",
                "instructions": (
                    "Which single target should receive this task? Projects are for code "
                    "changes in a repo worktree; bots are named assistants for their "
                    "specialty (status, logging, social, job search); Floating window "
                    "is a general chat with no project or bot."
                ),
                "criteria": criteria,
            }
        },
    }
    data = _http_json(
        base + "/v1/systemone", payload,
        {"Authorization": "Bearer " + key, "Content-Type": "application/json"},
    )
    ans = ((data.get("answers") or {}).get("route") or {})
    choice = ans.get("choice")
    if choice not in criteria:
        return None, "invalid choice from provider"
    conf = ans.get("confidence")
    if conf is None:
        conf = (ans.get("probabilities") or {}).get(choice, 0)
    return {"choice": choice, "confidence": float(conf), "model": data.get("model") or ROUTER_MODEL}, None


def _classify_openai(text, has_attachments, opts):
    defaults = {
        "openai": ("https://api.openai.com/v1", os.environ.get("OPENAI_API_KEY") or os.environ.get("ORCA_ROUTER_API_KEY") or ""),
        "openrouter": ("https://openrouter.ai/api/v1", os.environ.get("OPENROUTER_API_KEY") or os.environ.get("ORCA_ROUTER_API_KEY") or ""),
        "ollama": ("http://127.0.0.1:11434/v1", "ollama"),
    }
    base, key = defaults.get(ROUTER_PROVIDER, ("", ""))
    base = ROUTER_BASE_URL or base
    if not base or not ROUTER_MODEL:
        return None, "missing ROUTER_MODEL or base URL"
    if not key:
        return None, "missing API key for provider %s" % ROUTER_PROVIDER
    values = [o["value"] for o in opts]
    payload = {
        "model": ROUTER_MODEL,
        "messages": [
            {"role": "system", "content": "You route tasks to exactly one target. Reply with JSON only: {\"target\":\"<one of the listed values>\",\"confidence\":0..1}"},
            {"role": "user", "content": _route_state(text, has_attachments, opts)},
        ],
        "temperature": 0,
    }
    headers = {"Authorization": "Bearer " + key, "Content-Type": "application/json"}
    try:
        data = _http_json(base + "/chat/completions", {**payload, "response_format": {"type": "json_object"}}, headers)
    except urllib.error.HTTPError:
        data = _http_json(base + "/chat/completions", payload, headers)
    try:
        content = data["choices"][0]["message"]["content"]
    except Exception:
        return None, "no completion content"
    cleaned = re.sub(r"^```(?:json)?|```$", "", str(content).strip(), flags=re.M).strip()
    try:
        parsed = json.loads(cleaned)
    except ValueError:
        return None, "unparseable provider response"
    choice = parsed.get("target")
    if choice not in values:
        return None, "invalid choice from provider"
    try:
        conf = float(parsed.get("confidence", 0))
    except (TypeError, ValueError):
        conf = 0.0
    return {"choice": choice, "confidence": min(1.0, max(0.0, conf)), "model": ROUTER_MODEL}, None


def classify_route(text, has_attachments=False):
    base_out = {"targetValue": None, "suggestedValue": None, "label": None, "icon": None, "confidence": 0, "cleanedPrompt": text, "provider": ROUTER_PROVIDER}
    if ROUTER_PROVIDER == "off" or not text.strip():
        base_out["reason"] = "off"
        return base_out
    opts = _route_catalog()
    h = hashlib.sha256(("%s|%s|%s|%s|%d" % (ROUTER_PROVIDER, ROUTER_MODEL, text, has_attachments, len(_load_route_examples()))).encode("utf-8")).hexdigest()
    hit = _ROUTE_CACHE.get(h)
    if hit and time.time() - hit[0] < 300:
        return hit[1]
    try:
        if ROUTER_PROVIDER == "jev":
            result, err = _classify_jev(text, has_attachments, opts)
        elif ROUTER_PROVIDER in ("openai", "openrouter", "ollama"):
            result, err = _classify_openai(text, has_attachments, opts)
        else:
            result, err = None, "unknown provider %s" % ROUTER_PROVIDER
    except Exception as exc:
        result, err = None, "provider error: %s" % exc
    if not result:
        base_out["reason"] = "unavailable"
        base_out["detail"] = str(err)[:160]
        return base_out
    opt = next((o for o in opts if o["value"] == result["choice"]), None)
    conf = round(float(result["confidence"]), 3)
    out = {
        "targetValue": result["choice"] if conf >= ROUTER_THRESHOLD else None,
        "suggestedValue": result["choice"],
        "label": opt["label"] if opt else result["choice"],
        "icon": opt.get("icon") if opt else None,
        "confidence": conf,
        "cleanedPrompt": _clean_prompt(text, opts),
        "provider": ROUTER_PROVIDER,
        "model": result.get("model") or ROUTER_MODEL,
    }
    if conf < ROUTER_THRESHOLD:
        out["reason"] = "low_confidence"
    _ROUTE_CACHE[h] = (time.time(), out)
    return out


def do_worktree_dispatch(job, agent_prompt):
    model_id = job.get("modelId")
    effort = job.get("effort")
    if not model_id:
        args = [
            "worktree", "create",
            "--project", job["projectId"],
            "--name", job["name"],
            "--no-parent",
            "--agent", job["agent"],
            "--prompt", agent_prompt, "--json",
        ]
        rc, parsed, out, err = run_orca(args, timeout=300)
        if rc == 0 and parsed and parsed.get("ok", True):
            result = parsed.get("result") or parsed
            worktree_id = _worktree_id_from(result)
            handle = _launch_handle_from(result)
            _close_seeded_shell(worktree_id, job["name"], keep_handle=handle)
            update_job(
                job["id"],
                status="dispatched",
                worktreeId=worktree_id,
                handle=handle,
                surface=dig(result, "launch", "outcome", "kind"),
                error=None,
            )
        else:
            update_job(job["id"], status="failed", error=_orca_error(parsed, out, err, rc))
        return

    # Orca refuses --model for OpenCode when creating a NEW worktree
    # ("model selection requires an existing worktree"). So: create the
    # worktree first, then launch the agent into it with --model/--effort,
    # falling back to model-only, then to the agent default.
    rc, parsed, out, err = run_orca(
        [
            "worktree", "create",
            "--project", job["projectId"],
            "--name", job["name"],
            "--no-parent",
            "--json",
        ],
        timeout=300,
    )
    if rc != 0 or not parsed or not parsed.get("ok", True):
        update_job(job["id"], status="failed", error=_orca_error(parsed, out, err, rc))
        return
    result = parsed.get("result") or parsed
    worktree_id = _worktree_id_from(result)
    if not worktree_id:
        update_job(
            job["id"], status="failed",
            error="worktree created but its id was not returned: %s" % str(result)[:300],
        )
        return
    attempts = []
    if effort and job["agent"] != "opencode":
        attempts.append((model_id, effort, "model · effort %s applied" % effort))
        attempts.append((model_id, None, "model applied (effort dropped)"))
    elif effort:
        # Verified live: agent launch refuses --effort for OpenCode (pre-launch,
        # no stray session), so don't waste an attempt on it.
        attempts.append((model_id, None, "model applied (effort not supported for OpenCode)"))
    else:
        attempts.append((model_id, None, "model applied"))
    attempts.append((None, None, "agent default (model could not be applied)"))
    last_error = None
    for mdl, eff, note in attempts:
        args = [
            "agent", "launch",
            "--agent", job["agent"],
            "--worktree", "id:" + worktree_id,
        ]
        if mdl:
            args += ["--model", mdl]
            if eff:
                args += ["--effort", eff]
        args += ["--prompt", agent_prompt, "--json"]
        rc2, parsed2, out2, err2 = run_orca(args, timeout=300)
        if rc2 == 0 and parsed2 and parsed2.get("ok", True):
            res2 = parsed2.get("result") or parsed2
            _close_seeded_shell(worktree_id, job["name"], keep_handle=_launch_handle_from(res2))
            update_job(
                job["id"],
                status="dispatched",
                worktreeId=worktree_id,
                handle=_launch_handle_from(res2),
                surface=dig(res2, "launch", "outcome", "kind"),
                note=note,
                error=None,
            )
            return
        last_error = _orca_error(parsed2, out2, err2, rc2)
    update_job(
        job["id"],
        status="failed",
        worktreeId=worktree_id,
        error="worktree created, but agent launch failed: %s" % last_error,
    )


def _find_term_handle(obj):
    if isinstance(obj, str):
        return obj if obj.startswith("term_") else None
    if isinstance(obj, dict):
        for val in obj.values():
            found = _find_term_handle(val)
            if found:
                return found
    if isinstance(obj, list):
        for val in obj:
            found = _find_term_handle(val)
            if found:
                return found
    return None


def _ensure_dispatcher():
    """Sender identity for bot mail.

    Without --from, `orchestration send` defaults to the session that
    launched this server, which routes bot handoffs/replies through that
    chat. Instead, provision a dedicated quiet terminal ("Orca Dispatch")
    once and send as it: handoffs go straight to the bot and replies land
    in that terminal's mailbox. Override with ORCA_DISPATCH_FROM.
    """
    global _DISPATCHER_HANDLE
    if _DISPATCHER_HANDLE:
        return _DISPATCHER_HANDLE
    env_from = os.environ.get("ORCA_DISPATCH_FROM", "").strip()
    if env_from:
        _DISPATCHER_HANDLE = env_from
        return _DISPATCHER_HANDLE
    stored = None
    try:
        stored = json.loads(DISPATCHER_FILE.read_text(encoding="utf-8")).get("handle")
    except (OSError, ValueError):
        stored = None
    if stored:
        rc, parsed, out, err = run_orca(["terminal", "show", "--terminal", stored, "--json"], timeout=30)
        if rc == 0:
            _DISPATCHER_HANDLE = stored
            return stored
    rc, parsed, out, err = run_orca(
        ["terminal", "create", "--title", "Orca Dispatch", "--json"], timeout=60
    )
    if rc == 0 and parsed:
        handle = _find_term_handle(parsed.get("result") or parsed)
        if handle:
            _DISPATCHER_HANDLE = handle
            try:
                DISPATCHER_FILE.write_text(json.dumps({"handle": handle}), encoding="utf-8")
            except OSError:
                pass
            return handle
    return None


def do_floating_dispatch(job, agent_prompt):
    # The floating workspace is not addressable by name/path as a workspace,
    # but agent launch resolves its id:global-floating-terminal selector.
    model_id = job.get("modelId")
    effort = job.get("effort")
    attempts = []
    if model_id:
        if effort and job["agent"] != "opencode":
            attempts.append((model_id, effort, "model · effort %s applied" % effort))
            attempts.append((model_id, None, "model applied (effort dropped)"))
        elif effort:
            attempts.append((model_id, None, "model applied (effort not supported for OpenCode)"))
        else:
            attempts.append((model_id, None, "model applied"))
    attempts.append((None, None, "agent default (model could not be applied)" if model_id else "floating window chat"))
    last_error = None
    for mdl, eff, note in attempts:
        args = [
            "agent", "launch",
            "--worktree", "id:global-floating-terminal",
            "--agent", job["agent"],
        ]
        if mdl:
            args += ["--model", mdl]
            if eff:
                args += ["--effort", eff]
        args += ["--prompt", agent_prompt, "--json"]
        rc, parsed, out, err = run_orca(args, timeout=180, clean_env=True)
        if rc == 0 and parsed and parsed.get("ok", True):
            result = parsed.get("result") or parsed
            update_job(
                job["id"],
                status="dispatched",
                worktreeId=result.get("worktreeId"),
                handle=_launch_handle_from(result),
                surface=dig(result, "outcome", "kind") or dig(result, "launch", "outcome", "kind"),
                note=note,
                error=None,
            )
            return
        last_error = _orca_error(parsed, out, err, rc)
        if rc == 124:
            break
    update_job(job["id"], status="failed", error=last_error)


def _load_bot_homes():
    try:
        data = json.loads(BOT_HOMES_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_bot_homes(homes):
    try:
        BOT_HOMES_FILE.write_text(json.dumps(homes, indent=2), encoding="utf-8")
    except OSError:
        pass


def _agent_workspace(session_id):
    rc, parsed, out, err = run_orca(
        ["agent", "show", "orca_session_id:%s" % session_id, "--json"], timeout=30
    )
    if rc != 0 or not parsed:
        return None
    places = dig(parsed, "result", "places") or []
    return places[0].get("workspace") if places else None


def _bot_home_session(bot_id, bot_name):
    """The bot's Home Chat session id, when confidently known.

    Sources, in order: the learned map (bot-homes.json, validated against the
    live agent list), then the sole-chat rule (a bot with exactly one chat:
    that chat is Home).
    """
    if not bot_id:
        return None
    homes = _load_bot_homes()
    sid = homes.get(bot_id)
    if sid and _agent_workspace(sid) == bot_name:
        return sid
    try:
        bots = {b["id"]: b for b in fetch_bots()}
    except Exception:
        return None
    bot = bots.get(bot_id)
    if not bot or bot.get("chats") != 1:
        return None
    rc, parsed, out, err = run_orca(["agent", "list", "--json"], timeout=60)
    if rc != 0 or not parsed:
        return None
    rows = [
        a for a in (dig(parsed, "result", "agents") or [])
        if a.get("workspace") == bot_name and a.get("kind") == "chat" and a.get("orcaSessionId")
    ]
    if len(rows) != 1:
        return None
    sid = rows[0]["orcaSessionId"]
    homes[bot_id] = sid
    _save_bot_homes(homes)
    return sid


def _learn_home(bot_id, bot_name, request_id):
    """Learn a bot's Home session from its reply to a Home handoff.

    The reply lands in the dispatcher terminal's mailbox; its sender is the
    Home Chat. Polls briefly, matching on the handoff's request id.
    """
    dispatcher = _ensure_dispatcher()
    if not dispatcher or not request_id:
        return
    deadline = time.time() + 300
    while time.time() < deadline:
        time.sleep(15)
        rc, parsed, out, err = run_orca(
            ["orchestration", "check", "--json"],
            timeout=60,
            clean_env=True,
            extra_env={"ORCA_TERMINAL_HANDLE": dispatcher},
        )
        if rc != 0 or not parsed:
            continue
        for m in dig(parsed, "result", "messages") or []:
            payload = m.get("payload") or {}
            if payload.get("requestId") != request_id:
                continue
            frm = str(m.get("from") or "")
            if not frm.startswith("orca_session_id:"):
                continue
            sid = frm.split(":", 1)[1]
            if _agent_workspace(sid) == bot_name:
                homes = _load_bot_homes()
                homes[bot_id] = sid
                _save_bot_homes(homes)
                return


def do_bot_dispatch(job, body_text):
    bot_id = job.get("botId")
    bot_name = job.get("botName")

    # Preferred path: a normal message in the bot's Home Chat (agent send),
    # so the bot replies inline like it does to owner-typed messages.
    home_sid = _bot_home_session(bot_id, bot_name) if bot_id else None
    if home_sid:
        rc, parsed, out, err = run_orca(
            ["agent", "send", "orca_session_id:%s" % home_sid, body_text, "--json"],
            timeout=120,
        )
        if rc == 0 and parsed and parsed.get("ok", True):
            result = parsed.get("result") or parsed
            handle = (
                result.get("requestId")
                or find_first(result, "requestId")
                or result.get("id")
            )
            update_job(
                job["id"],
                status="dispatched",
                handle=handle,
                surface="home-chat",
                note="normal message to Home chat",
                error=None,
            )
            return
        if rc == 124:
            # Ambiguous: the message may have landed; do not duplicate it.
            update_job(
                job["id"], status="failed",
                error="agent send to Home chat timed out (message may have landed)",
            )
            return
        # Pre-acceptance failure: fall through to the handoff path below.

    base = [
        "orchestration", "send",
        "--to", "bot:%s" % (bot_id or bot_name),
        "--type", "handoff",
        "--subject", job["name"],
        "--body", body_text,
    ]
    attempts = []
    dispatcher = _ensure_dispatcher()
    if dispatcher:
        attempts.append((dispatcher, "direct via dispatcher"))
    attempts.append((None, "via launching session (fallback)"))
    last_error = None
    for from_handle, note in attempts:
        args = list(base)
        if from_handle:
            args += ["--from", from_handle]
        args += ["--json"]
        rc, parsed, out, err = run_orca(args, timeout=180, clean_env=bool(from_handle))
        if rc == 0 and parsed and parsed.get("ok", True):
            result = parsed.get("result") or parsed
            message_id = (
                result.get("id")
                or find_first(result, "messageId")
                or find_first(result, "message_id")
                or dig(result, "message", "id")
            )
            update_job(
                job["id"],
                status="dispatched",
                handle=message_id,
                surface="bot-chat",
                note=note,
                error=None,
            )
            if not home_sid and bot_id:
                threading.Thread(
                    target=_learn_home, args=(bot_id, bot_name, message_id), daemon=True
                ).start()
            return
        last_error = _orca_error(parsed, out, err, rc)
        # Fall through to the session only when the failure looks like a
        # caller/from problem. Never retry ambiguous failures (timeout):
        # the handoff may already have landed and retrying would duplicate it.
        lowered = last_error.lower()
        if from_handle and rc != 124 and any(
            k in lowered for k in ("from", "caller", "identity", "session", "handle", "stale", "not found", "no such")
        ):
            continue
        break
    update_job(job["id"], status="failed", error=last_error)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args), flush=True)

    def send_json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def serve_icon(self, rel, base=None):
        base = base or ICONS_DIR
        target = (base / rel).resolve()
        if base.resolve() not in target.parents:
            self.send_json(403, {"error": "bad icon path"})
            return
        if not target.is_file():
            self.send_json(404, {"error": "icon not found"})
            return
        data = target.read_bytes()
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "max-age=86400")
        self.end_headers()
        self.wfile.write(data)

    def read_json_body(self, limit=None):
        length = int(self.headers.get("Content-Length") or 0)
        if length > (limit or MAX_BODY):
            raise ValueError("request too large")
        raw = self.rfile.read(length) if length else b""
        return json.loads(raw.decode("utf-8") or "{}")

    def do_GET(self):
        parsed_url = urlparse(self.path)
        path = parsed_url.path
        query = parse_qs(parsed_url.query)
        try:
            if path == "/" or path == "/index.html":
                html = INDEX_FILE.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)
            elif path == "/healthz":
                self.send_json(200, {"ok": True, "orca": ORCA, "orcaExists": os.path.exists(ORCA) if "/" in ORCA else bool(shutil.which(ORCA))})
            elif path == "/api/projects":
                self.send_json(200, {"projects": fetch_projects()})
            elif path == "/api/agents":
                self.send_json(200, {"agents": fetch_agents()})
            elif path == "/api/models":
                agent_id = (query.get("agent") or [""])[0]
                agent_ids = [a["id"] for a in fetch_agents()]
                if agent_id not in agent_ids:
                    self.send_json(400, {"error": "unknown agent: %s" % agent_id})
                else:
                    self.send_json(200, {"agent": agent_id, "models": fetch_models(agent_id)})
            elif path == "/api/bots":
                self.send_json(200, {"bots": fetch_bots()})
            elif path == "/api/jobs":
                with LOCK:
                    jobs = [dict(j) for j in JOBS][::-1]
                self.send_json(200, {"jobs": jobs})
            elif path == "/api/worktrees":
                rc, parsed, out, err = run_orca(["worktree", "ps", "--json"], timeout=60)
                if rc != 0 or not parsed:
                    raise RuntimeError("orca worktree ps failed: %s" % (err or out or rc))
                rows = dig(parsed, "result", "worktrees") or []
                slim = [
                    {
                        "worktreeId": r.get("worktreeId"),
                        "displayName": r.get("displayName"),
                        "branch": r.get("branch"),
                        "status": r.get("status"),
                        "workspaceStatus": r.get("workspaceStatus"),
                        "comment": r.get("comment"),
                        "path": r.get("path"),
                        "lastActivityAt": r.get("lastActivityAt"),
                    }
                    for r in rows
                ]
                self.send_json(200, {"worktrees": slim})
            elif path.startswith("/icons/"):
                self.serve_icon(path[len("/icons/"):])
            elif path.startswith("/attachments/"):
                self.serve_icon(path[len("/attachments/"):], base=ATTACH_DIR)
            elif path == "/favicon.ico":
                self.send_response(204)
                self.end_headers()
            else:
                self.send_json(404, {"error": "not found: %s" % path})
        except Exception as exc:  # keep the page alive; surface the message
            self.send_json(500, {"error": str(exc)})

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            if path == "/api/dispatch":
                self.handle_dispatch()
            elif path == "/api/open":
                self.handle_open()
            elif path == "/api/route":
                self.handle_route()
            elif path == "/api/route/correct":
                self.handle_route_correct()
            else:
                self.send_json(404, {"error": "not found: %s" % path})
        except Exception as exc:
            self.send_json(500, {"error": str(exc)})

    def handle_dispatch(self):
        try:
            body = self.read_json_body(limit=MAX_DISPATCH_BODY)
        except ValueError as exc:
            self.send_json(400, {"error": "bad JSON body: %s" % exc})
            return
        prompt = str(body.get("prompt") or "").strip()
        project_id = str(body.get("projectId") or "").strip()
        mode = str(body.get("mode") or "worktree").strip().lower()
        if mode not in ("worktree", "bot", "floating"):
            self.send_json(400, {"error": "unknown mode: %s" % mode})
            return
        if not prompt:
            self.send_json(400, {"error": "prompt is empty"})
            return
        if len(prompt) > MAX_PROMPT:
            self.send_json(400, {"error": "prompt too long (max %d chars)" % MAX_PROMPT})
            return
        projects = {p["id"]: p["displayName"] for p in fetch_projects()}
        if mode == "worktree" and project_id not in projects:
            self.send_json(400, {"error": "unknown project: %s" % project_id})
            return
        if project_id and project_id not in projects:
            self.send_json(400, {"error": "unknown project: %s" % project_id})
            return

        job = {
            "id": uuid.uuid4().hex[:12],
            "mode": mode,
            "projectId": project_id or None,
            "projectName": projects.get(project_id),
            "prompt": prompt,
            "status": "dispatching",
            "createdAt": datetime.now().astimezone().isoformat(timespec="seconds"),
            "worktreeId": None,
            "handle": None,
            "surface": None,
            "note": None,
            "attachments": [],
            "error": None,
            "agent": None,
            "modelId": None,
            "modelLabel": None,
            "effort": None,
            "botId": None,
            "botName": None,
        }
        custom_name = str(body.get("name") or "").strip()
        base = slugify(custom_name) if custom_name else slugify(prompt.splitlines()[0])
        job["name"] = "%s-%s" % (base, time.strftime("%m%d-%H%M%S"))
        bot_body = None

        if mode in ("worktree", "floating"):
            agents = fetch_agents()
            agent_ids = [a["id"] for a in agents]
            agent = str(body.get("agent") or "").strip()
            if not agent:
                default = next((a["id"] for a in agents if a["default"]), None)
                agent = default or (agent_ids[0] if agent_ids else "")
            if agent not in agent_ids:
                self.send_json(400, {"error": "unknown agent: %s" % agent})
                return
            job["agent"] = agent
            model_id = str(body.get("modelId") or "").strip()
            effort = str(body.get("effort") or "default").strip().lower()
            if model_id:
                catalog = {m["id"]: m for m in fetch_models(agent)}
                model = catalog.get(model_id)
                if not model:
                    self.send_json(400, {"error": "unknown model for %s: %s" % (agent, model_id)})
                    return
                if effort != "default" and effort not in [e["value"] for e in model["efforts"]]:
                    self.send_json(400, {"error": "effort %s not available for model %s" % (effort, model_id)})
                    return
                job["modelId"] = model_id
                job["modelLabel"] = model["label"]
                job["effort"] = effort if effort != "default" else None
            elif effort != "default":
                self.send_json(400, {"error": "pick a model to set reasoning effort"})
                return
        else:  # mode == "bot"
            bots = fetch_bots()
            bot_ref = str(body.get("botId") or body.get("botName") or "").strip()
            bot = next((b for b in bots if bot_ref and bot_ref in (b["id"], b["name"])), None)
            if not bot:
                self.send_json(400, {"error": "unknown bot: %s" % bot_ref})
                return
            if bot["paused"]:
                self.send_json(400, {"error": "bot is paused: %s" % bot["name"]})
                return
            job["botId"] = bot["id"]
            job["botName"] = bot["name"]
            job["agent"] = bot.get("agent")
            pass  # bot_body is built below from agent_prompt (attachments included)

        agent_prompt = prompt
        raw_atts = body.get("attachments") or []
        if not isinstance(raw_atts, list) or len(raw_atts) > MAX_ATTACHMENTS:
            self.send_json(400, {"error": "attachments must be a list of at most %d images" % MAX_ATTACHMENTS})
            return
        saved_names = []
        for i, att in enumerate(raw_atts):
            if not isinstance(att, dict):
                self.send_json(400, {"error": "attachment %d is malformed" % (i + 1)})
                return
            match = re.match(r"data:image/(png|jpeg|webp|gif);base64,(.+)", str(att.get("dataUrl") or ""), re.S)
            if not match:
                self.send_json(400, {"error": "attachment %d is not a supported image" % (i + 1)})
                return
            try:
                blob = base64.b64decode(match.group(2), validate=True)
            except Exception:
                self.send_json(400, {"error": "attachment %d is not valid base64" % (i + 1)})
                return
            if len(blob) > MAX_ATTACHMENT_BYTES:
                self.send_json(400, {"error": "attachment %d is too large (max 8 MB)" % (i + 1)})
                return
            ext = {"jpeg": "jpg"}.get(match.group(1), match.group(1))
            ATTACH_DIR.mkdir(parents=True, exist_ok=True)
            fname = "%s-%d.%s" % (job["name"], i, ext)
            (ATTACH_DIR / fname).write_bytes(blob)
            saved_names.append(fname)
            agent_prompt += "\n\n[Attached image: %s — please view it]" % (ATTACH_DIR / fname)
        job["attachments"] = saved_names
        if mode == "bot":
            if project_id:
                bot_body = "Project context: %s (%s)\n\n%s" % (projects[project_id], project_id, agent_prompt)
            else:
                bot_body = agent_prompt

        with LOCK:
            JOBS.append(job)
            save_jobs_locked()
        if mode == "worktree":
            threading.Thread(target=do_worktree_dispatch, args=(job, agent_prompt), daemon=True).start()
        elif mode == "floating":
            threading.Thread(target=do_floating_dispatch, args=(job, agent_prompt), daemon=True).start()
        else:
            threading.Thread(target=do_bot_dispatch, args=(job, bot_body), daemon=True).start()
        self.send_json(202, {"job": job})

    def handle_route(self):
        try:
            body = self.read_json_body()
        except ValueError as exc:
            self.send_json(400, {"error": "bad JSON body: %s" % exc})
            return
        text = str(body.get("text") or "").strip()[:4000]
        if len(text) < 3:
            self.send_json(200, {"targetValue": None, "suggestedValue": None, "confidence": 0, "reason": "too_short"})
            return
        try:
            result = classify_route(text, bool(body.get("hasAttachments")))
        except Exception as exc:
            print("route classify failed: %s" % exc, flush=True)
            result = {"targetValue": None, "suggestedValue": None, "label": None, "confidence": 0, "reason": "unavailable"}
        self.send_json(200, result)

    def handle_route_correct(self):
        try:
            body = self.read_json_body()
        except ValueError as exc:
            self.send_json(400, {"error": "bad JSON body: %s" % exc})
            return
        text = str(body.get("text") or "").strip()[:400]
        target = str(body.get("targetValue") or "")
        if not text or not target:
            self.send_json(400, {"error": "text and targetValue are required"})
            return
        try:
            values = {o["value"] for o in _route_catalog()}
        except Exception as exc:
            self.send_json(500, {"error": "catalog unavailable: %s" % exc})
            return
        if target not in values:
            self.send_json(400, {"error": "unknown target: %s" % target})
            return
        examples = [e for e in _load_route_examples() if not (e.get("text") == text and e.get("targetValue") == target)]
        examples.append({"text": text, "targetValue": target})
        _save_route_examples(examples)
        self.send_json(200, {"ok": True, "examples": len(examples[-50:])})

    def handle_open(self):
        try:
            body = self.read_json_body()
        except ValueError as exc:
            self.send_json(400, {"error": "bad JSON body: %s" % exc})
            return
        worktree_id = str(body.get("worktreeId") or "").strip()
        if "::" not in worktree_id:
            self.send_json(400, {"error": "expected a full worktree id (<repoId>::<path>)"})
            return
        rc, parsed, out, err = run_orca(
            ["worktree", "activate", "--worktree", "id:" + worktree_id, "--json"],
            timeout=120,
        )
        if rc == 0 and (not parsed or parsed.get("ok", True)):
            self.send_json(200, {"ok": True})
        else:
            self.send_json(502, {"error": str(err or out or "activate exited %s" % rc)[:500]})


def main():
    load_jobs()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print("Orca Dispatch on http://%s:%d  (orca: %s)" % (HOST, PORT, ORCA), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped")


if __name__ == "__main__":
    main()
