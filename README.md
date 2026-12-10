# Procucev Speech to Text

A Python web application for near-real-time Hindi/English transcription using FastAPI, open-source faster-whisper, and SQLite.

## Setup

Python 3.10+ required; Python 3.12 recommended.

    python -m venv .venv
    .venv\Scripts\activate
    python -m pip install -r requirements.txt
    python -m uvicorn app:app --host 127.0.0.1 --port 8000

On macOS/Linux activate with `source .venv/bin/activate`.

Open http://localhost:8000 in Chrome or Edge. The first startup downloads the multilingual Whisper Small model (approximately 500 MB); internet access is required for this download. Wait until the page says Ready.

## Usage

1. Select Hindi / Hinglish, English, or automatic language detection.
2. Click Start recording, allow microphone access, and speak when the page says Listening.
3. Click Stop and wait for queued audio to finish processing.
4. Review/edit the text, optionally enter a title, and click Save transcript.
5. Search, edit, or delete saved entries in the history dashboard.

Saved history persists in data/transcriptions.sqlite3, created automatically. Raw audio is not saved. API documentation is available at http://localhost:8000/docs.

## Optional configuration

Set environment variables before starting the server:

- WHISPER_MODEL: defaults to small, a multilingual model suitable for Hindi.
- WHISPER_DEVICE: defaults to auto; uses compatible NVIDIA GPU acceleration when available, otherwise CPU. Set cpu or cuda explicitly if needed.
- DATABASE_PATH: overrides the SQLite file location.

Optional NVIDIA GPU runtime packages can be installed with:

    python -m pip install "nvidia-cublas-cu12>=12,<13" "nvidia-cudnn-cu12>=9,<10"

GPU execution requires a compatible NVIDIA driver and CUDA 12/cuDNN 9 runtime libraries. CPU operation does not require these optional packages. The app discovers project-local NVIDIA DLLs on Windows.

## Notes

Audio is captured continuously in four-second chunks and processed locally by the server. Latency is chunk duration plus inference time; CPU processing can be slower. Hindi-English accuracy varies, words at chunk boundaries may be missed, and Hindi may appear in Devanagari. Repetitive or low-confidence output may be omitted, with a notice in the interface.

This is a single-user local assignment application without authentication. Keep it bound to localhost. Recordings stop after two minutes or when the processing queue reaches its limit.
