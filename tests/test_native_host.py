#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Unit & integration tests for native-host/reddit_jpeg_saver_host.py (isolated in /tmp)."""

from __future__ import annotations

import base64
import errno
import io
import json
import os
import struct
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
NATIVE_DIR = REPO_ROOT / "native-host"
if str(NATIVE_DIR) not in sys.path:
    sys.path.insert(0, str(NATIVE_DIR))

import reddit_jpeg_saver_host as host


def _fake_jpeg(payload_tag: bytes = b"TEST") -> bytes:
    return b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00" + payload_tag + b"\xff\xd9"


def _fake_mp4(with_audio: bool = True, size: int = 256) -> bytes:
    header = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41"
    body = b"sounmp4a" if with_audio else b"videavc1"
    pad = b"\x00" * max(0, size - len(header) - len(body))
    return header + body + pad


def _fake_webm(size: int = 256) -> bytes:
    header = b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\xf7\x81\x01"
    return header + b"\x00" * max(0, size - len(header))


class TestNativeHostFilenameAndAtomicity(unittest.TestCase):
    def test_sanitize_basename_guards_traversal_reserved_and_utf8_bytes(self) -> None:
        stem, ext = host.sanitize_basename("../../etc/passwd.png")
        self.assertEqual(stem, "passwd")
        self.assertEqual(ext, ".jpg")

        stem_win, ext_win = host.sanitize_basename("CON.jpg")
        self.assertEqual(stem_win, "CON_")
        self.assertEqual(ext_win, ".jpg")

        stem_win_multi, ext_win_multi = host.sanitize_basename("CON.tar.jpg")
        self.assertEqual(stem_win_multi, "CON_.tar")
        self.assertEqual(ext_win_multi, ".jpg")

        stem_normal, ext_normal = host.sanitize_basename("console.jpg")
        self.assertEqual(stem_normal, "console")
        self.assertEqual(ext_normal, ".jpg")

        # Multi-byte emoji/CJK filename truncated cleanly <= MAX_STEM_UTF8_BYTES
        huge = "🌸" * 80 + "日本語.jpeg"
        stem_utf8, ext_utf8 = host.sanitize_basename(huge)
        self.assertLessEqual(len(stem_utf8.encode("utf-8")), host.MAX_STEM_UTF8_BYTES)
        self.assertEqual(ext_utf8, ".jpeg")

        stem_empty, ext_empty = host.sanitize_basename("...   ")
        self.assertEqual(stem_empty, "reddit-image")
        self.assertEqual(ext_empty, ".jpg")

    def test_atomic_collision_safe_numbering_concurrent(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rjs_atom_") as td:
            results: list[str] = []
            errors: list[Exception] = []
            lock = threading.Lock()

            def worker(idx: int) -> None:
                try:
                    dest, final_name = host.write_unique_file(td, "Sunset Shot", ".jpg", _fake_jpeg(f"W{idx}".encode()))
                    with lock:
                        results.append(final_name)
                    self.assertTrue(os.path.exists(dest))
                except Exception as exc:
                    with lock:
                        errors.append(exc)

            threads = [threading.Thread(target=worker, args=(i,)) for i in range(12)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=10)

            self.assertEqual(errors, [])
            self.assertEqual(len(results), 12)
            self.assertEqual(len(set(results)), 12)  # zero overwrites!
            self.assertIn("Sunset Shot.jpg", results)
            self.assertIn("Sunset Shot (1).jpg", results)
            self.assertIn("Sunset Shot (11).jpg", results)
            # Zero leftover .tmp files
            self.assertEqual([f for f in os.listdir(td) if f.endswith(".tmp")], [])

    def test_atomic_exdev_fallback_collision_safe(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rjs_exdev_") as td:
            # Pre-create base filename and simulate filesystem disallowing hard links (EPERM/EXDEV)
            first = Path(td) / "Gallery Slide.jpg"
            first.write_bytes(_fake_jpeg(b"EXISTING"))

            def raise_exdev(_src, _dst):
                raise OSError(errno.EXDEV, "Cross-device link")

            with mock.patch.object(host.os, "link", side_effect=raise_exdev):
                dest, final_name = host.write_unique_file(td, "Gallery Slide", ".jpg", _fake_jpeg(b"NEW"))

            self.assertEqual(final_name, "Gallery Slide (1).jpg")
            self.assertEqual(first.read_bytes(), _fake_jpeg(b"EXISTING"))
            self.assertEqual(Path(dest).read_bytes(), _fake_jpeg(b"NEW"))


class TestNativeHostMediaAndProtocol(unittest.TestCase):
    def test_detect_video_container_magic_bytes(self) -> None:
        self.assertEqual(host.detect_video_container(_fake_mp4()), ("mp4", ".mp4"))
        self.assertEqual(host.detect_video_container(_fake_webm()), ("webm", ".webm"))
        # Reject still-image ISO-BMFF brands (AVIF, HEIC, MSF1) and HTML
        self.assertEqual(host.detect_video_container(b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00"), (None, None))
        self.assertEqual(host.detect_video_container(b"\x00\x00\x00\x1cftypmsf1\x00\x00\x00\x00"), (None, None))
        self.assertEqual(host.detect_video_container(b"<!DOCTYPE html><html>"), (None, None))

    def test_vreddit_dash_detection_and_mpd_parser(self) -> None:
        self.assertTrue(host.is_vreddit_dash_video_only("https://v.redd.it/abc123xyz/DASH_720.mp4"))
        self.assertTrue(host.is_vreddit_dash_video_only("https://v.redd.it/abc123xyz/CMAF_1080.mp4"))
        self.assertTrue(host.is_vreddit_dash_video_only("https://v.redd.it/abc123xyz/DASH_2_4_M"))
        self.assertFalse(host.is_vreddit_dash_video_only("https://v.redd.it/abc123xyz/DASH_AUDIO_128.mp4"))
        self.assertFalse(host.is_vreddit_dash_video_only("https://packaged-media.redd.it/abc123xyz/vid.mp4"))

        self.assertEqual(
            host.rewrite_imgur_video_url("https://www.imgur.com/AbCd123_d.gifv"),
            "https://i.imgur.com/AbCd123.mp4",
        )

        mpd = b"""<?xml version="1.0" encoding="UTF-8"?>
        <MPD xmlns="urn:mpeg:dash:schema:mpd:2011">
          <Period>
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <Representation bandwidth="800000" width="480" height="854">
                <BaseURL>CMAF_480.mp4</BaseURL>
              </Representation>
              <Representation bandwidth="2400000" width="1080" height="1920">
                <BaseURL>CMAF_1080.mp4</BaseURL>
              </Representation>
              <Representation bandwidth="badint" width="bad" height="bad">
                <BaseURL>CMAF_bad.mp4</BaseURL>
              </Representation>
            </AdaptationSet>
            <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2">
              <Representation bandwidth="64000">
                <BaseURL>CMAF_AUDIO_64.mp4</BaseURL>
              </Representation>
              <Representation bandwidth="128000">
                <BaseURL>CMAF_AUDIO_128.mp4</BaseURL>
              </Representation>
            </AdaptationSet>
          </Period>
        </MPD>"""
        best_v, best_a = host.parse_vreddit_mpd(mpd, "https://v.redd.it/abc123xyz/")
        self.assertEqual(best_v, "https://v.redd.it/abc123xyz/CMAF_1080.mp4")
        self.assertEqual(best_a, "https://v.redd.it/abc123xyz/CMAF_AUDIO_128.mp4")

        # Muxed video+audio representation (avc1 + mp4a) must classify as video, NOT audio-only
        muxed_mpd = b"""<?xml version="1.0" encoding="UTF-8"?>
        <MPD xmlns="urn:mpeg:dash:schema:mpd:2011">
          <Period>
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <Representation bandwidth="1800000" codecs="avc1.4d401f,mp4a.40.2" width="1280" height="720">
                <BaseURL>MUXED_720.mp4</BaseURL>
              </Representation>
            </AdaptationSet>
          </Period>
        </MPD>"""
        mux_v, mux_a = host.parse_vreddit_mpd(muxed_mpd, "https://v.redd.it/mux123/")
        self.assertEqual(mux_v, "https://v.redd.it/mux123/MUXED_720.mp4")
        self.assertIsNone(mux_a)

    def test_handle_message_ping_save_jpeg_and_save_video_in_tmp(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rjs_msg_") as td:
            pics_dir = os.path.join(td, "Pictures")
            vids_dir = os.path.join(td, "Videos")
            dl_dir = os.path.join(td, "Downloads")

            def fake_resolve(kind="pictures"):
                return {"pictures": pics_dir, "videos": vids_dir, "downloads": dl_dir}.get(kind, pics_dir)

            with mock.patch.object(host, "resolve_target_dir", side_effect=fake_resolve):
                # 1. ping
                ping = host.handle_message({"action": "ping"})
                self.assertTrue(ping["ok"])
                self.assertEqual(ping["version"], host.VERSION)
                self.assertEqual(ping["picturesDir"], pics_dir)
                self.assertEqual(ping["videosDir"], vids_dir)

                # 2. save_jpeg accepts valid JPEG (including data URL prefix) & rejects non-JPEG
                jpg_b64 = base64.b64encode(_fake_jpeg(b"CAT")).decode("ascii")
                res_ok = host.handle_message({
                    "action": "save_jpeg",
                    "filename": "Cute Cat (1 of 3).jpg",
                    "base64Data": f"data:image/jpeg;base64,{jpg_b64}",
                })
                self.assertTrue(res_ok["ok"])
                self.assertEqual(res_ok["filename"], "Cute Cat (1 of 3).jpg")
                self.assertTrue(os.path.exists(res_ok["savedPath"]))

                bad_b64 = base64.b64encode(b"PNG_NOT_JPEG_DATA").decode("ascii")
                res_bad = host.handle_message({"action": "save_jpeg", "filename": "fake.jpg", "base64Data": bad_b64})
                self.assertFalse(res_bad["ok"])
                self.assertIn("magic bytes", res_bad["error"])

                # 3. save_video Tier 1 inline MP4 + Tier 2 local HTTP direct URL
                mp4_b64 = base64.b64encode(_fake_mp4()).decode("ascii")
                v_inline = host.handle_message({
                    "action": "save_video",
                    "filename": "Inline Clip.mp4",
                    "base64Data": mp4_b64,
                })
                self.assertTrue(v_inline["ok"])
                self.assertEqual(v_inline["videoFormat"], "mp4")
                self.assertEqual(v_inline["directory"], vids_dir)

                # Local ephemeral HTTP server serving an MP4 (returns 403 without Referer, 200 with Referer!)
                sample_video = _fake_mp4(with_audio=True, size=512)

                class VideoHandler(BaseHTTPRequestHandler):
                    def log_message(self, fmt: str, *args) -> None:
                        pass

                    def do_GET(self) -> None:
                        if not self.headers.get("Referer"):
                            self.send_response(403)
                            self.end_headers()
                            return
                        self.send_response(200)
                        self.send_header("Content-Type", "video/mp4")
                        self.send_header("Content-Length", str(len(sample_video)))
                        self.end_headers()
                        self.wfile.write(sample_video)

                srv = ThreadingHTTPServer(("127.0.0.1", 0), VideoHandler)
                th = threading.Thread(target=srv.serve_forever, daemon=True)
                th.start()
                try:
                    port = srv.server_address[1]
                    v_http = host.handle_message({
                        "action": "save_video",
                        "filename": "Direct Short Clip.mp4",
                        "directUrls": [f"http://127.0.0.1:{port}/clip.mp4"],
                        "pageUrl": f"http://127.0.0.1:{port}/post/1",
                    })
                    self.assertTrue(v_http["ok"])
                    self.assertEqual(v_http["videoFormat"], "mp4")
                    self.assertEqual(v_http["byteLength"], len(sample_video))
                finally:
                    srv.shutdown()
                    srv.server_close()

    def test_native_messaging_length_prefixed_framing(self) -> None:
        payload = json.dumps({"action": "ping"}).encode("utf-8")
        framed = struct.pack("<I", len(payload)) + payload
        fake_in = io.BytesIO(framed)
        fake_out = io.BytesIO()
        with mock.patch.object(sys, "stdin", mock.Mock(buffer=fake_in)), \
             mock.patch.object(sys, "stdout", mock.Mock(buffer=fake_out)):
            rc = host.main()
        self.assertEqual(rc, 0)
        raw_out = fake_out.getvalue()
        (out_len,) = struct.unpack("<I", raw_out[:4])
        resp = json.loads(raw_out[4 : 4 + out_len].decode("utf-8"))
        self.assertTrue(resp["ok"])
        self.assertEqual(resp["version"], host.VERSION)


if __name__ == "__main__":
    unittest.main()
