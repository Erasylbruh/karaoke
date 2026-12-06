"""Create a numeric instrument timeline. The estimated stems stay in RAM."""
import argparse
import csv
import json
from pathlib import Path
import shutil
import subprocess
import sys

import numpy as np

RATE = 44_100
SOURCES = ("vocals", "drums", "bass", "guitar", "piano", "other")
PITCHED = ("bass", "guitar", "piano")


def decode(path, ffmpeg, limit):
    args = [ffmpeg, "-v", "error", "-nostdin", "-i", str(path), "-map", "0:a:0"]
    if limit is not None:
        args += ["-t", str(limit)]
    args += ["-ac", "2", "-ar", str(RATE), "-f", "f32le", "-"]
    result = subprocess.run(args, check=True, stdout=subprocess.PIPE)
    wave = np.frombuffer(result.stdout, dtype="<f4").reshape(-1, 2).T.copy()
    if wave.shape[1] < RATE * 2:
        raise ValueError("At least two seconds of audio are required.")
    return wave


def separate(wave, device):
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    if device == "cpu":
        torch.set_num_threads(min(torch.get_num_threads(), 6))
    model = get_model("htdemucs_6s").eval()
    if set(model.sources) != set(SOURCES):
        raise ValueError(f"Unexpected model sources: {model.sources}")
    if model.samplerate != RATE:
        raise ValueError(f"Expected model sample rate {RATE}, got {model.samplerate}")
    x = torch.from_numpy(wave)
    mono = x.mean(dim=0)
    center = mono.mean()
    scale = mono.std()
    if not torch.isfinite(scale) or scale < 1e-7:
        raise ValueError("The mix is silent or invalid.")
    with torch.inference_mode():
        estimates = apply_model(model, ((x - center) / scale)[None],
                                device=device, shifts=0, overlap=.25, progress=True)[0].cpu()
    return {name: stem.numpy() * float(scale) for name, stem in zip(model.sources, estimates)}


def db(value):
    return 20 * np.log10(np.maximum(value, 1e-7))


def envelope(wave, step):
    hop = round(step * RATE)
    return [round(float(db(np.sqrt(np.mean(wave[:, i:i+hop] ** 2)))), 1)
            for i in range(0, wave.shape[1], hop)]


def attack_curve(wave):
    # Spectral novelty per instrument. Average magnitude across channels to avoid phase cancellation.
    hop, size = 441, 2048
    padded = np.pad(wave, ((0, 0), (size // 2, size // 2)), mode="constant")
    windowed = np.lib.stride_tricks.sliding_window_view(padded, size, axis=1)[:, ::hop]
    win = np.hanning(size)
    spectra = np.concatenate([np.abs(np.fft.rfft(windowed[:, i:i+512] * win, axis=-1)).mean(axis=0)
                              for i in range(0, windowed.shape[1], 512)])
    spec = np.log1p(spectra * .6)
    flux = np.maximum(0, np.diff(spec, axis=0, prepend=spec[:1])).mean(axis=1)
    # FFT window is centered, and novelty measures the rise into this window.
    return flux


def events(curve, levels, step, source):
    ref = np.quantile(curve, .98)
    if ref < 1e-5:
        return []
    def nearby_level(index):
        center = min(len(levels)-1, int(index*.01/step))
        return max(levels[max(0, center-1):center+2])

    candidates = [
        i for i in range(2, len(curve)-2)
        if curve[i] >= max(np.median(curve[max(0, i-35):i+36]) * 3, ref * .16)
        and curve[i] >= max(curve[i-2:i+3])
        and nearby_level(i) >= -54
    ]
    keep = []
    for i in sorted(candidates, key=lambda i: curve[i], reverse=True):
        if all(abs(prev-i) >= 7 for prev in keep):
            keep.append(i)
    return [{"at": round(i*.01, 3), "source": source,
             "strength": round(float(curve[i]/ref), 2),
             "dbfs": nearby_level(i)} for i in sorted(keep)]


def tempo(curve, drum_attacks):
    x = curve - np.mean(curve)
    denom = x @ x
    if denom <= 1e-8 or len(drum_attacks) < 4:
        return {"bpm_candidates": [], "beat_grid": []}
    scores = [(float(x[:-j] @ x[j:] / denom), j) for j in range(27, 112)]
    peaks = sorted((a for i,a in enumerate(scores[1:-1], 1)
                    if a[0] >= max(.08, scores[i-1][0], scores[i+1][0])), reverse=True)[:4]
    values = [{"bpm": round(6000 / lag, 1), "periodicity": round(score, 3)} for score,lag in peaks]
    if not peaks:
        return {"bpm_candidates": values, "beat_grid": []}
    _, lag = next((p for p in peaks if 35 <= p[1] <= 78), peaks[0])
    # Match the beat phase to the measured novelty rather than assuming a first downbeat at zero.
    phase = max(range(lag), key=lambda offset: float(curve[offset::lag].sum()))
    return {"bpm_candidates": values, "beat_grid": [round(i*.01, 3) for i in range(phase, len(curve), lag)]}


def pitch_estimates(wave, step, levels, source):
    # The strongest harmonic series is a monophonic hint, not a full chord transcription.
    size = 8192
    low, high = (24, 60) if source == "bass" else (40, 88)
    midis = np.arange(low, high + 1)
    frequencies = 440 * 2 ** ((midis - 69) / 12)
    bins = np.arange(size//2+1) * RATE / size
    names = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
    padded = np.pad(wave, ((0, 0), (size//2, size//2)), mode="constant")
    win = np.hanning(size)
    points = []
    for i, level in enumerate(levels):
        if level < -52:
            continue
        center = round((i+.5)*step*RATE)
        if center > wave.shape[1]:
            break
        spec = np.abs(np.fft.rfft(padded[:, center:center+size]*win, axis=-1)).mean(axis=0)
        fundamental = np.interp(frequencies,bins,spec)
        support = (fundamental + .65*np.interp(frequencies*2,bins,spec)
                   + .34*np.interp(frequencies*3,bins,spec))
        winner = int(np.argmax(support))
        other = np.delete(support, np.arange(max(0,winner-1),min(winner+2,len(support))))
        clarity = float(support[winner] / max(1e-8,other.max(initial=0)))
        if clarity < 1.06:
            continue
        midi = int(midis[winner])
        points.append({"at": round((i+.5)*step, 3), "midi": midi,
                       "note": names[midi % 12] + str(midi // 12 - 1),
                       "peak_ratio": round(clarity, 2)})
    return points


def compile_map(wave, stems, step, name):
    mix_level = envelope(wave, step)
    activity, all_events, notes, curves = {}, {}, {}, {}
    for source, signal in stems.items():
        levels = envelope(signal, step)
        activity[source] = levels
        curves[source] = attack_curve(signal)
        all_events[source] = events(curves[source], levels, step, source)
        if source in PITCHED:
            notes[source] = pitch_estimates(signal, step, levels, source)
    rhythm = tempo(curves["drums"], all_events["drums"])
    focus = []
    for i, level in enumerate(activity["piano"]):
        others = max(activity[src][i] for src in SOURCES if src != "piano")
        if level >= -42 and level - others >= 3:
            focus.append({"at": round(i*step,3), "piano_dbfs": level,
                          "margin_db": round(level-others,1)})
    return {"file": name, "duration": round(wave.shape[1]/RATE, 3), "step": step,
            "model": "htdemucs_6s", "mix_dbfs": mix_level, "stem_dbfs": activity,
            "attacks": all_events, "pitch_estimates": notes, **rhythm,
            "piano_forward_windows": focus}


def write_outputs(folder, r):
    folder.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(r, ensure_ascii=False, separators=(",", ":"))
    (folder / "map.json").write_text(json.dumps(r, ensure_ascii=False, indent=2), encoding="utf-8")
    step = r["step"]
    with (folder / "activity.csv").open("w", newline="", encoding="utf-8-sig") as file:
        w = csv.writer(file)
        w.writerow(["start_seconds", "end_seconds", "mix_dbfs", *(s+"_dbfs" for s in SOURCES)])
        for i, level in enumerate(r["mix_dbfs"]):
            w.writerow([round(i*step,3), round(min((i+1)*step, r["duration"]),3),
                        level, *(r["stem_dbfs"][s][i] for s in SOURCES)])
    with (folder / "attacks.csv").open("w", newline="", encoding="utf-8-sig") as file:
        cols = ["at", "source", "strength", "dbfs"]
        w = csv.DictWriter(file, fieldnames=cols)
        w.writeheader()
        w.writerows(sorted((j for track in r["attacks"].values() for j in track),key=lambda j:j["at"]))
    template = Path(__file__).with_name("timeline.html").read_text(encoding="utf-8")
    (folder / "timeline.html").write_text(template.replace("__MUSIC_MAP_JSON__", payload.replace("<",r"\u003c"),1),
                                         encoding="utf-8")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("audio", type=Path)
    p.add_argument("--out", required=True, type=Path)
    p.add_argument("--ffmpeg", default=shutil.which("ffmpeg"))
    p.add_argument("--seconds", type=float)
    p.add_argument("--device", choices=("cpu","cuda"), default="cpu")
    p.add_argument("--step", type=float, default=.1)
    args = p.parse_args()
    if not args.audio.is_file() or not args.ffmpeg:
        p.error("Pass an existing audio file and set FFmpeg on PATH or via --ffmpeg.")
    if not .05 <= args.step <= .5 or (args.seconds is not None and not 2 <= args.seconds <= 600):
        p.error("Set step to 0.05–0.5 s and --seconds, if used, to 2–600.")
    wave = decode(args.audio, args.ffmpeg, args.seconds or 120)
    if args.seconds is None and wave.shape[1] >= 120 * RATE:
        print("Default limit: first 120 seconds. Override with --seconds.",file=sys.stderr)
    stems = separate(wave, args.device)
    r = compile_map(wave, stems, args.step, args.audio.name)
    write_outputs(args.out, r)
    print(f"{r['duration']} s mapped to {args.out.resolve()}")


if __name__ == "__main__":
    main()


