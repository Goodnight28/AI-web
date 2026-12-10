"""Whisper worker for voice input (server/src/voice.ts starts it and stops it after a pause).

Protocol: one JSON per line. Out: {"ready": true} once the model is loaded, then for every
request {"id", "text"} or {"id", "error"}. In: {"id", "path", "prev"?}, where path is raw 16 kHz mono
little-endian int16 PCM and prev is the text of the previous chunk (context for Whisper). Exits when stdin closes, so it never outlives the server.
"""

import json
import os
import sys

# Linux priority belongs to each thread: raise it before NumPy/CTranslate2 start their pools.
# RLIMIT_NICE=40 is enabled once by deploy/enable-whisper-priority.sh; no root worker is needed.
try:
    os.setpriority(os.PRIO_PROCESS, 0, -20)
except PermissionError:
    print(
        "whisper: CPU priority unavailable; using inherited priority. "
        "Run sudo bash deploy/enable-whisper-priority.sh <user> once.",
        file=sys.stderr,
        flush=True,
    )

import numpy as np
from faster_whisper import WhisperModel

MODELS_DIR = sys.argv[1]
MODEL = sys.argv[2]
# Sets the style (punctuation, Latin spelling of technical words) and the vocabulary the user's projects use.
PROMPT = (
    "Привет. Нужно поправить код в Claude Code: git, npm, TypeScript, React. "
    "Термины: Beduin v2 scenarios, cart, checkout, delivery method choices, push, pull request, pull to refresh, Stash, Jira, MCP, Confluence, worktree, main, master, develop, файл, файлик, ветка, репе, API gateway, subagents, superpower."
)

# Extra words for Whisper from voice-terms.txt (one per line, # starts a comment); read when the worker starts.
# Whisper keeps only the last ~220 tokens of the prompt, so the list stays short.
if len(sys.argv) > 3:
    try:
        with open(sys.argv[3], encoding="utf-8") as f:
            extra = ", ".join(w.strip() for w in f if w.strip() and not w.lstrip().startswith("#"))[:600]
        if extra:
            PROMPT += " " + extra + "."
    except (OSError, ValueError):
        pass


def reply(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


model = WhisperModel(MODEL, device="cpu", compute_type="int8", download_root=MODELS_DIR, local_files_only=True)
reply({"ready": True})

for line in sys.stdin:
    req = json.loads(line)
    try:
        audio = np.fromfile(req["path"], dtype="<i2").astype(np.float32) / 32768.0
        segments, _ = model.transcribe(
            audio,
            language="ru",
            beam_size=5,
            vad_filter=True,
            condition_on_previous_text=False,
            # prev: the end of the text recognized before this chunk of the same recording
            initial_prompt=PROMPT + (" " + req["prev"] if req.get("prev") else ""),
        )
        reply({"id": req["id"], "text": " ".join(s.text.strip() for s in segments).strip()})
    except Exception as err:  # reported to the caller; the worker stays up
        reply({"id": req["id"], "error": str(err)})
