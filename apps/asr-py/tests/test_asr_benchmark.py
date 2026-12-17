"""Tests for Phase 11C offline multilingual ASR benchmark (app.bench.asr_benchmark)."""

from __future__ import annotations

import hashlib
import json
import struct
import wave
from pathlib import Path

import pytest

from app.bench.asr_benchmark import (
    AsrCase,
    BenchmarkGuardError,
    DatasetInventory,
    OfflineModelRunner,
    discover_asr_cases,
    evaluate_asr_benchmark,
    extract_error_examples,
    mer_count,
    parse_model_spec,
    write_asr_benchmark_outputs,
)


def _write_wav(path: Path, seconds: float = 0.2) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    n_samples = int(16000 * seconds)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(struct.pack("<" + "h" * n_samples, *([0] * n_samples)))
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _case_json(
    case_id: str,
    *,
    audio_file: str | None = None,
    sha256: str | None = None,
    synthetic: bool = True,
    text: str = "મને તાવ છે",
    lang: str = "gu",
    consent_status: str | None = None,
    provenance: str | None = None,
) -> dict:
    doc: dict = {
        "schema_version": "1",
        "id": case_id,
        "synthetic": synthetic,
        "acted": not synthetic,
        "audio": {"file": audio_file, "sha256": sha256, "duration_s": 1.0, "noise_level": "clean"},
        "speakers": [{"id": "s1", "role": "patient", "gender": "unknown", "actor_id": "A01"}],
        "language_tags": ["gu", "en"] if lang == "mixed" else [lang],
        "transcript": {
            "segments": [{"idx": 0, "speaker": "s1", "text": text, "lang": lang}] if text else []
        },
        "gold_facts": [],
    }
    if consent_status is not None:
        doc["consent_status"] = consent_status
    if provenance is not None:
        doc["provenance"] = provenance
    return doc


def test_discover_cases_validates_audio_reference_duplicates_and_consent(tmp_path: Path) -> None:
    cases = tmp_path / "cases"
    audio = tmp_path / "audio"
    own = tmp_path / "own"
    cases.mkdir()
    audio.mkdir()
    own.mkdir()

    wav_hash = _write_wav(audio / "c1.wav")
    (cases / "01_c1.json").write_text(
        json.dumps(_case_json("c1", audio_file="c1.wav", sha256=wav_hash)), encoding="utf-8"
    )
    # Duplicate id
    (cases / "02_c1_dup.json").write_text(
        json.dumps(_case_json("c1", audio_file="c1.wav", sha256=wav_hash)), encoding="utf-8"
    )
    # Text-only case (no audio)
    (cases / "03_text_only.json").write_text(
        json.dumps(_case_json("c2", audio_file=None, sha256=None)), encoding="utf-8"
    )
    # Missing audio file on disk
    (cases / "04_missing_wav.json").write_text(
        json.dumps(_case_json("c3", audio_file="nope.wav")), encoding="utf-8"
    )
    # Empty reference transcript
    (cases / "05_empty_ref.json").write_text(
        json.dumps(_case_json("c4", audio_file="c1.wav", text="   ")), encoding="utf-8"
    )
    # Non-synthetic missing consent/provenance
    (cases / "06_no_consent.json").write_text(
        json.dumps(_case_json("c5", audio_file="c1.wav", sha256=wav_hash, synthetic=False)),
        encoding="utf-8",
    )
    # Hash mismatch
    (cases / "07_bad_hash.json").write_text(
        json.dumps(_case_json("c6", audio_file="c1.wav", sha256="0" * 64)), encoding="utf-8"
    )

    inv = discover_asr_cases(cases_dir=cases, audio_dirs=[audio], own_dir=own)
    assert [c.case_id for c in inv.evaluable_cases] == ["c1"]
    reasons = {e.case_id: e.reason for e in inv.excluded_cases}
    assert reasons["c1"] == "duplicate_case_id"
    assert reasons["c2"] == "text_only_case_no_audio"
    assert reasons["c3"] == "missing_audio_file"
    assert reasons["c4"] == "missing_reference_transcript"
    assert reasons["c5"] == "missing_consent_or_provenance"
    assert reasons["c6"] == "invalid_audio_hash"


def test_blocks_cloud_and_mock_engines() -> None:
    with pytest.raises(BenchmarkGuardError):
        parse_model_spec("sarvam")
    with pytest.raises(BenchmarkGuardError):
        parse_model_spec("sarvam_batch:saarika")
    with pytest.raises(BenchmarkGuardError):
        parse_model_spec("mock")


def test_model_unavailable_reports_cleanly_without_download() -> None:
    runner = OfflineModelRunner(
        spec="faster-whisper:medium",
        engine_name="faster-whisper",
        model_id="medium",
    )
    ok, reason = runner.check_available()
    assert ok is False
    assert "missing" in reason.lower() or "not installed" in reason.lower()

    inv = DatasetInventory(total_case_files=0, evaluable_cases=[], excluded_cases=[])
    res = evaluate_asr_benchmark(inv, ["faster-whisper:medium"])
    assert res["models"][0]["status"] == "model_unavailable"
    assert res["aggregates"] == {}


def test_mer_unicode_normalization_and_empty_hypothesis() -> None:
    # Exact match with zero-width joiner and NFC normalization
    m_exact = mer_count("તાવ\u200c અને ખાંસી", "તાવ અને ખાંસી")
    assert m_exact.errors == 0
    assert m_exact.rate == 0.0

    # Script-aware Devanagari -> Gujarati mapping
    m_script = mer_count("મને તાવ છે", "मने ताव छे", script_aware=True)
    assert m_script.errors == 0

    # Empty hypothesis -> all reference words deleted -> MER 1.0
    m_empty = mer_count("fever cough three days", "")
    assert m_empty.errors == 4
    assert m_empty.rate == 1.0


def test_error_categories_and_reproducible_outputs(tmp_path: Path) -> None:
    wav_path = tmp_path / "c1.wav"
    sha = _write_wav(wav_path, 2.0)
    case = AsrCase(
        case_id="c1",
        audio_path=wav_path,
        audio_sha256=sha,
        reference_text="ના તાવ નથી paracetamol three days",
        language_tags=("gu", "en"),
        language_mix="mixed",
        duration_s=2.0,
        speaker_count=1,
        provenance="synthetic_tts",
        consent_status="synthetic_no_human",
        split="dev",
        restrictions="simulated_only_no_third_party_upload",
    )
    inv = DatasetInventory(total_case_files=1, evaluable_cases=[case], excluded_cases=[])

    def fake_offline_decode(_runner: OfflineModelRunner, _case: AsrCase) -> tuple[str, float]:
        return "તાવ છે paracetamol five days", 0.5

    res1 = evaluate_asr_benchmark(inv, ["faster-whisper:small"], transcribe_fn=fake_offline_decode)
    res2 = evaluate_asr_benchmark(inv, ["faster-whisper:small"], transcribe_fn=fake_offline_decode)

    assert res1["aggregates"] == res2["aggregates"]
    assert res1["per_clip"] == res2["per_clip"]
    assert res1["privacy_safeguards"]["simulated_data_only"] is True
    assert res1["privacy_safeguards"]["third_party_cloud_asr_blocked"] is True

    examples = extract_error_examples(
        "c1", "faster-whisper:small", case.reference_text, "તાવ છે paracetamol five days"
    )
    cats = {e["category"] for e in examples}
    assert "negation" in cats
    assert "numbers_durations" in cats

    out_dir = tmp_path / "out"
    write_asr_benchmark_outputs(res1, out_dir)
    for fname in (
        "manifest.json",
        "per_clip.json",
        "per_clip.csv",
        "aggregate.json",
        "aggregate.csv",
        "error_examples.json",
        "report.md",
        "summary.md",
    ):
        assert (out_dir / fname).exists(), f"missing {fname}"

    reloaded = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    assert reloaded["asr_benchmark"]["dataset_inventory"]["evaluable_case_ids"] == ["c1"]
