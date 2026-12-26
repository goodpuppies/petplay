#!/usr/bin/env python3
"""Cut the sounds from recordings of BigSoundBank and Freesound (README.md): build.py <folder with them>.

The folder has the recordings as mono 44.1 kHz WAV files named by number: 0183.wav and so on.
Needs numpy and scipy.
"""
import sys
import wave
from fractions import Fraction
from pathlib import Path

import numpy as np
from scipy.ndimage import minimum_filter1d
from scipy.signal import butter, resample_poly, sosfiltfilt

RATE = 44_100
SOURCES = Path(sys.argv[1])
HERE = Path(__file__).parent


def cut(number, start, length, speed=1.0, highpass=180, fade_in=0.001, fade_out=0.03):
    """`length` seconds, as they come out, from `start` seconds into a recording."""
    with wave.open(str(SOURCES / f"{number}.wav")) as file:
        assert file.getframerate() == RATE and file.getnchannels() == 1
        whole = np.frombuffer(file.readframes(file.getnframes()), np.int16) / 32768
    # Filtered and resampled with some room around it, so neither rings at the edges.
    room = 0.1
    first = max(0, round((start - room) * RATE))
    lead = round((start * RATE - first) / speed)
    part = whole[first:round((start + length * speed + room) * RATE)]
    part = sosfiltfilt(butter(2, highpass, "highpass", fs=RATE, output="sos"), part)
    ratio = Fraction(1 / speed).limit_denominator(100)
    part = resample_poly(part, ratio.numerator, ratio.denominator)[lead:lead + round(length * RATE)]
    t = np.arange(len(part)) / RATE
    part = part * np.clip(t / fade_in, 0, 1) * np.clip((len(part) / RATE - t) / fade_out, 0, 1)
    return part / np.abs(part).max()


def save(name, samples, peak):
    samples = samples / np.abs(samples).max() * peak
    with wave.open(str(HERE / f"{name}.wav"), "wb") as file:
        file.setnchannels(1)
        file.setsampwidth(2)
        file.setframerate(RATE)
        file.writeframes(np.round(samples * 32767).astype("<i2").tobytes())


def mix(length, *parts):
    out = np.zeros(round(length * RATE))
    for at, gain, part in parts:
        i = round(at * RATE)
        part = part[:len(out) - i]
        out[i:i + len(part)] += gain * part
    return out


def louder(samples, decibels, peak=0.95):
    """Louder than its highest peaks allow: those are turned down for a few milliseconds."""
    samples = samples / np.abs(samples).max() * peak * 10 ** (decibels / 20)
    needed = np.minimum(1, peak / np.maximum(np.abs(samples), 1e-9))
    width = round(0.004 * RATE)
    window = np.hanning(width + 2)[1:-1]
    held = np.pad(minimum_filter1d(needed, 2 * width + 1), width, mode="edge")
    return samples * np.convolve(held, window / window.sum(), "same")[width:-width]


# The spring throws the toast up, and it lands. As loud as the bubbles together: -17.5 LUFS (momentary).
save("toaster", louder(cut("444430", 0.045, 0.62, highpass=20, fade_out=0.12), 1.25), 0.95)

# A drop closing over a bubble, which rings higher as it shrinks.
drip = cut("1382", 14.625, 0.16, speed=0.55, fade_out=0.05)
save("bubble", drip * (0.12 + 0.88 * np.exp(-np.arange(len(drip)) / RATE / 0.02)), 0.95)
save("bubble2", cut("0150", 17.299, 0.135, speed=1.1, fade_out=0.05), 0.85)
save("bubble3", cut("0183", 12.605, 0.13, fade_out=0.05), 0.9)
save("bubble4", cut("0183", 4.476, 0.13, fade_out=0.04), 0.8)

# A device's beep between two knocks of a switch, all of it over in 22 ms.
save("blip", mix(
    0.022,
    (0.0, 0.45, cut("0760", 0.3, 0.018, speed=0.926, highpass=1000, fade_out=0.001)),
    (0.0, 0.6, cut("0321", 0.2655, 0.005, speed=1.6, highpass=1000, fade_out=0.004)),
    (0.0165, 1.0, cut("0321", 0.2655, 0.0055, speed=1.6, highpass=1000, fade_out=0.004)),
), 0.85)

# A knock, then a mains buzz that stops dead: one buzzer at two speeds, its overtones louder.
save("buzzer", mix(
    0.189,
    (0.0, 1.0, cut("0052", 0.2085, 0.018, speed=0.55, highpass=90, fade_out=0.012)),
    (0.0, 0.13, cut("0593", 1.0, 0.189, speed=0.816, highpass=60, fade_out=0.001)),
    (0.0, 0.17, cut("0593", 2.0, 0.189, speed=1.63, highpass=60, fade_out=0.001)),
    (0.0, 0.24, cut("0593", 2.0, 0.189, speed=1.63, highpass=2500, fade_out=0.001)),
), 0.95)
