"""Compare Vosk on synthetic audio from polish-name-audio-probe.ts."""

import argparse
import base64
from collections import defaultdict
from io import BytesIO
import json
import os
from pathlib import Path
import statistics
import sys
import time
import wave

from vosk import KaldiRecognizer, Model, SetLogLevel


def recognize(model, pcm, grammar=None):
    start = time.perf_counter()
    recognizer = KaldiRecognizer(model, 16000, grammar) if grammar else KaldiRecognizer(model, 16000)
    parts = []
    for offset in range(0, len(pcm), 3200):
        if recognizer.AcceptWaveform(pcm[offset:offset + 3200]):
            parts.append(json.loads(recognizer.Result())["text"])
    parts.append(json.loads(recognizer.FinalResult())["text"])
    text = " ".join(filter(None, parts)).casefold().removeprefix("mam na imię ").strip()
    return text if text.isalpha() else None, time.perf_counter() - start


def outcome(name, expected):
    if name is None:
        return "missing"
    return "correct" if name == expected else "wrong"


def load_dictionary(model, path):
    dictionary = json.loads(path.read_text())
    names = set(dictionary["female"] + dictionary["male"])
    available = {name for name in names if model.vosk_model_find_word(name) >= 0}
    if not available:
        raise SystemExit("POLISH_VOSK_VOCABULARY_REQUIRED")
    # Keep an unknown option. Vosk can't add sounds/spellings absent from its own vocabulary.
    grammar = json.dumps(sorted(available) + ["mam na imię", "[unk]"], ensure_ascii=False)
    print(json.dumps({"dictionary": path.stem, "entries": len(names), "available_in_vosk": len(available)}))
    return names, available, grammar


def main():
    if os.environ.get("NODE_ENV") == "production":
        raise SystemExit("LOCAL_VOICE_PROBE_PRODUCTION_DISABLED")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path, help="Local Vosk Polish model directory")
    parser.add_argument("--dictionary", action="append", type=Path, default=[],
                        help="Additional frequency list in the same JSON format; repeat to compare sizes")
    args = parser.parse_args()

    SetLogLevel(-1)
    model = Model(str(args.model))
    if any(model.vosk_model_find_word(word) < 0 for word in ("mam", "na", "imię")):
        raise SystemExit("POLISH_VOSK_VOCABULARY_REQUIRED")
    paths = [Path(__file__).with_name("polish-first-names.json"), *args.dictionary]
    if len({path.stem for path in paths}) != len(paths):
        raise SystemExit("DICTIONARY_FILENAMES_MUST_DIFFER")
    dictionaries = {path.stem: load_dictionary(model, path) for path in paths}

    results = defaultdict(list)
    for line in sys.stdin:
        record = json.loads(line)
        expected = record["name"].casefold()
        with wave.open(BytesIO(base64.b64decode(record["wav"], validate=True))) as audio:
            if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (16000, 1, 2):
                raise ValueError("EXPECTED_16KHZ_MONO_PCM")
            pcm = audio.readframes(audio.getnframes())
        free_name, free_time = recognize(model, pcm)
        for label, (names, available, grammar) in dictionaries.items():
            guided_name, guided_time = recognize(model, pcm, grammar)
            coverage = "available" if expected in available else "unsupported" if expected in names else "out_of_list"
            variants = {
                "open": (free_name, free_time),
                "dictionary": (guided_name, guided_time),
                "dictionary_then_open": (
                    (free_name, guided_time + free_time) if guided_name is None else (guided_name, guided_time)
                ),
            }
            groups = {
                ("all", "all", "all"),
                (record["form"], "all", "all"),
                (record["form"], record["condition"], "all"),
                (record["form"], "all", coverage),
            }
            for variant, (name, elapsed) in variants.items():
                for group in groups:
                    results[(label, variant, *group)].append((outcome(name, expected), elapsed))

    if not results:
        raise SystemExit("NO_SYNTHETIC_PROBE_AUDIO")
    for (label, variant, form, condition, coverage), rows in sorted(results.items()):
        print(json.dumps({
            "dictionary": label, "variant": variant, "form": form, "condition": condition, "coverage": coverage,
            "total": len(rows),
            **{label: sum(status == label for status, _ in rows) for label in ("correct", "wrong", "missing")},
            "median_ms": round(statistics.median(elapsed for _, elapsed in rows) * 1000),
        }))


if __name__ == "__main__":
    main()
