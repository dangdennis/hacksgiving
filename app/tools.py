"""Local tools the Hacksgiving agent can call. Add your own here."""

from __future__ import annotations

import json
import math
from datetime import datetime, timedelta

# Roughly 15 min/lb roasting an unstuffed bird at 325°F; 24h fridge thaw per 4-5 lb.
ROAST_MIN_PER_LB = {"roast": 15, "roast_stuffed": 17, "smoke": 30, "spatchcock": 8}


def turkey_plan(weight_lbs: float, method: str) -> str:
    if weight_lbs <= 0 or weight_lbs > 40:
        raise ValueError("weight_lbs must be between 0 and 40")
    per_lb = ROAST_MIN_PER_LB[method]
    cook_min = math.ceil(weight_lbs * per_lb)
    return json.dumps(
        {
            "fridge_thaw_days": math.ceil(weight_lbs / 4.5),
            "cold_water_thaw_hours": math.ceil(weight_lbs * 0.5),
            "estimated_cook_minutes": cook_min,
            "rest_minutes": 30 if weight_lbs >= 12 else 20,
            "target_internal_temp_f": 165,
            "note": "Estimates only; always check temperature in the thickest part of the thigh.",
        }
    )


def cooking_schedule(dinner_time: str, dishes: list[dict]) -> str:
    """Work backwards from dinner_time so every dish finishes together."""
    serve = datetime.fromisoformat(dinner_time)
    plan = []
    for d in dishes:
        cook_start = serve - timedelta(minutes=d["cook_minutes"] + d.get("rest_minutes", 0))
        prep_start = cook_start - timedelta(minutes=d["prep_minutes"])
        plan.append(
            {
                "_t": prep_start,
                "dish": d["name"],
                "start_prep": prep_start.strftime("%a %H:%M"),
                "start_cooking": cook_start.strftime("%a %H:%M"),
            }
        )
    plan.sort(key=lambda p: p.pop("_t"))
    return json.dumps({"serve_at": serve.strftime("%a %H:%M"), "timeline": plan})


TOOL_FUNCS = {"turkey_plan": turkey_plan, "cooking_schedule": cooking_schedule}

TOOL_DEFS = [
    {
        "name": "turkey_plan",
        "description": "Thaw and cook-time estimates for a whole turkey. Use whenever the user mentions a turkey size.",
        "strict": True,
        "input_schema": {
            "type": "object",
            "properties": {
                "weight_lbs": {"type": "number", "description": "Turkey weight in pounds."},
                "method": {"type": "string", "enum": list(ROAST_MIN_PER_LB)},
            },
            "required": ["weight_lbs", "method"],
            "additionalProperties": False,
        },
    },
    {
        "name": "cooking_schedule",
        "description": "Build a backwards timeline from the serving time so all dishes finish together.",
        "strict": True,
        "input_schema": {
            "type": "object",
            "properties": {
                "dinner_time": {"type": "string", "description": "ISO 8601 local datetime, e.g. 2026-11-26T17:00."},
                "dishes": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "prep_minutes": {"type": "integer"},
                            "cook_minutes": {"type": "integer"},
                            "rest_minutes": {"type": "integer"},
                        },
                        "required": ["name", "prep_minutes", "cook_minutes", "rest_minutes"],
                        "additionalProperties": False,
                    },
                },
            },
            "required": ["dinner_time", "dishes"],
            "additionalProperties": False,
        },
    },
]


def run_tool(name: str, args: dict) -> tuple[str, bool]:
    """Returns (content, is_error)."""
    fn = TOOL_FUNCS.get(name)
    if fn is None:
        return f"Unknown tool: {name}", True
    try:
        return fn(**args), False
    except Exception as e:  # report tool failures back to Claude rather than crashing
        return f"Error: {e}", True
