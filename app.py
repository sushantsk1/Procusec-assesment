"""Single-user speech transcription demo. Run: uvicorn app:app --host 127.0.0.1."""
import asyncio
import ctypes
import importlib
import logging
import math
import os
import sqlite3
import threading
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

import numpy as np
from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from scipy.signal import resample_poly
from starlette.concurrency import run_in_threadpool

ROOT = Path(__file__).resolve().parent
DB_PATH = Path(os.getenv("DATABASE_PATH", str(ROOT / "data" / "transcriptions.sqlite3")))
MODEL_SIZE = os.getenv("WHISPER_MODEL", "small")
REQUESTED_DEVICE = os.getenv("WHISPER_DEVICE", "auto")
DEVICE = "loading"
DLL_HANDLES = []
model_warning = None
MAX_AUDIO_BYTES = 192000 * 5 * 4  # at most five seconds of float32 mono PCM
logger = logging.getLogger("uvicorn.error")
model = None
model_error = None
model_lock = threading.Lock()


@contextmanager
def database():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH, timeout=30)
    connection.row_factory = sqlite3.Row
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def initialize_database():
    with database() as db:
        db.execute("""CREATE TABLE IF NOT EXISTS transcriptions (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL,
            duration_seconds REAL NOT NULL, language TEXT NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        )""")


def choose_device():
    """Use CUDA when available; keep optional GPU dependencies out of the CPU install."""
    global model_warning
    if REQUESTED_DEVICE not in {"cpu", "cuda", "auto"}:
        raise ValueError("WHISPER_DEVICE must be cpu, cuda, or auto")
    if REQUESTED_DEVICE == "cpu":
        return "cpu"
    import ctranslate2
    try:
        if ctranslate2.get_cuda_device_count() == 0:
            if REQUESTED_DEVICE == "cuda":
                raise RuntimeError("No compatible NVIDIA GPU found")
            return "cpu"
        if os.name == "nt":
            # Project-local NVIDIA pip packages; no global PATH/system changes.
            directories = []
            for package in ("nvidia.cublas", "nvidia.cudnn", "nvidia.cuda_nvrtc"):
                try:
                    module = importlib.import_module(package)
                    for root in module.__path__:
                        for folder in (Path(root) / "bin", Path(root) / "lib"):
                            if folder.is_dir():
                                directories.append(str(folder))
                except ImportError:
                    pass
            for directory in directories:
                DLL_HANDLES.append(os.add_dll_directory(directory))
            if directories:
                os.environ["PATH"] = os.pathsep.join(directories + [os.environ.get("PATH", "")])
            for library in ("cublasLt64_12.dll", "cublas64_12.dll", "cudnn64_9.dll"):
                DLL_HANDLES.append(ctypes.WinDLL(library))
        return "cuda"
    except (OSError, RuntimeError) as exc:
        if REQUESTED_DEVICE == "cuda":
            raise RuntimeError("GPU runtime unavailable. Install requirements-gpu.txt or use WHISPER_DEVICE=cpu") from exc
        model_warning = "GPU runtime unavailable; using CPU. Processing may be slower."
        logger.warning("%s (%s)", model_warning, exc)
        return "cpu"


def load_model():
    global model, model_error, model_warning, DEVICE
    try:
        if MODEL_SIZE.endswith(".en"):
            raise ValueError("Use a multilingual model such as small, without .en.")
        from faster_whisper import WhisperModel
        DEVICE = choose_device()

        def initialize(device):
            local_model = ROOT / "data" / "models" / MODEL_SIZE
            source = str(local_model) if (local_model / "model.bin").is_file() else MODEL_SIZE
            instance = WhisperModel(
                source, device=device,
                compute_type="float16" if device == "cuda" else "int8",
                cpu_threads=4,
            )
            segments, _ = instance.transcribe(np.zeros(16000, dtype=np.float32), beam_size=1)
            list(segments)
            return instance

        try:
            model = initialize(DEVICE)
        except Exception:
            if DEVICE != "cuda" or REQUESTED_DEVICE != "auto":
                raise
            DEVICE = "cpu"
            model_warning = "GPU initialization failed; using CPU. Processing may be slower."
            logger.exception(model_warning)
            model = initialize(DEVICE)
        logger.info("Speech model ready: %s (%s)", MODEL_SIZE, DEVICE)
    except Exception as exc:
        logger.exception("Could not load speech model")
        model_error = str(exc)


@asynccontextmanager
async def lifespan(application):
    initialize_database()
    # Never block the dashboard while the initial model download runs.
    task = asyncio.create_task(asyncio.to_thread(load_model))
    yield
    await task


app = FastAPI(title="Procucev Speech to Text", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")


@app.get("/")
def index():
    return FileResponse(ROOT / "static" / "index.html")


@app.get("/api/status")
def status():
    return {"ready": model is not None, "error": model_error,
            "model": MODEL_SIZE, "device": DEVICE, "chunk_seconds": 4, "warning": model_warning}


class TranscriptInput(BaseModel):
    title: str = Field(default="Untitled recording", max_length=120)
    text: str = Field(min_length=1, max_length=100000)
    duration_seconds: float = Field(default=0, ge=0, le=3600, allow_inf_nan=False)
    language: Literal["auto", "hi", "en"] = "auto"

    @field_validator("title", "text")
    @classmethod
    def trim_text(cls, value):
        value = value.strip()
        if not value:
            raise ValueError("Text and title must not be blank")
        return value


class TranscriptUpdate(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    text: str = Field(min_length=1, max_length=100000)

    @field_validator("title", "text")
    @classmethod
    def trim_text(cls, value):
        value = value.strip()
        if not value:
            raise ValueError("Text and title must not be blank")
        return value


def get_transcript(record_id):
    with database() as db:
        row = db.execute("SELECT * FROM transcriptions WHERE id=?", (str(record_id),)).fetchone()
    if row is None:
        raise HTTPException(404, "Transcript not found")
    return dict(row)


@app.get("/api/transcripts")
def list_transcripts():
    with database() as db:
        return [dict(row) for row in db.execute(
            "SELECT * FROM transcriptions ORDER BY created_at DESC, id DESC"
        )]


@app.post("/api/transcripts", status_code=201)
def create_transcript(value: TranscriptInput):
    record_id = str(uuid4())
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with database() as db:
        db.execute("INSERT INTO transcriptions VALUES (?, ?, ?, ?, ?, ?, ?)", (
            record_id, value.title, value.text, value.duration_seconds, value.language, now, now,
        ))
    return get_transcript(record_id)


@app.get("/api/transcripts/{record_id}")
def read_transcript(record_id: UUID):
    return get_transcript(record_id)


@app.patch("/api/transcripts/{record_id}")
def update_transcript(record_id: UUID, value: TranscriptUpdate):
    with database() as db:
        result = db.execute(
            "UPDATE transcriptions SET title=?, text=?, updated_at=? WHERE id=?",
            (value.title, value.text, datetime.now(timezone.utc).isoformat(timespec="seconds"), str(record_id)),
        )
        if result.rowcount == 0:
            raise HTTPException(404, "Transcript not found")
    return get_transcript(record_id)


@app.delete("/api/transcripts/{record_id}", status_code=204)
def delete_transcript(record_id: UUID):
    with database() as db:
        result = db.execute("DELETE FROM transcriptions WHERE id=?", (str(record_id),))
        if result.rowcount == 0:
            raise HTTPException(404, "Transcript not found")
    return Response(status_code=204)


def recognize(raw, sample_rate, language):
    audio = np.frombuffer(raw, dtype="<f4").copy()
    if not np.isfinite(audio).all():
        raise HTTPException(400, "Audio contains invalid samples")
    duration = len(audio) / sample_rate
    if not 0 < duration <= 5:
        raise HTTPException(400, "Send between 0 and 5 seconds of audio per chunk")
    divisor = math.gcd(sample_rate, 16000)
    audio = resample_poly(audio, 16000 // divisor, sample_rate // divisor).astype(np.float32)
    text = ""
    detected = None
    omitted = False
    # Avoid unnecessary inference and hallucinations on very short or silent input.
    if len(audio) >= 1600 and np.max(np.abs(audio)) > 0.003:
        with model_lock:
            segments, info = model.transcribe(
                audio, language=None if language == "auto" else language,
                task="transcribe", beam_size=3, temperature=0.0,
                max_new_tokens=96, vad_filter=True,
                condition_on_previous_text=False,
            )
            accepted = []
            for part in segments:
                # Short tails/noise can decode into repetitive hallucinations.
                if part.compression_ratio > 2.4 or part.avg_logprob < -1.0:
                    omitted = True
                    continue
                accepted.append(part.text.strip())
            text = " ".join(accepted).strip()
            detected = info.language
    return {"text": text, "duration_seconds": duration, "detected_language": detected, "omitted_unclear_audio": omitted}


@app.post("/api/transcribe")
async def transcribe(
    request: Request,
    sample_rate: int = Query(ge=8000, le=192000),
    language: Literal["auto", "hi", "en"] = "auto",
):
    if model is None:
        raise HTTPException(503, model_error or "Speech model is still loading")
    if request.headers.get("content-type", "").split(";")[0] != "application/octet-stream":
        raise HTTPException(415, "Expected application/octet-stream float32 PCM")
    raw = bytearray()
    async for part in request.stream():
        if len(raw) + len(part) > MAX_AUDIO_BYTES:
            raise HTTPException(413, "Audio chunk is too large")
        raw.extend(part)
    if not raw or len(raw) % 4:
        raise HTTPException(400, "Invalid float32 PCM audio")
    try:
        return await run_in_threadpool(recognize, raw, sample_rate, language)
    except HTTPException:
        raise
    except Exception:
        logger.exception("Transcription failed")
        raise HTTPException(500, "Transcription failed. Check the server log and try again.") from None

