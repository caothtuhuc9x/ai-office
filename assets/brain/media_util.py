"""Decode the generated clips for contact sheets and make a draft timing video."""
import csv
import io
import json
import subprocess
import sys
import tempfile
import wave
from pathlib import Path


def command(*args, capture=False):
    return subprocess.run([str(arg) for arg in args], check=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def ff(*args, capture=False):
    return command("ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error", "-y", *args, capture=capture)


def sheets(folder, report):
    from PIL import Image, ImageDraw, ImageFont

    folder = Path(folder)
    with Path(report).open(encoding="utf-8-sig", newline="") as stream:
        results = list(csv.DictReader(stream))
    if not results:
        return
    try:
        font = ImageFont.truetype("segoeui.ttf", 22)
    except OSError:
        font = ImageFont.load_default()
    for page, base in enumerate(range(0, len(results), 4), 1):
        rows = results[base:base + 4]
        sheet = Image.new("RGB", (1536, len(rows) * 325), "#101b28")
        draw = ImageDraw.Draw(sheet)
        for row_index, row in enumerate(rows):
            ident = row["ID"]
            clip = folder / (ident + ".mp4")
            count = int(row["frames"])
            for column, (label, frame) in enumerate([("Đầu", 0), ("Giữa", count // 2), ("Cuối", count - 1)]):
                image = ff("-i", clip, "-vf", rf"select=eq(n\,{frame}),scale=512:288", "-frames:v", "1",
                           "-c:v", "png", "-threads", "1", "-f", "image2pipe", "pipe:1", capture=True)
                with Image.open(io.BytesIO(image)) as decoded:
                    x = column * 512
                    y = row_index * 325
                    sheet.paste(decoded.convert("RGB"), (x, y))
                    draw.text((x + 14, y + 293), f"{ident} · {label} · {frame + 1}/{count}", fill="#e5edf7", font=font)
        sheet.save(folder / f"contact_{page:02}.png")
    print(f"Contact sheet: {len(results)} shot")


def time_bounds(segment, key):
    bounds = segment[key]
    return bounds["start"] / 1e6, bounds["duration"] / 1e6


def picture_preview(draft_path, target_path):
    import numpy as np

    draft, target = Path(draft_path), Path(target_path)
    content = json.loads(draft.read_text(encoding="utf-8-sig"))
    pictures = next(track["segments"] for track in content["tracks"] if track["name"] == "PICTURE")
    videos = {video["id"]: video for video in content["materials"]["videos"]}
    audios = {audio["id"]: audio for audio in content["materials"]["audios"]}
    fps = int(content["fps"])
    full_frames = round(content["duration"] * fps / 1e6)
    aspect = "scale=960:540:force_original_aspect_ratio=increase:force_divisible_by=2,crop=960:540,setsar=1"
    encoder = ("-an", "-c:v", "libx264", "-preset", "veryfast", "-threads", "2", "-crf", "22", "-pix_fmt", "yuv420p")
    with tempfile.TemporaryDirectory(prefix="proxy-", dir=target.parent) as scratch_name:
        scratch = Path(scratch_name)
        chunks = []
        first = round(time_bounds(pictures[0], "target_timerange")[0] * fps)
        if first:
            chunk = scratch / "lead.mp4"
            ff("-f", "lavfi", "-i", f"color=c=black:s=960x540:r={fps}", "-frames:v", first, *encoder, chunk)
            chunks.append(chunk)
        for index, segment in enumerate(pictures, 1):
            source_start, source_len = time_bounds(segment, "source_timerange")
            target_start, target_len = time_bounds(segment, "target_timerange")
            frames = round((target_start + target_len) * fps) - round(target_start * fps)
            material = videos[segment["material_id"]]
            chunk = scratch / f"shot-{index:04}.mp4"
            if material.get("type") == "photo":
                inputs = ["-loop", "1", "-framerate", str(fps), "-i", material["path"]]
                filters = f"{aspect}"
            else:
                inputs = ["-ss", f"{source_start:.6f}", "-i", material["path"]]
                filters = f"trim=duration={source_len:.6f},setpts={target_len / source_len:.8f}*(PTS-STARTPTS),fps={fps},{aspect},tpad=stop_mode=clone:stop=-1"
            labels = []
            for track in content["tracks"]:
                if not track["name"].startswith("TEXT "):
                    continue
                for label in track["segments"]:
                    start, length = time_bounds(label, "target_timerange")
                    if start < target_start + target_len and start + length > target_start:
                        labels.append((videos[label["material_id"]]["path"], max(0, start - target_start),
                                       min(target_len, start + length - target_start)))
            if labels:
                isolated = [f"[0:v]{filters}[base0]"]
                for number, (file, start, finish) in enumerate(labels, 1):
                    inputs += ["-loop", "1", "-framerate", str(fps), "-i", file]
                    isolated.append(f"[{number}:v]scale=960:540,format=rgba[label{number}]")
                    isolated.append(rf"[base{number - 1}][label{number}]overlay=0:0:enable=between(t\,{start:.6f}\,{finish:.6f})[base{number}]")
                video = ["-filter_complex_threads", "1", "-filter_complex", ";".join(isolated), "-map", f"[base{len(labels)}]"]
            else:
                video = ["-vf", filters]
            ff(*inputs, *video, "-frames:v", frames, *encoder, chunk)
            chunks.append(chunk)
        concat = scratch / "concat.txt"
        concat.write_text("".join(f"file '{chunk.name}'\n" for chunk in chunks), encoding="ascii")
        rate = 48000
        full_samples = round(full_frames / fps * rate)
        raw = scratch / "preview.f32"
        mix = np.memmap(raw, mode="w+", shape=(full_samples, 2), dtype=np.float32)
        for track in content["tracks"]:
            if track["type"] != "audio":
                continue
            for segment in track["segments"]:
                source_start, _ = time_bounds(segment, "source_timerange")
                target_start, target_len = time_bounds(segment, "target_timerange")
                data = ff("-ss", f"{source_start:.6f}", "-i", audios[segment["material_id"]]["path"], "-t", f"{target_len:.6f}",
                          "-ac", "2", "-ar", rate, "-f", "f32le", "pipe:1", capture=True)
                part = np.frombuffer(data, dtype=np.float32).reshape(-1, 2)
                start = round(target_start * rate)
                length = min(part.shape[0], full_samples - start)
                if length > 0:
                    mix[start:start + length] += part[:length] * segment.get("volume", 1)
        np.clip(mix, -1.0, 1.0, out=mix)
        mix.flush()
        del mix
        ff("-f", "concat", "-safe", "1", "-i", concat, "-f", "f32le", "-ar", rate, "-ac", "2", "-i", raw,
           "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", target)
    result = json.loads(command("ffprobe", "-v", "error", "-select_streams", "v:0", "-count_frames",
                                "-show_entries", "stream=nb_read_frames", "-of", "json", target, capture=True))
    actual_frames = int(result["streams"][0]["nb_read_frames"])
    if actual_frames != full_frames:
        raise ValueError(f"Proxy có {actual_frames} frame, cần {full_frames}")
    print(f"Video timing: {full_frames} frame ở {fps} fps")


def verify_dub(master, dub, chapters):
    def tc(t):
        h, m, tail = t.split(":")
        return int(h) * 3600 + int(m) * 60 + float(tail.replace(",", "."))

    with wave.open(str(master), "rb") as original, wave.open(str(dub), "rb") as imported:
        expected = original.getnframes()
        actual = imported.getnframes()
        if imported.getframerate() != 48000 or imported.getnchannels() != 1 or imported.getsampwidth() != 2 or expected != actual:
            raise ValueError(f"Dub sai chuẩn PCM 16-bit, 48 kHz mono: {actual} mẫu, cần {expected} mẫu")
        sections = json.loads(Path(chapters).read_text(encoding="utf-8-sig"))
        for end, start in zip(sections, sections[1:]):
            a = round(tc(end["end"]) * 48000)
            b = round(tc(start["start"]) * 48000)
            imported.setpos(a)
            if any(imported.readframes(b - a)):
                raise ValueError(f"Dub có âm thanh ở khoảng montage giữa chương {end['chapter']} và {start['chapter']}")
    print(f"Dub: {actual} mẫu PCM 16-bit, 48 kHz mono")


if __name__ == "__main__":
    routines = {"sheets": sheets, "preview": picture_preview, "dub": verify_dub}
    routines[sys.argv[1]](*sys.argv[2:])
