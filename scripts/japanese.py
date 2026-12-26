#!/usr/bin/env python3
"""Check English and Japanese MP4 pairs for catalog episodes.

    python3 scripts/japanese.py                 # read-only audit
    python3 scripts/japanese.py --publish --root uploads Wano

Publish only missing Japanese MP4s from <root>/japanese/<arc>/ after
uploading the English MP4. Each file must contain exactly one audio track.
"""
import argparse
import json
from pathlib import Path
import subprocess
from urllib.parse import urlparse

BUCKET = "one-pace"
REGION = "us-east-2"
BASE = f"https://{BUCKET}.s3.{REGION}.amazonaws.com/"
CATALOG = Path(__file__).resolve().parents[1] / "data.json"


def japanese_key(key):
    if (not key.endswith(".mp4") or key.startswith(("japanese/", "previews/", "subtitles/"))
            or "/" not in key or any(s in ("", ".", "..") for s in key.split("/"))):
        raise ValueError(f"Expected an original arc/episode.mp4 key, got {key}")
    return "japanese/" + key


def probe(path):
    return json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries",
        "stream=codec_name,codec_type,duration:stream_tags=language:format=duration",
        "-of", "json", path,
    ]))


def single_audio(info, language):
    tracks = [s.get("tags", {}).get("language") for s in info["streams"] if s["codec_type"] == "audio"]
    video = [s for s in info["streams"] if s["codec_type"] == "video"]
    if tracks != [language] or len(video) != 1:
        raise ValueError(f"Expected one video and only {language} audio, found audio {tracks}")
    return float(video[0].get("duration", info["format"]["duration"]))


def check_pair(english_duration, japanese):
    if abs(single_audio(probe(japanese), "jpn") - english_duration) > 0.25:
        raise ValueError("Video timelines have different lengths")


def aws(*args):
    return json.loads(subprocess.check_output([
        "aws", "--region", REGION, "--no-cli-pager", "--output", "json", "s3api",
        args[0], "--bucket", BUCKET, *args[1:],
    ]) or "null")


def publish(key, root, duration):
    dest = japanese_key(key)
    path = root / dest
    if not path.is_file():
        raise FileNotFoundError(f"{path} missing. Split the original MKV with remux-dual-audio.py first.")
    check_pair(duration, path)
    aws("put-object", "--key", dest, "--body", str(path), "--content-type", "video/mp4",
        "--if-none-match", "*")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("target", nargs="?", default="", help="Arc or episode key, with or without japanese/")
    parser.add_argument("--publish", action="store_true", help="Upload missing Japanese videos")
    parser.add_argument("--root", type=Path, default=Path.home() / "Downloads/One Pace Downloads")
    args = parser.parse_args()
    target = args.target.removeprefix(f"s3://{BUCKET}/").strip("/")
    if target == "japanese" or target.startswith("japanese/"):
        target = target.partition("/")[2]
    episodes = []
    for arc in json.loads(CATALOG.read_text(encoding="utf-8-sig"))["arcs"]:
        for episode in arc["episodes"]:
            if not episode.get("dualAudio"):
                continue
            key = urlparse(episode["url"]).path.lstrip("/")
            if not target or key == target or key.startswith(target + "/"):
                episodes.append(key)
    if not episodes:
        parser.error("No matching episodes with both languages")
    existing = set(aws("list-objects-v2", "--prefix", "japanese/", "--query", "Contents[].Key") or [])
    issues = 0
    for key in episodes:
        dest = japanese_key(key)
        try:
            duration = single_audio(probe(BASE + key), "eng")
            if dest not in existing:
                if not args.publish:
                    raise FileNotFoundError(f"Missing {dest}")
                publish(key, args.root, duration)
            check_pair(duration, BASE + dest)
            print("Verified", key, "and", dest)
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            print(key, error)
            issues += 1
    if issues:
        raise SystemExit(f"{issues} pairs need attention")


if __name__ == "__main__":
    main()
