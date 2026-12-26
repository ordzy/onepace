"""Run with python3 -B -m unittest discover -s tests. No AWS credentials required."""
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
import japanese


class JapanesePlayback(unittest.TestCase):
    def test_output_paths(self):
        self.assertEqual(japanese.japanese_key("Wano/WA60.mp4"), "japanese/Wano/WA60.mp4")
        for key in ("japanese/Wano/WA60.mp4", "previews/Wano/WA60.mp4", "../WA60.mp4", "/Wano/WA60.mp4"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                japanese.japanese_key(key)

    def test_rejects_mixed_audio_or_mismatched_timelines(self):
        info = {"streams": [{"codec_type": "video"}, {"codec_type": "audio", "tags": {"language": "jpn"}}],
                "format": {"duration": "10.0"}}
        with patch.object(japanese, "probe", return_value=info):
            with self.assertRaises(ValueError):
                japanese.check_pair(15, "alternate.mp4")
        with self.assertRaises(ValueError):
            japanese.single_audio(info, "eng")
        info["streams"].append({"codec_type": "audio", "tags": {"language": "eng"}})
        for language in ("jpn", "eng"):
            with self.assertRaises(ValueError):
                japanese.single_audio(info, language)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "Requires FFmpeg")
    def test_split_tracks_and_publish_only_japanese(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            source = root / "WA60.mkv"
            # Japanese first to catch accidental reliance on stream order.
            subprocess.run([
                "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=s=160x90:d=1",
                "-f", "lavfi", "-i", "anullsrc=sample_rate=48000",
                "-f", "lavfi", "-i", "anullsrc=sample_rate=44100", "-t", "1",
                "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-c:a", "aac",
                "-metadata:s:a:0", "language=jpn", "-metadata:s:a:1", "language=eng", source,
            ], check=True)
            cmd = [sys.executable, "-B", SCRIPTS / "remux-dual-audio.py", "--output-dir", root / "Wano", source]
            subprocess.run(cmd, capture_output=True, check=True)
            key = "Wano/WA60.mp4"
            sub = root / "japanese" / key
            duration = japanese.single_audio(japanese.probe(root / key), "eng")
            japanese.check_pair(duration, sub)
            with patch.object(japanese, "aws") as aws:
                japanese.publish(key, root, duration)
                aws.assert_called_once_with("put-object", "--key", "japanese/" + key,
                                            "--body", str(sub), "--content-type", "video/mp4",
                                            "--if-none-match", "*")
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
