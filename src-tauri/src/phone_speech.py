"""Local process: length-prefixed s16le mono audio on stdin, JSON string per reply."""
import json
import os
import struct
import sys

import numpy as np
import sherpa_onnx

model_dir = sys.argv[1]
recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
    model=os.path.join(model_dir, "model.int8.onnx"),
    tokens=os.path.join(model_dir, "tokens.txt"),
    num_threads=2,
    use_itn=True,
    provider="cpu",
)
print("ready", flush=True)
while header := sys.stdin.buffer.read(4):
    length, = struct.unpack("<I", header)
    if length > 320000 or length % 2:
        break
    data = sys.stdin.buffer.read(length)
    if len(data) != length:
        break
    samples = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0
    # Keep the desktop playback level independent of recognition gain.
    peak = float(np.max(np.abs(samples), initial=0.0))
    if 0 < peak < 0.25:
        samples *= min(32.0, 0.25 / peak)
    stream = recognizer.create_stream()
    stream.accept_waveform(16000, samples)
    recognizer.decode_stream(stream)
    print(json.dumps(stream.result.text.strip()), flush=True)
