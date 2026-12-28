"""Mux the selected phone's fresh H.264 packets and 48 kHz stereo playback."""
from fractions import Fraction
from pathlib import Path
import sys

import av
import numpy as np


def mux(target):
    # The screen encoder skips unchanged frames. Preserve presentation times
    # rather than assuming a fixed capture rate (including while paused).
    ticks = [int(s) for s in target.with_suffix(".pts").read_text("ascii").splitlines()]
    clock = Fraction(1, 1_000_000)
    if len(ticks) < 3 or ticks[-1] < 1_000_000:
        raise ValueError("too little video")
    with (av.open(str(target.with_suffix(".h264")), format="h264") as raw,
          target.with_suffix(".pcm").open("rb") as sound,
          av.open(str(target), "w", format="mp4") as out):
        video = out.add_stream_from_template(raw.streams.video[0])
        video.time_base = clock
        audio = out.add_stream("aac", rate=48000)
        audio.layout = "stereo"
        audio.bit_rate = 128000
        samples = 0
        index = 0
        for pkt in raw.demux(video=0):
            if not pkt.size:
                continue
            if index >= len(ticks):
                raise ValueError("bad frame count")
            t = ticks[index]
            while samples * 1000000 <= t * 48000:
                data = sound.read(4096)
                if not data:
                    break
                a = np.frombuffer(data, dtype="<i2").reshape(1, -1)
                frame = av.AudioFrame.from_ndarray(a, format="s16", layout="stereo")
                frame.sample_rate = 48000
                frame.time_base = Fraction(1, 48000)
                frame.pts = samples
                samples += frame.samples
                for part in audio.encode(frame):
                    out.mux(part)
            pkt.stream = video
            pkt.time_base = clock
            pkt.pts = pkt.dts = t
            pkt.duration = ticks[index+1]-t if index+1 < len(ticks) else 33333
            out.mux(pkt)
            index += 1
        if index != len(ticks) or samples < 24000:
            raise ValueError("incomplete recording")
        for part in audio.encode(None):
            out.mux(part)


if __name__ == "__main__":
    mux(Path(sys.argv[1]))
