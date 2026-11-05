"""Tests for coaching-agent-service."""
from unittest.mock import MagicMock
from fastapi.testclient import TestClient
import pytest

from app import main
from app.session import SessionUser, current_user
from app.routes import coach
from app.gemini import generate_coaching


def _client(monkeypatch, **patches):
    for name, val in patches.items():
        monkeypatch.setattr(coach, name, val)
    def _fake_user():
        return SessionUser(user_id="u1", telegram_id=42, role="student")
    main.app.dependency_overrides[current_user] = _fake_user
    return TestClient(main.app)


def _teardown():
    main.app.dependency_overrides.pop(current_user, None)


def test_healthz():
    client = TestClient(main.app)
    resp = client.get("/healthz")
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok", "service": "coaching-agent-service"}


def test_coach_next_success(monkeypatch):
    client = _client(
        monkeypatch,
        recent_attempts=lambda uid, lim: [{"movement_id": "m1", "score": 85.0}],
        watch_progress=lambda uid: [],
        candidate_movements=lambda lim: [{"movement_id": "m1"}, {"movement_id": "m2"}],
        movement_exists=lambda mid: mid in {"m1", "m2"},
        save_coaching_note=lambda uid, mid, note, sug: "note-123",
        generate_coaching=lambda atts, prog, cands: {
            "note": "Great focus on footwork. Keep your knees bent.",
            "suggested_movement_id": "m2",
            "suggested_variant_id": None,
        },
    )
    try:
        resp = client.post("/coach/next", json={})
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data["note"] == "Great focus on footwork. Keep your knees bent."
        assert data["suggested_next"]["movement_id"] == "m2"
        assert data["coaching_note_id"] == "note-123"
    finally:
        _teardown()


def test_coach_next_grounding_rejects_hallucination(monkeypatch):
    client = _client(
        monkeypatch,
        recent_attempts=lambda uid, lim: [{"movement_id": "m1"}],
        watch_progress=lambda uid: [],
        candidate_movements=lambda lim: [{"movement_id": "m1"}],
        movement_exists=lambda mid: mid == "m1",
        save_coaching_note=lambda uid, mid, note, sug: "note-124",
        generate_coaching=lambda atts, prog, cands: {
            "note": "Keep going.",
            "suggested_movement_id": "hallucinated_move",
            "suggested_variant_id": None,
        },
    )
    try:
        resp = client.post("/coach/next", json={})
        assert resp.status_code == 200
        data = resp.json()
        assert data["suggested_next"]["movement_id"] is None
    finally:
        _teardown()


def test_coach_next_failure_surfaces_502(monkeypatch):
    def _fail_gemini(*args):
        raise RuntimeError("GEMINI_API_KEY not configured")

    client = _client(
        monkeypatch,
        recent_attempts=lambda uid, lim: [],
        watch_progress=lambda uid: [],
        candidate_movements=lambda lim: [],
        generate_coaching=_fail_gemini,
    )
    try:
        resp = client.post("/coach/next", json={})
        assert resp.status_code == 502
        assert "coaching generation failed" in resp.text
    finally:
        _teardown()


def test_generate_coaching_missing_key(monkeypatch):
    from app import config, gemini
    s = config.Settings(gemini_api_key="")
    monkeypatch.setattr(gemini, "get_settings", lambda: s)
    with pytest.raises(RuntimeError, match="GEMINI_API_KEY not configured"):
        generate_coaching([], [], [])


def test_generate_coaching_success(monkeypatch):
    from app import config, gemini
    s = config.Settings(gemini_api_key="fake-key")
    monkeypatch.setattr(gemini, "get_settings", lambda: s)

    class FakeResponse:
        status_code = 200
        def json(self):
            return {
                "candidates": [{
                    "content": {
                        "parts": [{
                            "text": '{"note": "Solid balance.", "suggested_movement_id": "m1", "suggested_variant_id": null}'
                        }]
                    }
                }]
            }

    class FakeHttpxClient:
        def __init__(self, *args, **kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def post(self, url, headers=None, json=None):
            return FakeResponse()

    import httpx
    monkeypatch.setattr(httpx, "Client", FakeHttpxClient)

    res = generate_coaching([], [], [])
    assert res["note"] == "Solid balance."
    assert res["suggested_movement_id"] == "m1"
