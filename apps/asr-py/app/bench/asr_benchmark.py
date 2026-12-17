"""Offline multilingual ASR benchmark and evaluation (Phase 11C).

  python -m app.bench.asr_benchmark [--models faster-whisper:small] [--out-dir results/...]

Evaluates ONLY real, locally permitted offline ASR models against verified audio + reference transcripts.
Never uploads audio to cloud/third-party APIs, never downloads model weights automatically, and never uses
the mock ASR engine to produce measured accuracy numbers.
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import hashlib
import json
import re
import sys
import time
from collections import Counter, defaultdict
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.asr.fasterwhisper import FasterWhisperEngine
from app.asr.models import WHISPER_MODELS
from app.bench.metrics import ErrorCount, cer_count, language_segmented_asr, micro
from app.config import REPO_ROOT
from app.own_voice import OWN_DIR
from app.smoke import _run_once, load_wav_16k_mono
from app.wer import align, script_share, to_gujarati, wer_report, words

ALLOWED_PROVENANCE = frozenset(
    {"self_recorded", "consent_authorized_acted", "synthetic_tts", "approved_other"}
)
ALLOWED_CONSENT = frozenset({"owner_own_voice", "consent_signed", "synthetic_no_human"})
CLOUD_ENGINES = frozenset({"sarvam", "sarvam_batch"})
ERROR_CATEGORIES = (
    "negation",
    "symptom_terminology",
    "numbers_durations",
    "medicine_names",
    "language_switch_boundary",
)

_NEGATION_WORDS = frozenset({"no", "not", "never", "none", "ના", "નથી", "નહીં", "नहीं", "ना", "न"})
_NUMBER_DURATION_RE = re.compile(
    r"^(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|ninety|hundred|five|"
    r"day|days|week|weeks|month|months|દિવસ|વાર|વખત|ત્રણ|પાંચ|બે|एक|दो|तीन|पांच|दिन)$",
    re.IGNORECASE,
)
_MEDICINE_WORDS = frozenset(
    {"paracetamol", "amoxicillin", "azithromycin", "ibuprofen", "metformin"}
)
_SYMPTOM_WORDS = frozenset(
    {
        "fever",
        "cough",
        "pain",
        "headache",
        "temperature",
        "allergy",
        "તાવ",
        "ખાંસી",
        "દુખાવો",
        "શરદી",
        "એલર્જી",
        "खांसी",
        "दर्द",
        "एलर्जी",
    }
)


class BenchmarkGuardError(Exception):
    """Raised when a privacy, consent, mock, or cloud-upload guard is violated."""


@dataclass(frozen=True)
class AsrCase:
    case_id: str
    audio_path: Path
    audio_sha256: str
    reference_text: str
    language_tags: tuple[str, ...]
    language_mix: str
    duration_s: float
    speaker_count: int | None
    provenance: str
    consent_status: str
    split: str
    restrictions: str
    segments: tuple[dict[str, Any], ...] = ()


@dataclass(frozen=True)
class ExcludedCase:
    case_id: str
    reason: str
    detail: str


@dataclass
class DatasetInventory:
    total_case_files: int
    evaluable_cases: list[AsrCase] = field(default_factory=list)
    excluded_cases: list[ExcludedCase] = field(default_factory=list)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _load_own_manifest(own_dir: Path) -> dict[str, tuple[Path, str]]:
    """Returns sha256 -> (path, voice) for files listed in audio/own/manifest.json."""
    manifest_file = own_dir / "manifest.json"
    if not manifest_file.exists():
        return {}
    raw = json.loads(manifest_file.read_text(encoding="utf-8"))
    by_hash: dict[str, tuple[Path, str]] = {}
    for filename, meta in (raw.get("files") or {}).items():
        if isinstance(meta, dict) and isinstance(meta.get("sha256"), str):
            by_hash[meta["sha256"]] = (own_dir / filename, str(meta.get("voice", "")))
    return by_hash


def _extract_reference_text(data: dict[str, Any]) -> tuple[str, tuple[dict[str, Any], ...]]:
    transcript = data.get("transcript") or {}
    segs = transcript.get("segments") or []
    valid_segs: list[dict[str, Any]] = []
    texts: list[str] = []
    for seg in segs:
        if isinstance(seg, dict) and isinstance(seg.get("text"), str) and seg["text"].strip():
            valid_segs.append(seg)
            texts.append(seg["text"].strip())
    return " ".join(texts).strip(), tuple(valid_segs)


def discover_asr_cases(
    cases_dir: Path | None = None,
    audio_dirs: Sequence[Path] | None = None,
    own_dir: Path = OWN_DIR,
    split_file: Path | None = None,
) -> DatasetInventory:
    """Discovers evaluable audio cases and explicitly records every excluded case."""
    cdir = cases_dir or (REPO_ROOT / "data" / "bench" / "cases")
    adirs = list(audio_dirs or [REPO_ROOT / "data" / "bench", own_dir])
    sfile = split_file or (REPO_ROOT / "data" / "bench" / "split.json")
    split_map: dict[str, str] = {}
    if sfile.exists():
        sdata = json.loads(sfile.read_text(encoding="utf-8"))
        for k, v in (sdata.get("cases") or {}).items():
            split_map[str(k)] = str(v)

    own_by_hash = _load_own_manifest(own_dir)
    inventory = DatasetInventory(total_case_files=0)
    if not cdir.exists():
        return inventory

    seen_ids: set[str] = set()
    for path in sorted(cdir.glob("*.json")):
        inventory.total_case_files += 1
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            inventory.excluded_cases.append(
                ExcludedCase(path.stem, "invalid_json", f"{path.name}: {exc}")
            )
            continue

        cid = str(data.get("id") or path.stem)
        if cid in seen_ids:
            inventory.excluded_cases.append(
                ExcludedCase(cid, "duplicate_case_id", f"Duplicate case_id in {path.name}")
            )
            continue
        seen_ids.add(cid)

        ref_text, segs = _extract_reference_text(data)
        if not ref_text:
            inventory.excluded_cases.append(
                ExcludedCase(cid, "missing_reference_transcript", "No non-empty reference text")
            )
            continue

        audio = data.get("audio") or {}
        audio_file = audio.get("file")
        expected_hash = audio.get("sha256")
        resolved_audio: Path | None = None
        provenance = str(data.get("provenance") or "")
        consent_status = str(data.get("consent_status") or "")

        if isinstance(audio_file, str) and audio_file.strip():
            for base in adirs:
                candidate = base / audio_file
                if candidate.exists():
                    resolved_audio = candidate
                    break
            if resolved_audio is None:
                inventory.excluded_cases.append(
                    ExcludedCase(cid, "missing_audio_file", f"Audio file not found: {audio_file}")
                )
                continue
        elif isinstance(expected_hash, str) and expected_hash in own_by_hash:
            cand, voice = own_by_hash[expected_hash]
            if cand.exists():
                resolved_audio = cand
                if not provenance and voice == "owner":
                    provenance = "self_recorded"
                if not consent_status and voice == "owner":
                    consent_status = "owner_own_voice"

        if resolved_audio is None:
            inventory.excluded_cases.append(
                ExcludedCase(
                    cid,
                    "text_only_case_no_audio",
                    "audio.file is null and no matching verified audio in own manifest",
                )
            )
            continue

        actual_hash = _sha256_file(resolved_audio)
        if isinstance(expected_hash, str) and expected_hash and actual_hash != expected_hash:
            inventory.excluded_cases.append(
                ExcludedCase(
                    cid,
                    "invalid_audio_hash",
                    f"SHA-256 mismatch for {resolved_audio.name}",
                )
            )
            continue

        if data.get("synthetic") is True and not provenance:
            provenance = "synthetic_tts"
            consent_status = consent_status or "synthetic_no_human"

        if provenance not in ALLOWED_PROVENANCE or consent_status not in ALLOWED_CONSENT:
            inventory.excluded_cases.append(
                ExcludedCase(
                    cid,
                    "missing_consent_or_provenance",
                    f"provenance={provenance!r}, consent_status={consent_status!r}",
                )
            )
            continue

        duration_s = audio.get("duration_s")
        if not isinstance(duration_s, (int, float)) or duration_s <= 0:
            _, dur = load_wav_16k_mono(resolved_audio, max_seconds=3600.0)
            duration_s = float(dur)

        tags = tuple(str(t) for t in (data.get("language_tags") or []) if isinstance(t, str))
        lang_mix = "mixed" if len(tags) > 1 else (tags[0] if tags else "unknown")
        speakers = data.get("speakers") or []
        speaker_count = len(speakers) if isinstance(speakers, list) and speakers else None

        inventory.evaluable_cases.append(
            AsrCase(
                case_id=cid,
                audio_path=resolved_audio,
                audio_sha256=actual_hash,
                reference_text=ref_text,
                language_tags=tags,
                language_mix=lang_mix,
                duration_s=round(float(duration_s), 3),
                speaker_count=speaker_count,
                provenance=provenance,
                consent_status=consent_status,
                split=split_map.get(cid, str(data.get("split") or "dev")),
                restrictions=str(
                    data.get("restrictions") or "simulated_only_no_third_party_upload"
                ),
                segments=segs,
            )
        )

    return inventory


def mer_count(reference: str, hypothesis: str, script_aware: bool = True) -> ErrorCount:
    """Mixed Error Rate: (S + D + I) / (S + D + I + H), bounded in [0, 1]."""
    ref_words = words(reference)
    hyp_words = words(hypothesis)
    if script_aware:
        ref_words = [to_gujarati(w) for w in ref_words]
        hyp_words = [to_gujarati(w) for w in hyp_words]
    ops = align(ref_words, hyp_words)
    hits = sum(1 for op, _, _ in ops if op == "ok")
    edits = sum(1 for op, _, _ in ops if op != "ok")
    total_units = hits + edits
    return ErrorCount(total_units, edits)


def _classify_error(ref_word: str | None, hyp_word: str | None) -> str:
    tokens = [w for w in (ref_word, hyp_word) if w]
    if any(t in _NEGATION_WORDS for t in tokens):
        return "negation"
    if any(t in _MEDICINE_WORDS for t in tokens):
        return "medicine_names"
    if any(t in _SYMPTOM_WORDS for t in tokens):
        return "symptom_terminology"
    if any(_NUMBER_DURATION_RE.match(t) for t in tokens):
        return "numbers_durations"
    if ref_word and hyp_word:
        ref_share = script_share(ref_word)
        hyp_share = script_share(hyp_word)
        ref_latin = ref_share["latin"] > 50
        hyp_latin = hyp_share["latin"] > 50
        if ref_latin != hyp_latin:
            return "language_switch_boundary"
    return "lexical_other"


def extract_error_examples(
    case_id: str,
    model_spec: str,
    reference: str,
    hypothesis: str,
    limit: int = 25,
) -> list[dict[str, Any]]:
    """Extracts aligned word-level error operations with explicit research error categories."""
    ref_words = [to_gujarati(w) for w in words(reference)]
    hyp_words = [to_gujarati(w) for w in words(hypothesis)]
    ops = align(ref_words, hyp_words)
    examples: list[dict[str, Any]] = []
    for op, r_word, h_word in ops:
        if op == "ok":
            continue
        examples.append(
            {
                "case_id": case_id,
                "model": model_spec,
                "op": op,
                "reference": r_word,
                "hypothesis": h_word,
                "category": _classify_error(r_word, h_word),
            }
        )
        if len(examples) >= limit:
            break
    return examples


@dataclass
class OfflineModelRunner:
    """Descriptor + factory for a real offline ASR model (never mock, never cloud)."""

    spec: str
    engine_name: str
    model_id: str
    device: str = "cpu"
    compute_type: str = "int8"
    decoding_settings: dict[str, Any] = field(default_factory=dict)

    def check_available(self) -> tuple[bool, str]:
        if self.engine_name in CLOUD_ENGINES:
            raise BenchmarkGuardError(
                f"Refused cloud ASR engine '{self.engine_name}': third-party audio upload is blocked."
            )
        if self.engine_name == "mock":
            raise BenchmarkGuardError(
                "Refused 'mock' ASR engine: mock outputs cannot be used for accuracy benchmarking."
            )
        if self.engine_name == "faster-whisper":
            size = self.model_id
            if size not in WHISPER_MODELS:
                return False, f"Unknown Whisper model size '{size}'"
            local_dir = REPO_ROOT / "data" / "models" / f"whisper-{size}"
            if not local_dir.exists() or not (local_dir / "model.bin").exists():
                return (
                    False,
                    f"Local model weights missing at {local_dir} (automatic download disabled)",
                )
            try:
                import faster_whisper  # noqa: F401, PLC0415
            except ImportError:
                return False, "Python package 'faster-whisper' is not installed"
            return True, "ready"
        return False, f"Unsupported or unavailable offline engine '{self.engine_name}'"

    def build_engine(self) -> FasterWhisperEngine:
        ok, reason = self.check_available()
        if not ok:
            raise RuntimeError(reason)
        if self.engine_name == "faster-whisper":
            return FasterWhisperEngine(size=self.model_id)
        raise RuntimeError(f"Unsupported offline engine: {self.engine_name}")


def parse_model_spec(spec: str) -> OfflineModelRunner:
    cleaned = spec.strip()
    if ":" in cleaned:
        engine, model_id = cleaned.split(":", 1)
    elif cleaned == "faster-whisper":
        engine, model_id = "faster-whisper", "small"
    else:
        engine, model_id = cleaned, cleaned

    if engine in CLOUD_ENGINES:
        raise BenchmarkGuardError(
            f"Refused cloud ASR engine '{engine}': third-party audio upload is blocked."
        )
    if engine == "mock":
        raise BenchmarkGuardError(
            "Refused 'mock' ASR engine: mock outputs cannot be used for accuracy benchmarking."
        )
    return OfflineModelRunner(
        spec=f"{engine}:{model_id}",
        engine_name=engine,
        model_id=model_id,
        device="cpu",
        compute_type="int8" if engine == "faster-whisper" else "unknown",
        decoding_settings=(
            {"language": "gu", "vad_filter": False, "word_timestamps": False}
            if engine == "faster-whisper"
            else {}
        ),
    )


def evaluate_asr_benchmark(
    inventory: DatasetInventory,
    model_specs: Sequence[str],
    transcribe_fn: Callable[[OfflineModelRunner, AsrCase], tuple[str, float]] | None = None,
) -> dict[str, Any]:
    """Runs offline ASR evaluation and returns complete structured results."""
    models_status: list[dict[str, Any]] = []
    per_clip: list[dict[str, Any]] = []
    error_examples: list[dict[str, Any]] = []
    aggregates: dict[str, dict[str, Any]] = {}
    lang_segments: list[tuple[str, str, str | None]] = []

    for spec in model_specs:
        runner = parse_model_spec(spec)
        available, reason = (
            runner.check_available() if transcribe_fn is None else (True, "injected")
        )
        if not available:
            models_status.append(
                {
                    "model": runner.spec,
                    "engine": runner.engine_name,
                    "model_id": runner.model_id,
                    "status": "model_unavailable",
                    "reason": reason,
                    "device": runner.device,
                    "compute_type": runner.compute_type,
                    "decoding_settings": runner.decoding_settings,
                }
            )
            continue

        engine = runner.build_engine() if transcribe_fn is None else None
        wer_strict_list: list[ErrorCount] = []
        wer_aware_list: list[ErrorCount] = []
        cer_list: list[ErrorCount] = []
        mer_list: list[ErrorCount] = []
        total_audio_s = 0.0
        total_proc_s = 0.0
        cat_counts: Counter[str] = Counter()
        by_lang_mix: dict[str, list[dict[str, ErrorCount]]] = defaultdict(list)

        for case in inventory.evaluable_cases:
            if transcribe_fn is not None:
                hyp_raw, proc_s = transcribe_fn(runner, case)
            else:
                if engine is None:
                    raise RuntimeError(f"Offline engine not initialized for {runner.spec}")
                pcm, actual_dur = load_wav_16k_mono(case.audio_path, max_seconds=3600.0)
                t0 = time.perf_counter()
                segments, _first_partial, _total = asyncio.run(
                    _run_once(
                        engine,
                        pcm,
                        runner.decoding_settings.get("language", "gu"),
                        [],
                    )
                )
                proc_s = time.perf_counter() - t0
                hyp_raw = " ".join(s.text for s in segments if s.kind == "final").strip()
                if actual_dur > 0:
                    total_audio_s += actual_dur

            if transcribe_fn is not None:
                total_audio_s += case.duration_s
            total_proc_s += proc_s

            strict_res, aware_res = wer_report(case.reference_text, hyp_raw)
            w_strict = ErrorCount(strict_res.reference_words, strict_res.errors)
            w_aware = ErrorCount(aware_res.reference_words, aware_res.errors)
            c_aware = cer_count(case.reference_text, hyp_raw, script_aware=True)
            m_aware = mer_count(case.reference_text, hyp_raw, script_aware=True)

            wer_strict_list.append(w_strict)
            wer_aware_list.append(w_aware)
            cer_list.append(c_aware)
            mer_list.append(m_aware)
            by_lang_mix[case.language_mix].append({"wer": w_aware, "cer": c_aware, "mer": m_aware})
            lang_segments.append((case.reference_text, hyp_raw, case.language_mix))

            clip_errors = extract_error_examples(
                runner.spec, runner.spec, case.reference_text, hyp_raw
            )
            for ex in clip_errors:
                ex["case_id"] = case.case_id
                cat_counts[ex["category"]] += 1
            error_examples.extend(clip_errors)

            rtf = round(proc_s / case.duration_s, 4) if case.duration_s > 0 else None
            per_clip.append(
                {
                    "case_id": case.case_id,
                    "model": runner.spec,
                    "language_mix": case.language_mix,
                    "language_tags": list(case.language_tags),
                    "duration_s": case.duration_s,
                    "processing_s": round(proc_s, 3),
                    "real_time_factor": rtf,
                    "provenance": case.provenance,
                    "consent_status": case.consent_status,
                    "raw_reference": case.reference_text,
                    "raw_hypothesis": hyp_raw,
                    "normalized_reference": " ".join(words(case.reference_text)),
                    "normalized_hypothesis": " ".join(words(hyp_raw)),
                    "reference_words": w_aware.reference_units,
                    "wer_strict": round(w_strict.rate, 4),
                    "wer_script_aware": round(w_aware.rate, 4),
                    "cer_script_aware": round(c_aware.rate, 4),
                    "mer_script_aware": round(m_aware.rate, 4),
                    "latin_indic_mismatches": aware_res.latin_indic_mismatches,
                }
            )

        agg_wer_strict = micro(wer_strict_list)
        agg_wer_aware = micro(wer_aware_list)
        agg_cer = micro(cer_list)
        agg_mer = micro(mer_list)
        lang_groups = {
            lm: {
                "clips": len(rows),
                "wer_script_aware": round(micro([r["wer"] for r in rows]).rate, 4),
                "cer_script_aware": round(micro([r["cer"] for r in rows]).rate, 4),
                "mer_script_aware": round(micro([r["mer"] for r in rows]).rate, 4),
            }
            for lm, rows in sorted(by_lang_mix.items())
        }
        agg_row = {
            "model": runner.spec,
            "engine": runner.engine_name,
            "model_id": runner.model_id,
            "version": getattr(engine, "version", runner.model_id),
            "clips_evaluated": len(inventory.evaluable_cases),
            "audio_seconds": round(total_audio_s, 2),
            "processing_seconds": round(total_proc_s, 2),
            "real_time_factor": round(total_proc_s / total_audio_s, 4)
            if total_audio_s > 0
            else None,
            "wer_strict": round(agg_wer_strict.rate, 4),
            "wer_script_aware": round(agg_wer_aware.rate, 4),
            "cer_script_aware": round(agg_cer.rate, 4),
            "mer_script_aware": round(agg_mer.rate, 4),
            "reference_words": agg_wer_aware.reference_units,
            "word_errors": agg_wer_aware.errors,
            "error_categories": dict(cat_counts),
            "by_language_mix": lang_groups,
        }
        aggregates[runner.spec] = agg_row
        models_status.append(
            {
                "model": runner.spec,
                "engine": runner.engine_name,
                "model_id": runner.model_id,
                "version": getattr(engine, "version", runner.model_id),
                "status": "evaluated" if inventory.evaluable_cases else "no_audio_cases",
                "device": runner.device,
                "compute_type": runner.compute_type,
                "decoding_settings": runner.decoding_settings,
            }
        )

    asr_languages = (
        language_segmented_asr(lang_segments, script_aware=True) if lang_segments else {}
    )

    return {
        "generated_at": datetime.now(UTC).isoformat(),
        "normalization": {
            "unicode": "NFC",
            "zero_width_stripped": True,
            "edge_punctuation_stripped": True,
            "lowercase": True,
            "indic_matras_preserved": True,
            "script_aware_mapping": "Devanagari U+0900..U+097F -> Gujarati U+0A80..U+0AFF for scoring only; Latin unmapped",
        },
        "privacy_safeguards": {
            "simulated_data_only": True,
            "third_party_cloud_asr_blocked": True,
            "mock_asr_excluded_from_accuracy": True,
            "automatic_model_download_disabled": True,
        },
        "dataset_inventory": {
            "total_case_files": inventory.total_case_files,
            "evaluable_audio_cases": len(inventory.evaluable_cases),
            "excluded_cases_count": len(inventory.excluded_cases),
            "evaluable_case_ids": [c.case_id for c in inventory.evaluable_cases],
            "excluded_cases": [asdict(e) for e in inventory.excluded_cases],
        },
        "models": models_status,
        "aggregates": aggregates,
        "per_clip": per_clip,
        "error_examples": error_examples,
        "asr_languages": asr_languages,
        "limitations": [
            f"Only {len(inventory.evaluable_cases)} evaluable audio recording(s) present; {len(inventory.excluded_cases)} case(s) excluded (text-only or missing provenance).",
            "Single-speaker / tiny sample sizes cannot support statistically meaningful language-level comparisons.",
            "WER/CER/MER measure surface transcription accuracy only and do not establish clinical safety.",
        ],
    }


def render_markdown_report(result: dict[str, Any]) -> str:
    inv = result["dataset_inventory"]
    lines = [
        "# Multilingual Offline ASR Evaluation Report (Phase 11C)",
        "",
        f"- **Generated:** {result['generated_at']}",
        f"- **Total case files scanned:** {inv['total_case_files']}",
        f"- **Evaluable audio cases:** {inv['evaluable_audio_cases']} ({', '.join(inv['evaluable_case_ids']) or 'none'})",
        f"- **Excluded cases:** {inv['excluded_cases_count']}",
        "",
        "## Dataset Exclusions",
        "",
        "| Case ID | Reason | Detail |",
        "|---|---|---|",
    ]
    for ex in inv["excluded_cases"]:
        lines.append(f"| `{ex['case_id']}` | `{ex['reason']}` | {ex['detail']} |")

    lines.extend(["", "## Aggregate Model Results", ""])
    if not result["aggregates"]:
        lines.append("_No offline models evaluated (see model status below)._")
    else:
        lines.extend(
            [
                "| Model | Clips | Audio (s) | Proc (s) | RTF | WER (Strict) | WER (Script-Aware) | CER | MER |",
                "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
            ]
        )
        for m, agg in result["aggregates"].items():
            lines.append(
                f"| `{m}` | {agg['clips_evaluated']} | {agg['audio_seconds']} | "
                f"{agg['processing_seconds']} | {agg['real_time_factor']} | "
                f"{agg['wer_strict']:.4f} | {agg['wer_script_aware']:.4f} | "
                f"{agg['cer_script_aware']:.4f} | {agg['mer_script_aware']:.4f} |"
            )

    lines.extend(["", "## Model Status & Configuration", ""])
    for ms in result["models"]:
        lines.append(
            f"- **`{ms['model']}`**: `{ms['status']}`"
            + (
                f" ({ms['reason']})"
                if "reason" in ms
                else f" — device={ms['device']}, compute={ms['compute_type']}"
            )
        )

    lines.extend(["", "## Limitations & Privacy Safeguards", ""])
    for lim in result["limitations"]:
        lines.append(f"- {lim}")
    lines.append("")
    return "\n".join(lines)


def write_asr_benchmark_outputs(result: dict[str, Any], out_dir: Path) -> Path:
    """Writes machine-readable JSON/CSV, report.md, and Evaluation Console compatible files."""
    out_dir.mkdir(parents=True, exist_ok=True)
    report_md = render_markdown_report(result)

    (out_dir / "per_clip.json").write_text(
        json.dumps(result["per_clip"], indent=2, ensure_ascii=False), encoding="utf-8"
    )
    (out_dir / "aggregate.json").write_text(
        json.dumps(result["aggregates"], indent=2, ensure_ascii=False), encoding="utf-8"
    )
    (out_dir / "error_examples.json").write_text(
        json.dumps(result["error_examples"], indent=2, ensure_ascii=False), encoding="utf-8"
    )
    (out_dir / "report.md").write_text(report_md, encoding="utf-8")

    # CSV exports
    if result["per_clip"]:
        clip_fields = list(result["per_clip"][0].keys())
        with (out_dir / "per_clip.csv").open("w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=clip_fields)
            w.writeheader()
            for row in result["per_clip"]:
                w.writerow(row)
    else:
        (out_dir / "per_clip.csv").write_text("", encoding="utf-8")

    agg_rows = list(result["aggregates"].values())
    if agg_rows:
        agg_fields = [k for k in agg_rows[0] if k not in {"error_categories", "by_language_mix"}]
        with (out_dir / "aggregate.csv").open("w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=agg_fields, extrasaction="ignore")
            w.writeheader()
            for row in agg_rows:
                w.writerow(row)
    else:
        (out_dir / "aggregate.csv").write_text("", encoding="utf-8")

    # Evaluation Console compatibility (GET /eval/runs & /eval/runs/:id)
    manifest = {
        "run_at": result["generated_at"],
        "split": "asr-offline",
        "dataset_hash": hashlib.sha256(
            json.dumps(result["dataset_inventory"], sort_keys=True).encode("utf-8")
        ).hexdigest()[:16],
        "cases": result["dataset_inventory"]["evaluable_case_ids"],
        "asr_languages": result["asr_languages"],
        "asr_benchmark": {
            "dataset_inventory": result["dataset_inventory"],
            "models": result["models"],
            "aggregates": result["aggregates"],
            "normalization": result["normalization"],
            "privacy_safeguards": result["privacy_safeguards"],
            "limitations": result["limitations"],
        },
    }
    (out_dir / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    (out_dir / "summary.md").write_text(report_md, encoding="utf-8")
    (out_dir / "cases.csv").write_text(
        (out_dir / "per_clip.csv").read_text(encoding="utf-8"), encoding="utf-8"
    )
    (out_dir / "cells.csv").write_text(
        (out_dir / "aggregate.csv").read_text(encoding="utf-8"), encoding="utf-8"
    )
    (out_dir / "questions.csv").write_text("", encoding="utf-8")
    (out_dir / "errors.csv").write_text("", encoding="utf-8")
    (out_dir / "table.tex").write_text("% Generated by app.bench.asr_benchmark\n", encoding="utf-8")
    return out_dir


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run reproducible offline multilingual ASR evaluation (Phase 11C)."
    )
    parser.add_argument(
        "--models",
        default="faster-whisper:small",
        help="Comma-separated offline model specs (e.g. faster-whisper:small). Cloud/mock refused.",
    )
    parser.add_argument("--cases-dir", type=Path, default=REPO_ROOT / "data" / "bench" / "cases")
    parser.add_argument("--own-dir", type=Path, default=OWN_DIR)
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=None,
        help="Output folder (default: results/<UTC timestamp>).",
    )
    args = parser.parse_args(argv)

    try:
        inventory = discover_asr_cases(cases_dir=args.cases_dir, own_dir=args.own_dir)
        specs = [s.strip() for s in args.models.split(",") if s.strip()]
        result = evaluate_asr_benchmark(inventory, specs)
    except BenchmarkGuardError as exc:
        print(f"REFUSED: {exc}", file=sys.stderr)
        return 3

    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S")
    out_dir = args.out_dir or (REPO_ROOT / "results" / stamp)
    write_asr_benchmark_outputs(result, out_dir)
    print(f"ASR benchmark complete -> {out_dir}")
    print(
        f"Cases: {len(inventory.evaluable_cases)} evaluable, {len(inventory.excluded_cases)} excluded"
    )
    for model, agg in result["aggregates"].items():
        print(
            f"  {model}: WER(strict)={agg['wer_strict']:.4f}, "
            f"WER(aware)={agg['wer_script_aware']:.4f}, "
            f"CER={agg['cer_script_aware']:.4f}, MER={agg['mer_script_aware']:.4f}, "
            f"RTF={agg['real_time_factor']}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
