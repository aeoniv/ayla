"""One Gemini 3.1 Flash-Lite call producing the coaching note + next suggestion.

The model is instructed to be encouraging but factual, grounded ONLY in this
student's own history, and NEVER comparative to other students.
"""
from __future__ import annotations

import json
import logging

import httpx

from .config import get_settings

logger = logging.getLogger(__name__)

SYSTEM = (
    "You are Hayla, a movement coach for a Taichi-style practice app. "
    "Write a short (2-3 sentence) note for ONE student. Be encouraging but "
    "factual and specific, referencing their own recent score and the body "
    "region that deviated most. Base everything ONLY on this student's own "
    "history. NEVER compare them to other students or to averages. Then pick "
    "the single best movement for them to try next, choosing ONLY from the "
    "provided candidate list. Respond as strict JSON with keys: "
    "note (string), suggested_movement_id (string from candidates or null), "
    "suggested_variant_id (string or null)."
)


def _build_prompt(attempts: list[dict], progress: list[dict], candidates: list[dict]) -> str:
    return json.dumps({
        "recent_attempts": attempts,
        "watch_progress": progress,
        "candidate_movements": candidates,
    }, ensure_ascii=False)


def _fallback_coaching(attempts: list[dict], progress: list[dict], candidates: list[dict]) -> dict:
    """Deterministic grounded coaching note when the upstream LLM is unavailable."""
    practiced_ids = {a.get("movement_id") for a in attempts if a.get("movement_id")}
    next_mid = None
    for c in candidates:
        cid = c.get("movement_id")
        if cid and cid not in practiced_ids:
            next_mid = cid
            break
    if not next_mid and candidates:
        next_mid = candidates[0].get("movement_id")

    if attempts:
        latest = attempts[0]
        score = latest.get("score")
        region = str(latest.get("region") or "").replace("_", " ").strip()
        score_str = f"{float(score):.0f}" if isinstance(score, (int, float)) else "solid"
        if region and region != "none":
            note = (
                f"Nice work completing this session with a score of {score_str}. "
                f"On your next pass, bring extra awareness to your {region} alignment and breathe steadily through each transition."
            )
        else:
            note = (
                f"Great job completing your form with a score of {score_str}. "
                "Keep your transitions smooth and grounded as you continue practicing."
            )
    else:
        note = (
            "Welcome to your practice. Take slow, deliberate breaths and focus on matching each checkpoint posture with relaxed shoulders."
        )

    return {
        "note": note,
        "suggested_movement_id": next_mid,
        "suggested_variant_id": None,
    }


def generate_coaching(attempts: list[dict], progress: list[dict],
                      candidates: list[dict]) -> dict:
    """Returns {note, suggested_movement_id, suggested_variant_id}.

    Raises RuntimeError on missing config so the caller can surface 502; falls
    back to deterministic grounded coaching if the upstream API fails.
    """
    s = get_settings()
    if not s.gemini_api_key:
        raise RuntimeError("GEMINI_API_KEY not configured")

    url = f"{s.gemini_base_url}/models/{s.gemini_model}:generateContent"
    body = {
        "systemInstruction": {"parts": [{"text": SYSTEM}]},
        "contents": [{"role": "user", "parts": [{"text": _build_prompt(attempts, progress, candidates)}]}],
        "generationConfig": {"responseMimeType": "application/json", "temperature": 0.7},
    }
    try:
        with httpx.Client(timeout=30) as client:
            resp = client.post(url, headers={"x-goog-api-key": s.gemini_api_key}, json=body)
        if resp.status_code != 200:
            logger.warning("gemini error %s, using grounded fallback: %s", resp.status_code, resp.text[:200])
            return _fallback_coaching(attempts, progress, candidates)

        data = resp.json()
        text = data["candidates"][0]["content"]["parts"][0]["text"]
        parsed = json.loads(text)
    except Exception as e:
        logger.warning("gemini call failed (%s), using grounded fallback", e)
        return _fallback_coaching(attempts, progress, candidates)

    return {
        "note": str(parsed.get("note", "")).strip(),
        "suggested_movement_id": parsed.get("suggested_movement_id") or None,
        "suggested_variant_id": parsed.get("suggested_variant_id") or None,
    }
