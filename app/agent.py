"""The agent loop: Claude + local tools + web search, on the Messages API."""

from __future__ import annotations

import os

import anthropic

from .tools import TOOL_DEFS, run_tool

MODEL = os.environ.get("CLAUDE_MODEL", "claude-opus-5-5")
MAX_TURNS = 10

SYSTEM = """You are the Hacksgiving Host, a friendly agent that helps people plan and pull off \
a Thanksgiving gathering: menus, turkey math, cooking timelines, shopping lists, and \
accommodating dietary needs. Use the turkey_plan and cooking_schedule tools for any \
timing math instead of estimating in your head, and web search for recipes or facts you \
are unsure of. Keep answers concise and skimmable."""

TOOLS = TOOL_DEFS + [{"type": "web_search_20260209", "name": "web_search", "max_uses": 3}]

_client: anthropic.Anthropic | None = None


def client() -> anthropic.Anthropic:
    global _client
    if _client is None:
        _client = anthropic.Anthropic()
    return _client


def run(messages: list) -> str:
    """Run the agent loop until Claude finishes. Mutates `messages` with the full
    transcript (including thinking/tool blocks) so it can be replayed unchanged next turn."""
    for _ in range(MAX_TURNS):
        resp = client().beta.messages.create(
            model=MODEL,
            max_tokens=16000,
            system=SYSTEM,
            tools=TOOLS,
            messages=messages,
            thinking={"type": "adaptive"},
            output_config={"effort": "medium"},
            # Server-side fallback if a safety classifier declines on this model.
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
        )
        messages.append({"role": "assistant", "content": resp.content})

        if resp.stop_reason == "refusal":
            return "Sorry, I can't help with that one."
        if resp.stop_reason == "pause_turn":
            continue  # long server-tool turn; re-send so the server resumes it
        if resp.stop_reason != "tool_use":
            text = "".join(b.text for b in resp.content if b.type == "text")
            if resp.stop_reason == "max_tokens":
                text += "\n\n_(response was cut off)_"
            return text

        results = []
        for block in resp.content:
            if block.type == "tool_use":
                out, is_err = run_tool(block.name, block.input)
                results.append(
                    {"type": "tool_result", "tool_use_id": block.id, "content": out, "is_error": is_err}
                )
        messages.append({"role": "user", "content": results})

    return "I hit my step limit on that one; try asking a narrower question."
