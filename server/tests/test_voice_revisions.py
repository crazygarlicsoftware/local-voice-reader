"""Step 3a: voice revisions and registry locking (Design §5.4)."""
from __future__ import annotations

import asyncio
import io
import json
import shutil
import threading
import time

import httpx
import numpy as np
import pytest
import soundfile as sf

import main
import tts_engine
from tts_engine import TTSEngine


def _write_old_voice(root, voice_id, name="Old", **extra):
    """A voice saved before revisions existed (no "revision" key)."""
    vdir = root / voice_id
    vdir.mkdir()
    meta = {"id": voice_id, "name": name, "ref_text": "hello", "created": 1.0, **extra}
    (vdir / "meta.json").write_text(json.dumps(meta, indent=2))
    (vdir / "ref.wav").write_bytes(b"")
    return vdir / "meta.json"


def _stage(tmp_path, label="staged"):
    """What convert_reference_audio() leaves behind: a directory holding ref.wav."""
    staged = tmp_path / label
    staged.mkdir()
    (staged / "ref.wav").write_bytes(b"RIFF")
    return staged


@pytest.fixture()
def engine(tmp_path):
    return TTSEngine(tmp_path / "voices")


def test_migration_adds_revisions_and_is_idempotent(engine):
    a = _write_old_voice(engine.voices_dir, "a")
    b = _write_old_voice(engine.voices_dir, "b")

    engine.migrate_voice_revisions()
    first = {p: p.read_bytes() for p in (a, b)}
    revisions = {p: json.loads(first[p])["revision"] for p in (a, b)}
    assert all(len(r) == 32 for r in revisions.values())
    assert len(set(revisions.values())) == 2
    assert [v.revision for v in engine.list_voices()] == [revisions[a], revisions[b]]

    engine.migrate_voice_revisions()
    assert {p: p.read_bytes() for p in (a, b)} == first


def test_migration_keeps_existing_revision(engine):
    meta = _write_old_voice(engine.voices_dir, "a", revision="keep-me")
    before = meta.read_bytes()
    engine.migrate_voice_revisions()
    assert meta.read_bytes() == before


def test_broken_meta_json_is_skipped_not_fatal(engine):
    _write_old_voice(engine.voices_dir, "good")
    broken = engine.voices_dir / "broken"
    broken.mkdir()
    (broken / "meta.json").write_text("{not json")
    not_a_dict = engine.voices_dir / "list"
    not_a_dict.mkdir()
    (not_a_dict / "meta.json").write_text("[1, 2]")

    engine.migrate_voice_revisions()

    assert [v.id for v in engine.list_voices()] == ["good"]
    assert (broken / "meta.json").read_text() == "{not json"
    assert (not_a_dict / "meta.json").read_text() == "[1, 2]"


def test_rename_keeps_revision(engine, tmp_path):
    voice = engine.commit_voice("Narrator", "hello", _stage(tmp_path))
    renamed = engine.rename_voice(voice.id, "New name")
    assert renamed.name == "New name"
    assert renamed.id == voice.id
    assert renamed.revision == voice.revision
    assert engine.get_voice(voice.id).revision == voice.revision


def test_delete_and_recreate_gets_a_new_revision(engine, tmp_path):
    first = engine.commit_voice("Narrator", "hello", _stage(tmp_path, "one"))
    assert engine.delete_voice(first.id)
    second = engine.commit_voice("Narrator", "hello", _stage(tmp_path, "two"))
    assert second.id == first.id == "narrator"
    assert second.revision != first.revision
    assert len(second.revision) == 32


def test_commit_voice_moves_ref_and_suffixes_a_taken_id(engine, tmp_path):
    first = engine.commit_voice("Narrator", "hello", _stage(tmp_path, "one"))
    staged = _stage(tmp_path, "two")
    second = engine.commit_voice("Narrator", "hello", staged)
    assert first.id == "narrator"
    assert second.id.startswith("narrator-") and second.id != first.id
    assert not (staged / "ref.wav").exists()
    assert second.ref_wav.read_bytes() == b"RIFF"


def test_commit_voice_skips_a_leftover_directory_without_meta(engine, tmp_path):
    (engine.voices_dir / "narrator").mkdir()  # an interrupted create
    voice = engine.commit_voice("Narrator", "hello", _stage(tmp_path))
    assert voice.id.startswith("narrator-")


def test_meta_json_is_never_half_written(engine, tmp_path, monkeypatch):
    voice = engine.commit_voice("Narrator", "hello", _stage(tmp_path))
    meta_path = voice.ref_wav.parent / "meta.json"
    before = meta_path.read_bytes()

    def broken_dump(obj, f, **kwargs):
        f.write('{"id": "narr')  # partial write, then crash
        raise OSError("disk full")

    monkeypatch.setattr(tts_engine.json, "dump", broken_dump)
    with pytest.raises(OSError):
        engine.rename_voice(voice.id, "Other")

    assert meta_path.read_bytes() == before
    assert not (meta_path.parent / "meta.json.tmp").exists()
    assert engine._lock.acquire(blocking=False)
    engine._lock.release()


def test_delete_voice_waits_for_the_lock(engine, tmp_path):
    voice = engine.commit_voice("Narrator", "hello", _stage(tmp_path))
    done = threading.Event()

    def delete():
        engine.delete_voice(voice.id)
        done.set()

    engine._lock.acquire()
    try:
        worker = threading.Thread(target=delete)
        worker.start()
        time.sleep(0.1)
        assert not done.is_set()
        assert (voice.ref_wav.parent / "meta.json").exists()
    finally:
        engine._lock.release()
    worker.join(timeout=2)
    assert done.is_set()
    assert not voice.ref_wav.parent.exists()


def test_voices_endpoint_lists_revision_and_patch_delete_use_the_executor(
    engine, tmp_path, monkeypatch
):
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main.app.state.deps, "engine", engine)
    voice = engine.commit_voice("Narrator", "hello", _stage(tmp_path))
    executor_thread = main._speak_executor.submit(threading.get_ident).result()
    seen_threads: list[int] = []
    real_rename, real_delete = engine.rename_voice, engine.delete_voice

    def rename(*args):
        seen_threads.append(threading.get_ident())
        return real_rename(*args)

    def delete(*args):
        seen_threads.append(threading.get_ident())
        return real_delete(*args)

    monkeypatch.setattr(engine, "rename_voice", rename)
    monkeypatch.setattr(engine, "delete_voice", delete)

    async def scenario():
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8865") as client:
            listed = await client.get("/voices")
            renamed = await client.patch(f"/voices/{voice.id}", json={"name": "Renamed"})
            missing = await client.patch("/voices/nope", json={"name": "x"})
            empty = await client.patch(f"/voices/{voice.id}", json={"name": "  "})
            deleted = await client.delete(f"/voices/{voice.id}")
            gone = await client.delete(f"/voices/{voice.id}")
        return listed, renamed, missing, empty, deleted, gone

    listed, renamed, missing, empty, deleted, gone = asyncio.run(scenario())
    assert listed.json()["voices"][0]["revision"] == voice.revision
    assert renamed.json()["voice"]["revision"] == voice.revision
    assert renamed.json()["voice"]["name"] == "Renamed"
    assert (missing.status_code, empty.status_code) == (404, 400)
    assert deleted.json() == {"deleted": voice.id}
    assert gone.status_code == 404
    assert seen_threads and set(seen_threads) == {executor_thread}


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
def test_create_voice_endpoint_converts_then_commits(engine, monkeypatch):
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main.app.state.deps, "engine", engine)
    monkeypatch.setattr(engine, "_model", object())  # engine.loaded -> True; preview fails quietly
    buf = io.BytesIO()
    sf.write(buf, np.zeros(2400, dtype=np.float32), 24000, format="WAV")

    async def scenario():
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8865") as client:
            return await client.post(
                "/voices",
                data={"name": "My Voice", "ref_text": "hello"},
                files={"audio": ("clip.wav", buf.getvalue(), "audio/wav")},
            )

    resp = asyncio.run(scenario())
    assert resp.status_code == 200, resp.text
    voice = resp.json()["voice"]
    assert voice["id"] == "my-voice"
    assert len(voice["revision"]) == 32
    assert (engine.voices_dir / "my-voice" / "ref.wav").stat().st_size > 0
    assert engine.get_voice("my-voice").revision == voice["revision"]
