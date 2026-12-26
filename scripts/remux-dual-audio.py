#!/usr/bin/env python3
"""Split dual-audio One Pace episodes into two fast-start MP4s without re-encoding.

    python3 scripts/remux-dual-audio.py --output-dir uploads/Wano WA60.mkv

Upload uploads/Wano/WA60.mp4 and uploads/japanese/Wano/WA60.mp4 to their
matching keys. Set "dualAudio": true on the single catalog episode.
"""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile

from japanese import japanese_key, probe, single_audio


def remux(source, output):
    output = output.absolute()
    arc = output.parent
    if arc.parent.name == "japanese":
        raise ValueError("Use the original arc directory, outside japanese/")
    key = f"{arc.name}/{output.name}"
    alternate = arc.parent / japanese_key(key)
    for path in (output, alternate):
        if path.exists():
            raise FileExistsError(path)

    info = probe(source)
    video = next(s for s in info["streams"] if s["codec_type"] == "video")
    audio = [s for s in info["streams"] if s["codec_type"] == "audio"]
    if video["codec_name"] not in ("h264", "hevc") or any(s["codec_name"] != "aac" for s in audio):
        raise ValueError(f"{source}: expected H.264 or HEVC video with AAC audio")
    if sorted(s.get("tags", {}).get("language", "") for s in audio) != ["eng", "jpn"]:
        raise ValueError(f"{source}: expected one English and one Japanese track")

    arc.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=arc) as folder:
        dub, sub = (Path(folder) / name for name in ("dub.mp4", "sub.mp4"))
        cmd = ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", source]
        for lang, dest in (("eng", dub), ("jpn", sub)):
            cmd += ["-map", "0:v:0", "-map", f"0:a:m:language:{lang}", "-c", "copy",
                    "-disposition:a:0", "default", "-metadata:s:v:0", "language=und",
                    "-movflags", "+faststart"]
            if video["codec_name"] == "hevc":
                cmd += ["-tag:v", "hvc1"]
            cmd.append(dest)
        subprocess.run(cmd, check=True)
        for lang, path in (("eng", dub), ("jpn", sub)):
            duration = single_audio(probe(path), lang)
            if abs(duration - float(info["format"]["duration"])) > 0.25:
                raise ValueError(f"{source}: {lang} output duration mismatch")
        alternate.parent.mkdir(parents=True, exist_ok=True)
        os.link(sub, alternate)
        try:
            os.link(dub, output)
        except OSError:
            alternate.unlink()
            raise
    print(f'English: {output}\nJapanese: {alternate}\n"dualAudio": true', flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("sources", type=Path, nargs="+")
    parser.add_argument("--output-dir", type=Path, help="Arc folder, defaults to each input's folder")
    # Accepted for existing invocations. Both languages are now always written.
    parser.add_argument("--japanese-copy", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    for path in args.sources:
        remux(path, (args.output_dir or path.parent) / (path.stem + ".mp4"))
