# Hacksgiving Host 🦃

A Thanksgiving-planning agent built on Claude and deployed on Fly.io.

The agent runs a tool-use loop on the Claude Messages API (`app/agent.py`). It has these tools:

- `turkey_plan`: estimates thaw time, cook time and rest time from the bird's weight and cooking method.
- `cooking_schedule`: works backward from serving time so every dish finishes together.
- `web_search`: Anthropic's server-side web search, for recipes and facts.

A FastAPI server (`app/main.py`) serves a small chat UI at `/` and a JSON API at `POST /api/chat`. Conversations are kept in memory and reset when the Machine restarts.

## Run locally

```sh
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
export ANTHROPIC_API_KEY=...   # your key
uvicorn app.main:app --reload --port 8080
```

## Deploy

```sh
fly secrets set ANTHROPIC_API_KEY=...   # once
fly deploy
```

Pushes to `main` also deploy through `.github/workflows/fly-deploy.yml`. For that to work, add a `FLY_API_TOKEN` repository secret, created with `fly tokens create deploy -x 999999h`.

## Add a tool

Add a function and its JSON schema to `app/tools.py`, then register it in `TOOL_FUNCS` and `TOOL_DEFS`.
