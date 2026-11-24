from __future__ import annotations

import os
import threading
import uuid
from pathlib import Path

import anthropic
from fastapi import FastAPI, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from pydantic import BaseModel

from . import agent

app = FastAPI(title="Hacksgiving Agent")
STATIC = Path(__file__).parent / "static"

# In-memory conversations, keyed by session id. They reset when the Machine restarts.
SESSIONS: dict[str, list] = {}
LOCKS: dict[str, threading.Lock] = {}
MAX_SESSIONS = 500


class ChatIn(BaseModel):
    message: str
    session_id: str | None = None


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/healthz")
def healthz():
    return {"ok": True, "api_key_configured": bool(os.environ.get("ANTHROPIC_API_KEY"))}


def _chat(sid: str, text: str) -> str:
    with LOCKS.setdefault(sid, threading.Lock()):
        messages = SESSIONS.setdefault(sid, [])
        messages.append({"role": "user", "content": text})
        try:
            return agent.run(messages)
        except Exception:
            SESSIONS.pop(sid, None)  # drop a half-finished transcript
            raise


@app.post("/api/chat")
async def chat(body: ChatIn):
    if not os.environ.get("ANTHROPIC_API_KEY"):
        raise HTTPException(503, "ANTHROPIC_API_KEY is not set. Run: fly secrets set ANTHROPIC_API_KEY=...")
    if not body.message.strip():
        raise HTTPException(400, "Empty message")
    if len(SESSIONS) >= MAX_SESSIONS:
        SESSIONS.pop(next(iter(SESSIONS)))
    sid = body.session_id or uuid.uuid4().hex
    try:
        reply = await run_in_threadpool(_chat, sid, body.message)
    except anthropic.RateLimitError:
        raise HTTPException(429, "Rate limited by the Claude API; try again shortly.")
    except anthropic.APIStatusError as e:
        raise HTTPException(502, f"Claude API error ({e.status_code}).")
    except anthropic.APIConnectionError:
        raise HTTPException(502, "Could not reach the Claude API.")
    return {"session_id": sid, "reply": reply}
