"""Speech-to-text for Remy's voice input: a tiny local HTTP service that keeps a
Whisper model loaded. Listens on 127.0.0.1 only; the F# app forwards to it.

  POST /transcribe   body: recorded audio (any format ffmpeg reads, e.g. webm/opus)
                     -> {"text": "..."}

Recordings are decoded in memory and never written to disk.
Requires: pip install faster-whisper numpy
"""
import json, os, subprocess, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from faster_whisper import WhisperModel

PORT = int(os.environ.get("REMY_STT_PORT", "8081"))
MAX_BYTES = 2_000_000          # ~1-2 minutes of opus; the page sends at most 15 s
MAX_SECONDS = 30

model = WhisperModel(os.environ.get("WHISPER_STT_MODEL", "base.en"), device="cpu", compute_type="int8",
                     cpu_threads=int(os.environ.get("WHISPER_THREADS", "4")))
lock = threading.Lock()          # one transcription at a time keeps latency predictable


def decode(data: bytes):
    pcm = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", "pipe:0", "-t", str(MAX_SECONDS),
         "-f", "f32le", "-ac", "1", "-ar", "16000", "pipe:1"],
        input=data, check=True, capture_output=True, timeout=30,
    ).stdout
    return np.frombuffer(pcm, dtype=np.float32)


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self._send(200, {"ok": True}) if self.path == "/healthz" else self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/transcribe":
            return self._send(404, {"error": "not found"})
        n = int(self.headers.get("Content-Length") or 0)
        if not 0 < n <= MAX_BYTES:
            return self._send(413, {"error": "recording too large or empty"})
        try:
            audio = decode(self.rfile.read(n))
            if len(audio) < 16000 * 0.3:
                return self._send(200, {"text": ""})
            with lock:
                segments, _ = model.transcribe(audio, language="en", beam_size=1, vad_filter=True)
                text = " ".join(s.text.strip() for s in segments).strip()
            self._send(200, {"text": text})
        except subprocess.CalledProcessError:
            self._send(400, {"error": "could not read that recording"})
        except Exception as e:  # keep serving
            print("transcribe failed:", e, file=sys.stderr, flush=True)
            self._send(500, {"error": "transcription failed"})

    def log_message(self, *args):  # don't log requests
        pass


if __name__ == "__main__":
    print(f"remy-stt listening on 127.0.0.1:{PORT}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
