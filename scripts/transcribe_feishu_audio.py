#!/usr/bin/env python3
"""
Feishu voice transcription helper for Wechat2Codex.

Design goal:
- Prioritize intent understanding for Chinese voice input.
- Prefer SenseVoice/FunASR when available.
- Fall back to faster-whisper when SenseVoice is unavailable.
- Print the final transcript to stdout only.

Environment variables:
- WECHAT2CODEX_ASR_BACKEND=auto|sensevoice|whisper
- WECHAT2CODEX_ASR_LANGUAGE=auto|zh|en|yue|ja|ko
- WECHAT2CODEX_ASR_DEVICE=auto|cpu|cuda
- WECHAT2CODEX_SENSEVOICE_MODEL=iic/SenseVoiceSmall
- WECHAT2CODEX_WHISPER_MODEL=large-v3
- WECHAT2CODEX_WHISPER_COMPUTE_TYPE=int8|float16|int8_float16
- WECHAT2CODEX_ASR_BATCH_SECONDS=60
- WECHAT2CODEX_ASR_MIN_SILENCE_MS=400
"""

from __future__ import annotations

import argparse
import contextlib
import io
import logging
import os
import re
import sys
from pathlib import Path
from typing import Callable


class TranscriptionError(RuntimeError):
    """Raised when a backend cannot produce a usable transcript."""


os.environ.setdefault("MODELSCOPE_LOG_LEVEL", "40")
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Transcribe a Feishu audio file to plain text.")
    parser.add_argument("input", help="Path to the downloaded audio file")
    parser.add_argument(
        "--backend",
        choices=("auto", "sensevoice", "whisper"),
        default=os.environ.get("WECHAT2CODEX_ASR_BACKEND", "auto"),
        help="Preferred backend order",
    )
    parser.add_argument(
        "--language",
        default=os.environ.get("WECHAT2CODEX_ASR_LANGUAGE", "auto"),
        help="Recognition language hint: auto, zh, en, yue, ja, ko",
    )
    parser.add_argument(
        "--device",
        default=os.environ.get("WECHAT2CODEX_ASR_DEVICE", "auto"),
        help="Inference device hint: auto, cpu, cuda",
    )
    return parser.parse_args()


def resolve_backends(requested: str) -> list[str]:
    if requested == "auto":
        return ["sensevoice", "whisper"]
    return [requested]


def resolve_device(requested: str) -> str:
    if requested != "auto":
        return requested

    try:
        import torch  # type: ignore

        if torch.cuda.is_available():
            return "cuda"
    except Exception:
        pass

    return "cpu"


def normalize_text(text: str) -> str:
    text = text.replace("\r", " ").replace("\n", " ").strip()
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"\s+([,.;:!?，。！？；：])", r"\1", text)
    text = re.sub(r"([（(])\s+", r"\1", text)
    text = re.sub(r"\s+([）)])", r"\1", text)
    return text.strip()


def require_file(input_path: str) -> Path:
    path = Path(input_path).expanduser()
    if not path.exists() or not path.is_file():
        raise TranscriptionError(f"Audio file not found: {path}")
    return path


def quiet_call(fn: Callable[[], str]) -> str:
    stdout_buffer = io.StringIO()
    stderr_buffer = io.StringIO()
    with contextlib.redirect_stdout(stdout_buffer), contextlib.redirect_stderr(stderr_buffer):
        result = fn()
    return result


def transcribe_with_sensevoice(audio_path: Path, language: str, device: str) -> str:
    model_name = os.environ.get("WECHAT2CODEX_SENSEVOICE_MODEL", "iic/SenseVoiceSmall")
    batch_size_s = int(os.environ.get("WECHAT2CODEX_ASR_BATCH_SECONDS", "60"))
    max_segment_ms = int(os.environ.get("WECHAT2CODEX_ASR_MAX_SEGMENT_MS", "30000"))

    def run() -> str:
        try:
            from funasr import AutoModel  # type: ignore
            from funasr.utils.postprocess_utils import rich_transcription_postprocess  # type: ignore
        except ImportError as exc:
            raise TranscriptionError(
                "SenseVoice/FunASR is not installed. "
                "Install it with: python -m pip install "
                "\"torch==2.3.0\" torchaudio==2.3.0 modelscope huggingface huggingface_hub "
                "\"funasr>=1.1.3\" \"numpy<=1.26.4\""
            ) from exc

        model = AutoModel(
            model=model_name,
            trust_remote_code=True,
            vad_model="fsmn-vad",
            vad_kwargs={"max_single_segment_time": max_segment_ms},
            device=device,
        )
        result = model.generate(
            input=str(audio_path),
            cache={},
            language=language,
            use_itn=True,
            batch_size_s=batch_size_s,
            merge_vad=True,
            ban_emo_unk=True,
        )
        if not result:
            return ""

        payload = result[0]
        raw_text = payload.get("text", "") if isinstance(payload, dict) else ""
        if not raw_text:
            return ""

        return rich_transcription_postprocess(raw_text)

    text = quiet_call(run)
    text = normalize_text(text)
    if not text:
        raise TranscriptionError("SenseVoice completed but returned an empty transcript.")
    return text


def transcribe_with_whisper(audio_path: Path, language: str, device: str) -> str:
    model_name = os.environ.get("WECHAT2CODEX_WHISPER_MODEL", "large-v3")
    min_silence_ms = int(os.environ.get("WECHAT2CODEX_ASR_MIN_SILENCE_MS", "400"))
    compute_type = os.environ.get(
        "WECHAT2CODEX_WHISPER_COMPUTE_TYPE",
        "float16" if device == "cuda" else "int8",
    )

    def run() -> str:
        try:
            from faster_whisper import WhisperModel  # type: ignore
        except ImportError as exc:
            raise TranscriptionError(
                "faster-whisper is not installed. Install it with: python -m pip install faster-whisper"
            ) from exc

        model = WhisperModel(
            model_name,
            device="cuda" if device == "cuda" else "cpu",
            compute_type=compute_type,
        )
        segments, _info = model.transcribe(
            str(audio_path),
            beam_size=5,
            language=None if language == "auto" else language,
            condition_on_previous_text=False,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": min_silence_ms},
        )
        return "".join(segment.text for segment in segments)

    text = quiet_call(run)
    text = normalize_text(text)
    if not text:
        raise TranscriptionError("faster-whisper completed but returned an empty transcript.")
    return text


def main() -> int:
    logging.basicConfig(level=logging.ERROR)
    args = parse_args()

    try:
        audio_path = require_file(args.input)
    except TranscriptionError as exc:
        print(str(exc), file=sys.stderr)
        return 2

    device = resolve_device(args.device)
    backend_errors: list[str] = []

    for backend in resolve_backends(args.backend):
        try:
            if backend == "sensevoice":
                transcript = transcribe_with_sensevoice(audio_path, args.language, device)
            elif backend == "whisper":
                transcript = transcribe_with_whisper(audio_path, args.language, device)
            else:
                raise TranscriptionError(f"Unsupported backend: {backend}")

            sys.stdout.write(transcript)
            if not transcript.endswith("\n"):
                sys.stdout.write("\n")
            return 0
        except TranscriptionError as exc:
            backend_errors.append(f"{backend}: {exc}")
        except Exception as exc:  # pragma: no cover - defensive runtime guard
            backend_errors.append(f"{backend}: {exc.__class__.__name__}: {exc}")

    for line in backend_errors:
        print(line, file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
