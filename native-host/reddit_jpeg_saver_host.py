#!/usr/bin/env python3
"""Chrome Native Messaging host for Reddit JPEG Saver.

Writes verified JPEG bytes directly into the user's XDG Pictures (or Downloads)
folder without modifying Chrome's global download directory or triggering
conflicts with other extensions' onDeterminingFilename listeners.
"""

import base64
import errno
import json
import os
import re
import struct
import sys
import tempfile

VERSION = "1.2.0"
MAX_IMAGE_BYTES = 60 * 1024 * 1024
USER_DIR_RE = re.compile(r'^\s*(XDG_[A-Z]+_DIR)\s*=\s*"([^"]+)"\s*$')


def parse_xdg_user_dirs():
    home = os.path.expanduser("~")
    result = {}
    cfg_path = os.path.join(home, ".config", "user-dirs.dirs")
    try:
        with open(cfg_path, "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                m = USER_DIR_RE.match(line)
                if not m:
                    continue
                key, val = m.group(1), m.group(2)
                val = val.replace("$HOME", home)
                result[key] = os.path.normpath(val)
    except OSError:
        pass
    return result


def resolve_target_dir(directory_kind="pictures"):
    home = os.path.expanduser("~")
    xdg = parse_xdg_user_dirs()
    if directory_kind == "downloads":
        target = xdg.get("XDG_DOWNLOAD_DIR") or os.path.join(home, "Downloads")
    else:
        target = xdg.get("XDG_PICTURES_DIR") or os.path.join(home, "Pictures")
    return os.path.normpath(target)


def format_display_dir(path):
    home = os.path.expanduser("~")
    if path == home:
        return "~"
    prefix = home + os.sep
    if path.startswith(prefix):
        return "~/" + path[len(prefix):]
    return path


def sanitize_basename(raw_name):
    if not isinstance(raw_name, str):
        raw_name = ""
    base = os.path.basename(raw_name.replace("\\", "/")).strip()
    base = re.sub(r"[\x00-\x1f\x7f]", " ", base)
    base = base.lstrip(".").rstrip(" .")
    if not base or base in (".", ".."):
        base = "reddit-image.jpg"
    stem, ext = os.path.splitext(base)
    if ext.lower() not in (".jpg", ".jpeg"):
        ext = ".jpg"
    stem = stem.strip(" .") or "reddit-image"
    return stem, ext


def write_unique_file(target_dir, stem, ext, raw_bytes):
    os.makedirs(target_dir, exist_ok=True)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=target_dir,
            prefix=".rjs-",
            suffix=".tmp",
            delete=False,
        ) as tf:
            tmp_path = tf.name
            tf.write(raw_bytes)
            tf.flush()
            os.fsync(tf.fileno())
        os.chmod(tmp_path, 0o644)

        for idx in range(0, 1000):
            candidate = f"{stem}{ext}" if idx == 0 else f"{stem} ({idx}){ext}"
            dest_path = os.path.join(target_dir, candidate)
            try:
                os.link(tmp_path, dest_path)
                os.unlink(tmp_path)
                tmp_path = None
                return dest_path, candidate
            except FileExistsError:
                continue
            except OSError as exc:
                if exc.errno in (errno.EPERM, errno.EXDEV, errno.EOPNOTSUPP):
                    if not os.path.exists(dest_path):
                        os.replace(tmp_path, dest_path)
                        tmp_path = None
                        return dest_path, candidate
                    continue
                raise
        raise RuntimeError("Could not find an available unique filename")
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def read_native_message():
    header = sys.stdin.buffer.read(4)
    if len(header) < 4:
        return None
    (msg_len,) = struct.unpack("<I", header)
    if msg_len == 0 or msg_len > 64 * 1024 * 1024:
        raise ValueError(f"Invalid message length: {msg_len}")
    chunks = []
    remaining = msg_len
    while remaining > 0:
        chunk = sys.stdin.buffer.read(remaining)
        if not chunk:
            raise EOFError("Unexpected EOF reading native message payload")
        chunks.append(chunk)
        remaining -= len(chunk)
    return json.loads(b"".join(chunks).decode("utf-8"))


def write_native_message(payload):
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def handle_message(msg):
    if not isinstance(msg, dict):
        return {"ok": False, "error": "Invalid JSON message"}

    action = msg.get("action")
    if action == "ping":
        pictures_dir = resolve_target_dir("pictures")
        downloads_dir = resolve_target_dir("downloads")
        return {
            "ok": True,
            "version": VERSION,
            "picturesDir": pictures_dir,
            "picturesDisplayDir": format_display_dir(pictures_dir),
            "downloadsDir": downloads_dir,
        }

    if action == "save_jpeg":
        b64_data = msg.get("base64Data")
        if not isinstance(b64_data, str) or not b64_data:
            return {"ok": False, "error": "Missing base64Data"}
        try:
            raw_bytes = base64.b64decode(b64_data, validate=True)
        except Exception as exc:
            return {"ok": False, "error": f"Invalid base64 image data: {exc}"}

        if len(raw_bytes) < 4 or len(raw_bytes) > MAX_IMAGE_BYTES:
            return {"ok": False, "error": f"Image size out of bounds ({len(raw_bytes)} bytes)"}

        # Strict JPEG SOI magic-byte validation prevents writing arbitrary non-JPEG files.
        if raw_bytes[:3] != b"\xff\xd8\xff":
            return {"ok": False, "error": "Rejected non-JPEG payload (invalid magic bytes)"}

        directory_kind = msg.get("directory", "pictures")
        if directory_kind not in ("pictures", "downloads"):
            directory_kind = "pictures"

        target_dir = resolve_target_dir(directory_kind)
        stem, ext = sanitize_basename(msg.get("filename", "reddit-image.jpg"))
        dest_path, final_name = write_unique_file(target_dir, stem, ext, raw_bytes)
        return {
            "ok": True,
            "savedPath": dest_path,
            "directory": target_dir,
            "displayDir": format_display_dir(target_dir),
            "filename": final_name,
            "byteLength": len(raw_bytes),
        }

    return {"ok": False, "error": f"Unknown action: {action}"}


def main():
    try:
        msg = read_native_message()
        if msg is None:
            return 0
        resp = handle_message(msg)
        write_native_message(resp)
        return 0
    except Exception as exc:
        try:
            write_native_message({"ok": False, "error": str(exc)})
        except Exception:
            pass
        return 1


if __name__ == "__main__":
    sys.exit(main())
