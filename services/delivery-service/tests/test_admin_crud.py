"""Unit tests for Admin Movement & Variant update and delete endpoints."""
import pytest
from fastapi.testclient import TestClient

from app import main
from app.deps import SessionUser, require_owner
from app.routes import admin


class FakeDocSnap:
    def __init__(self, data, doc_id="doc1"):
        self._data = data
        self.id = doc_id
        self.exists = data is not None

    def to_dict(self):
        return self._data


class FakeDocRef:
    def __init__(self, data, doc_id="doc1"):
        self._data = data
        self.id = doc_id
        self.updated = {}
        self.deleted = False

    def get(self):
        return FakeDocSnap(self._data if not self.deleted else None, self.id)

    def update(self, updates):
        self.updated.update(updates)
        if self._data:
            self._data.update(updates)

    def delete(self):
        self.deleted = True


class FakeCollection:
    def __init__(self, docs_map):
        self._docs = docs_map

    def document(self, doc_id):
        if doc_id not in self._docs:
            self._docs[doc_id] = FakeDocRef(None, doc_id)
        return self._docs[doc_id]

    def where(self, field, op, val):
        matches = [d for d in self._docs.values() if d._data and d._data.get(field) == val]
        return FakeQuery(matches)


class FakeQuery:
    def __init__(self, items):
        self._items = items

    def stream(self):
        for item in self._items:
            snap = item.get()
            snap.reference = item
            yield snap


class FakeDB:
    def __init__(self):
        self._colls = {}

    def collection(self, name):
        if name not in self._colls:
            self._colls[name] = FakeCollection({})
        return self._colls[name]


def _owner_client():
    main.app.dependency_overrides[require_owner] = lambda: SessionUser("u1", 42, "owner")
    return TestClient(main.app)


def _teardown():
    main.app.dependency_overrides.pop(require_owner, None)


def test_update_movement_fields(monkeypatch):
    fdb = FakeDB()
    mv_ref = FakeDocRef({
        "name": "Old Name",
        "description": "Old Desc",
        "price_stars": 10,
        "style_id": "s1",
        "teaser_video_path": "movements/m1/teaser.mp4",
        "full_video_path": "movements/m1/full.mp4",
    }, "m1")
    fdb._colls["movements"] = FakeCollection({"m1": mv_ref})

    monkeypatch.setattr(admin, "db", lambda: fdb)
    monkeypatch.setattr(admin, "doc_exists", lambda coll, id: True)

    client = _owner_client()
    try:
        r = client.patch("/admin/movement/m1", json={
            "name": "New Name",
            "price_stars": 25,
            "description": "New Desc",
        })
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["ok"] is True
        assert mv_ref._data["name"] == "New Name"
        assert mv_ref._data["price_stars"] == 25
        assert mv_ref._data["description"] == "New Desc"
    finally:
        _teardown()


def test_update_movement_not_found(monkeypatch):
    fdb = FakeDB()
    monkeypatch.setattr(admin, "db", lambda: fdb)
    client = _owner_client()
    try:
        r = client.patch("/admin/movement/nonexistent", json={"name": "New"})
        assert r.status_code == 404
    finally:
        _teardown()


def test_delete_movement_cascades_variants(monkeypatch):
    fdb = FakeDB()
    mv_ref = FakeDocRef({
        "name": "Form to Delete",
        "teaser_video_path": "movements/m1/teaser.mp4",
        "full_video_path": "movements/m1/full.mp4",
    }, "m1")
    var_ref = FakeDocRef({
        "movement_id": "m1",
        "teaser_video_path": "variants/v1/teaser.mp4",
        "full_video_path": "variants/v1/full.mp4",
    }, "v1")
    fdb._colls["movements"] = FakeCollection({"m1": mv_ref})
    fdb._colls["movement_style_variants"] = FakeCollection({"v1": var_ref})

    deleted_gcs = []
    monkeypatch.setattr(admin, "db", lambda: fdb)
    monkeypatch.setattr(admin, "gcs_delete", lambda path: deleted_gcs.append(path))

    client = _owner_client()
    try:
        r = client.delete("/admin/movement/m1")
        assert r.status_code == 200, r.text
        assert r.json() == {"ok": True, "deleted_movement_id": "m1"}
        assert mv_ref.deleted is True
        assert var_ref.deleted is True
        assert "movements/m1/teaser.mp4" in deleted_gcs
        assert "movements/m1/full.mp4" in deleted_gcs
        assert "variants/v1/teaser.mp4" in deleted_gcs
        assert "variants/v1/full.mp4" in deleted_gcs
    finally:
        _teardown()


def test_update_variant_fields(monkeypatch):
    fdb = FakeDB()
    var_ref = FakeDocRef({
        "movement_id": "m1",
        "style_id": "s1",
        "avatar_id": "a1",
        "price_stars": 15,
    }, "v1")
    fdb._colls["movement_style_variants"] = FakeCollection({"v1": var_ref})

    monkeypatch.setattr(admin, "db", lambda: fdb)
    monkeypatch.setattr(admin, "doc_exists", lambda coll, id: True)

    client = _owner_client()
    try:
        r = client.patch("/admin/movement-variant/v1", json={"price_stars": 30})
        assert r.status_code == 200, r.text
        assert var_ref._data["price_stars"] == 30
    finally:
        _teardown()


def test_delete_variant(monkeypatch):
    fdb = FakeDB()
    var_ref = FakeDocRef({
        "movement_id": "m1",
        "teaser_video_path": "variants/v1/teaser.mp4",
        "full_video_path": "variants/v1/full.mp4",
    }, "v1")
    fdb._colls["movement_style_variants"] = FakeCollection({"v1": var_ref})

    deleted_gcs = []
    monkeypatch.setattr(admin, "db", lambda: fdb)
    monkeypatch.setattr(admin, "gcs_delete", lambda path: deleted_gcs.append(path))

    client = _owner_client()
    try:
        r = client.delete("/admin/movement-variant/v1")
        assert r.status_code == 200, r.text
        assert var_ref.deleted is True
        assert "variants/v1/teaser.mp4" in deleted_gcs
        assert "variants/v1/full.mp4" in deleted_gcs
    finally:
        _teardown()

