#!/usr/bin/env python3
"""Remux English/Japanese One Pace MKVs to fast-start MP4 without re-encoding."""
import argparse
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile


def probe(path):
    return json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries",
        "stream=index,codec_name,codec_type,codec_tag_string:stream_tags=language:stream_disposition=default:format=duration",
        "-of", "json", path,
    ]))


def audio_layout(path):
    """Record the fast-start track headers for browsers without audioTracks."""
    with path.open("rb") as f:
        def boxes(start, end, kind):
            while start + 8 <= end:
                f.seek(start)
                length, name = struct.unpack(">I4s", f.read(8))
                if length < 8 or start + length > end:
                    raise ValueError(f"Bad MP4 box at {start}")
                if name == kind:
                    yield start, start + length
                start += length

        size = path.stat().st_size
        movie = next(boxes(0, size, b"moov"))
        if movie[1] > 16 * 1024 * 1024:
            raise ValueError("Expected fast-start MP4")
        tracks = []
        for start, end in boxes(movie[0] + 8, movie[1], b"trak"):
            media, stop = next(boxes(start + 8, end, b"mdia"))
            handler, _ = next(boxes(media + 8, stop, b"hdlr"))
            f.seek(handler + 16)
            if f.read(4) == b"soun":
                header, _ = next(boxes(start + 8, end, b"tkhd"))
                tracks.append((start + 4, header + 11))
        english, japanese = tracks
        f.seek(japanese[1])
        if f.read(1) != b"\x02":
            raise ValueError("Unexpected alternate track flags")
        return {"size": size, "englishType": english[0], "japaneseFlags": japanese[1]}


def remux(source, output):
    if output.exists():
        raise FileExistsError(output)
    info = probe(source)
    video = next(s for s in info["streams"] if s["codec_type"] == "video")
    audio = [s for s in info["streams"] if s["codec_type"] == "audio"]
    if video["codec_name"] not in ("h264", "hevc") or any(s["codec_name"] != "aac" for s in audio):
        raise ValueError(f"{source}: expected H.264 or HEVC video with AAC audio")
    languages = ["eng", "jpn"]
    if sorted(s.get("tags", {}).get("language", "") for s in audio) != languages:
        raise ValueError(f"{source}: expected one English and one Japanese track")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as folder:
        temp = Path(folder) / output.name
        cmd = ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", source, "-map", "0:v:0",
               "-map", "0:a:m:language:eng", "-map", "0:a:m:language:jpn", "-c", "copy",
               "-disposition:a:0", "default", "-disposition:a:1", "0",
               "-metadata:s:a:0", "handler_name=English", "-metadata:s:a:1", "handler_name=Japanese",
               "-movflags", "+faststart"]
        if video["codec_name"] == "hevc":
            cmd += ["-tag:v", "hvc1"]
        subprocess.run([*cmd, temp], check=True)
        result = probe(temp)
        tracks = [s for s in result["streams"] if s["codec_type"] == "audio"]
        if ([s["tags"]["language"] for s in tracks] != languages or
                [s["disposition"]["default"] for s in tracks] != [1, 0] or
                abs(float(result["format"]["duration"]) - float(info["format"]["duration"])) > 0.25):
            raise ValueError(f"{source}: output failed validation")
        layout = audio_layout(temp)
        os.link(temp, output)
    print(f'Verified {output}\n"dualAudio": {json.dumps(layout)}', flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path, nargs="+")
    parser.add_argument("--output-dir", type=Path, help="defaults to each input's folder")
    args = parser.parse_args()
    for path in args.sources:
        remux(path, (args.output_dir or path.parent) / (path.stem + ".mp4"))
