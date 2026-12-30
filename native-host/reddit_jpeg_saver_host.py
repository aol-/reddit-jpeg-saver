#!/usr/bin/env python3
"""Chrome Native Messaging host for Reddit JPEG Saver.

Writes verified JPEG bytes directly into the user's XDG Pictures folder and
short videos (with audio preserved via lossless DASH/HLS muxing or yt-dlp)
directly into the user's XDG Videos folder without modifying Chrome's global
download directory or triggering conflicts with other extensions.
"""

import base64
import errno
import json
import os
import re
import secrets
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

VERSION = "1.4.0"
MAX_IMAGE_BYTES = 60 * 1024 * 1024
MAX_VIDEO_BYTES = 400 * 1024 * 1024
MAX_STEM_UTF8_BYTES = 200
USER_DIR_RE = re.compile(r'^\s*(XDG_[A-Z]+_DIR)\s*=\s*"([^"]+)"\s*$')
VREDDIT_DASH_VIDEO_ONLY_RE = re.compile(
    r"^/[^/]+/(?:DASH|CMAF)_(?!AUDIO)[A-Za-z0-9_.-]+(?:\.mp4)?$", re.IGNORECASE
)
IMGUR_VIDEO_PATH_RE = re.compile(
    r"^/([A-Za-z0-9]{5,12})(?:_d)?\.(?:gifv|gif|mp4|webm)$", re.IGNORECASE
)
WINDOWS_RESERVED_RE = re.compile(r"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?=\.|$)", re.IGNORECASE)
IMAGE_FTYP_BRANDS = {
    b"avif",
    b"avis",
    b"heic",
    b"heix",
    b"heim",
    b"heis",
    b"hevc",
    b"hevx",
    b"mif1",
    b"msf1",
}
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
)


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
    elif directory_kind == "videos":
        target = xdg.get("XDG_VIDEOS_DIR") or os.path.join(home, "Videos")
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


def _truncate_utf8_bytes(text, max_bytes):
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    out = []
    used = 0
    for ch in text:
        cb = len(ch.encode("utf-8"))
        if used + cb > max_bytes:
            break
        out.append(ch)
        used += cb
    return "".join(out)


def _strip_data_url_prefix(b64_data):
    if not isinstance(b64_data, str):
        return ""
    s = b64_data.strip()
    if s.startswith("data:") and ";base64," in s[:80]:
        return s.split(";base64,", 1)[1]
    return s


def sanitize_basename(
    raw_name,
    default_stem="reddit-image",
    default_ext=".jpg",
    allowed_exts=(".jpg", ".jpeg"),
):
    if not isinstance(raw_name, str):
        raw_name = ""
    base = os.path.basename(raw_name.replace("\\", "/")).strip()
    base = re.sub(r"[\x00-\x1f\x7f]", " ", base)
    base = re.sub(r'[*?<>:"/|\\]+', " - ", base)
    base = re.sub(r"\s+", " ", base).strip()
    base = base.lstrip(".").rstrip(" .")
    if not base or base in (".", ".."):
        base = f"{default_stem}{default_ext}"
    stem, ext = os.path.splitext(base)
    if ext.lower() not in allowed_exts:
        ext = default_ext
    stem = stem.strip(" .") or default_stem
    if WINDOWS_RESERVED_RE.match(stem):
        stem = WINDOWS_RESERVED_RE.sub(r"\1_", stem, count=1)
    stem = _truncate_utf8_bytes(stem, MAX_STEM_UTF8_BYTES).strip(" .") or default_stem
    if WINDOWS_RESERVED_RE.match(stem):
        stem = WINDOWS_RESERVED_RE.sub(r"\1_", stem, count=1)
    return stem, ext.lower()


def _atomic_copy_excl(src_tmp_path, dest_path):
    """Collision-safe exclusive-create fallback for filesystems that disallow hard links (EXDEV/EPERM/EOPNOTSUPP)."""
    fd = os.open(dest_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
    try:
        with os.fdopen(fd, "wb") as out_fh, open(src_tmp_path, "rb") as in_fh:
            shutil.copyfileobj(in_fh, out_fh, length=256 * 1024)
            out_fh.flush()
            os.fsync(out_fh.fileno())
    except Exception:
        try:
            os.unlink(dest_path)
        except OSError:
            pass
        raise
    try:
        os.unlink(src_tmp_path)
    except OSError:
        pass


def commit_unique_file(target_dir, stem, ext, src_tmp_path):
    os.makedirs(target_dir, exist_ok=True)
    os.chmod(src_tmp_path, 0o644)
    byte_length = os.path.getsize(src_tmp_path)
    safe_stem = _truncate_utf8_bytes(stem or "file", MAX_STEM_UTF8_BYTES).strip(" .") or "file"

    for idx in range(0, 10000):
        candidate = f"{safe_stem}{ext}" if idx == 0 else f"{safe_stem} ({idx}){ext}"
        dest_path = os.path.join(target_dir, candidate)
        try:
            os.link(src_tmp_path, dest_path)
            try:
                os.unlink(src_tmp_path)
            except OSError:
                pass
            return dest_path, candidate, byte_length
        except FileExistsError:
            continue
        except OSError as exc:
            if exc.errno in (errno.EPERM, errno.EXDEV, errno.EOPNOTSUPP):
                try:
                    _atomic_copy_excl(src_tmp_path, dest_path)
                    return dest_path, candidate, byte_length
                except FileExistsError:
                    continue
            raise

    # Extreme fallback when 10,000 sequential collisions exist
    for _ in range(32):
        candidate = f"{safe_stem} ({secrets.token_hex(4)}){ext}"
        dest_path = os.path.join(target_dir, candidate)
        try:
            os.link(src_tmp_path, dest_path)
            try:
                os.unlink(src_tmp_path)
            except OSError:
                pass
            return dest_path, candidate, byte_length
        except FileExistsError:
            continue
        except OSError as exc:
            if exc.errno in (errno.EPERM, errno.EXDEV, errno.EOPNOTSUPP):
                try:
                    _atomic_copy_excl(src_tmp_path, dest_path)
                    return dest_path, candidate, byte_length
                except FileExistsError:
                    continue
            raise
    raise RuntimeError("Could not find an available unique filename")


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
        dest_path, final_name, _ = commit_unique_file(target_dir, stem, ext, tmp_path)
        tmp_path = None
        return dest_path, final_name
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def detect_video_container(header_bytes):
    if not header_bytes or len(header_bytes) < 4:
        return None, None
    # WebM / Matroska EBML header
    if header_bytes[:4] == b"\x1a\x45\xdf\xa3":
        return "webm", ".webm"
    # ISO-BMFF / MP4 / QuickTime (excluding AVIF/HEIC still-image brands)
    if (
        len(header_bytes) >= 12
        and header_bytes[4:8] == b"ftyp"
        and header_bytes[8:12].lower() not in IMAGE_FTYP_BRANDS
    ):
        return "mp4", ".mp4"
    return None, None


def verify_video_file(file_path):
    try:
        size = os.path.getsize(file_path)
        if size < 128 or size > MAX_VIDEO_BYTES:
            return None, None
        with open(file_path, "rb") as fh:
            header = fh.read(32)
        return detect_video_container(header)
    except OSError:
        return None, None


def mp4_has_audio_track(file_path):
    ffprobe_bin = shutil.which("ffprobe")
    if ffprobe_bin:
        try:
            proc = subprocess.run(
                [
                    ffprobe_bin,
                    "-v",
                    "error",
                    "-select_streams",
                    "a",
                    "-show_entries",
                    "stream=codec_type",
                    "-of",
                    "csv=p=0",
                    file_path,
                ],
                capture_output=True,
                text=True,
                timeout=8,
                check=False,
            )
            if proc.returncode == 0:
                return "audio" in proc.stdout.lower()
        except Exception:
            pass

    # Fast fallback scan for MP4/WebM audio handler atoms when ffprobe is absent.
    try:
        size = os.path.getsize(file_path)
        with open(file_path, "rb") as fh:
            head = fh.read(min(size, 512 * 1024))
            tail = b""
            if size > 512 * 1024:
                fh.seek(max(0, size - 512 * 1024))
                tail = fh.read(512 * 1024)
        sample = head + tail
        return any(marker in sample for marker in (b"soun", b"mp4a", b"Opus", b"A_AAC", b"A_OPUS"))
    except OSError:
        return True


def is_http_url(url):
    if not isinstance(url, str):
        return False
    try:
        parsed = urllib.parse.urlparse(url.strip())
        return parsed.scheme in ("http", "https") and bool(parsed.netloc)
    except Exception:
        return False


def rewrite_imgur_video_url(url):
    if not is_http_url(url):
        return ""
    parsed = urllib.parse.urlparse(url.strip())
    host = (parsed.hostname or "").lower()
    if host not in ("imgur.com", "www.imgur.com", "i.imgur.com", "m.imgur.com"):
        return ""
    m = IMGUR_VIDEO_PATH_RE.match(parsed.path or "")
    if not m:
        return ""
    return f"https://i.imgur.com/{m.group(1)}.mp4"


def is_vreddit_dash_video_only(url):
    if not is_http_url(url):
        return False
    parsed = urllib.parse.urlparse(url.strip())
    if parsed.hostname and parsed.hostname.lower() == "v.redd.it":
        return bool(VREDDIT_DASH_VIDEO_ONLY_RE.match(parsed.path or ""))
    return False


def download_url_to_file(url, dest_path, max_bytes=MAX_VIDEO_BYTES, referer="", timeout=25):
    if not is_http_url(url):
        return False, "Invalid URL scheme"

    attempts = [False]
    if referer and is_http_url(referer):
        attempts.append(True)

    last_err = "Download failed"
    for with_referer in attempts:
        headers = {"User-Agent": USER_AGENT, "Accept": "*/*"}
        if with_referer:
            parsed_ref = urllib.parse.urlparse(referer)
            headers["Referer"] = f"{parsed_ref.scheme}://{parsed_ref.netloc}/"
        req = urllib.request.Request(url.strip(), headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                total = 0
                with open(dest_path, "wb") as out:
                    while True:
                        chunk = resp.read(256 * 1024)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > max_bytes:
                            raise ValueError(f"Video exceeds max size ({max_bytes} bytes)")
                        out.write(chunk)
            if total > 0:
                return True, None
            last_err = "Empty HTTP response"
        except urllib.error.HTTPError as exc:
            last_err = f"HTTP {exc.code}"
            code = exc.code
            exc.close()
            if code not in (401, 403, 406):
                break
        except Exception as exc:
            last_err = str(exc)
            break
    if os.path.exists(dest_path):
        try:
            os.unlink(dest_path)
        except OSError:
            pass
    return False, last_err


def _strip_ns(tag):
    return tag.split("}", 1)[1] if "}" in tag else tag


def _safe_int(val, default=0):
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


def parse_vreddit_mpd(xml_bytes, base_url):
    root = ET.fromstring(xml_bytes)
    video_cands = []
    audio_cands = []

    for elem in root.iter():
        if _strip_ns(elem.tag) != "AdaptationSet":
            continue
        set_content_type = (elem.attrib.get("contentType") or "").lower()
        set_mime = (elem.attrib.get("mimeType") or "").lower()
        set_codecs = (elem.attrib.get("codecs") or "").lower()

        for child in elem:
            if _strip_ns(child.tag) != "Representation":
                continue
            rep_mime = (child.attrib.get("mimeType") or set_mime).lower()
            rep_codecs = (child.attrib.get("codecs") or set_codecs).lower()
            base_url_text = ""
            has_audio_cfg = False
            for sub in child:
                sub_tag = _strip_ns(sub.tag)
                if sub_tag == "BaseURL" and sub.text:
                    base_url_text = sub.text.strip()
                elif sub_tag == "AudioChannelConfiguration":
                    has_audio_cfg = True
            if not base_url_text:
                continue

            full_url = urllib.parse.urljoin(base_url, base_url_text)
            if not is_http_url(full_url):
                continue

            bw = _safe_int(child.attrib.get("bandwidth"), 0)
            width = _safe_int(child.attrib.get("width"), 0)
            height = _safe_int(child.attrib.get("height"), 0)

            has_video_codec = any(
                tok in rep_codecs
                for tok in ("avc1", "avc3", "hev1", "hvc1", "vp09", "vp9", "av01", "mp4v")
            )
            has_audio_codec = any(
                tok in rep_codecs
                for tok in ("mp4a", "opus", "ac-3", "ec-3", "vorbis")
            )
            is_explicit_video = (
                (set_content_type == "video" and not rep_mime.startswith("audio/"))
                or rep_mime.startswith("video/")
                or has_video_codec
                or width > 0
                or height > 0
            )
            is_audio = (
                not is_explicit_video
                and (
                    set_content_type == "audio"
                    or rep_mime.startswith("audio/")
                    or has_audio_cfg
                    or "audio" in base_url_text.lower()
                    or has_audio_codec
                )
            )
            is_video = (
                not is_audio
                and (
                    is_explicit_video
                    or base_url_text.lower().startswith(("dash_", "cmaf_"))
                )
            )
            if is_audio:
                audio_cands.append((bw, full_url))
            elif is_video:
                video_cands.append((width * height, bw, full_url))

    video_cands.sort(reverse=True)
    audio_cands.sort(reverse=True)
    best_video = video_cands[0][2] if video_cands else None
    best_audio = audio_cands[0][1] if audio_cands else None
    return best_video, best_audio


def mux_dash_streams(mpd_url, work_dir, fallback_hls=None, audio_probes=()):
    ffmpeg_bin = shutil.which("ffmpeg")
    mpd_path = os.path.join(work_dir, "playlist.mpd")
    ok, _ = download_url_to_file(mpd_url, mpd_path, max_bytes=2 * 1024 * 1024, timeout=15)

    if ok:
        try:
            with open(mpd_path, "rb") as fh:
                xml_bytes = fh.read()
            base_url = mpd_url.rsplit("/", 1)[0] + "/"
            video_url, audio_url = parse_vreddit_mpd(xml_bytes, base_url)
            if video_url:
                vid_path = os.path.join(work_dir, "dash_video.mp4")
                v_ok, _ = download_url_to_file(video_url, vid_path, timeout=30)
                v_fmt, v_ext = verify_video_file(vid_path) if v_ok else (None, None)
                if v_fmt:
                    aud_path = os.path.join(work_dir, "dash_audio.m4a")
                    a_ok = False
                    if audio_url:
                        a_ok, _ = download_url_to_file(audio_url, aud_path, timeout=20)
                    else:
                        for probe_name in audio_probes:
                            probe_url = urllib.parse.urljoin(base_url, probe_name)
                            p_ok, _ = download_url_to_file(probe_url, aud_path, timeout=10)
                            if p_ok and os.path.getsize(aud_path) > 256:
                                a_ok = True
                                break

                    if a_ok and ffmpeg_bin:
                        muxed_path = os.path.join(work_dir, "dash_muxed.mp4")
                        proc = subprocess.run(
                            [
                                ffmpeg_bin,
                                "-y",
                                "-loglevel",
                                "error",
                                "-i",
                                vid_path,
                                "-i",
                                aud_path,
                                "-c",
                                "copy",
                                "-movflags",
                                "+faststart",
                                muxed_path,
                            ],
                            capture_output=True,
                            timeout=60,
                            check=False,
                        )
                        if proc.returncode == 0:
                            m_fmt, m_ext = verify_video_file(muxed_path)
                            if m_fmt:
                                return muxed_path, m_fmt, m_ext

                    # Silent clip or ffmpeg unavailable: return verified video track directly.
                    return vid_path, v_fmt, v_ext
        except Exception:
            pass

    if fallback_hls and ffmpeg_bin:
        return download_stream_via_ffmpeg(fallback_hls, work_dir)
    return None, None, None


def download_vreddit_muxed(v_id, work_dir):
    if not isinstance(v_id, str) or not re.match(r"^[A-Za-z0-9_-]{6,32}$", v_id):
        return None, None, None
    return mux_dash_streams(
        f"https://v.redd.it/{v_id}/DASHPlaylist.mpd",
        work_dir,
        fallback_hls=f"https://v.redd.it/{v_id}/HLSPlaylist.m3u8",
        audio_probes=(
            "CMAF_AUDIO_128.mp4",
            "CMAF_AUDIO_64.mp4",
            "DASH_AUDIO_128.mp4",
            "DASH_AUDIO_64.mp4",
            "DASH_audio.mp4",
            "audio",
        ),
    )


def download_stream_via_ffmpeg(stream_url, work_dir):
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin or not is_http_url(stream_url):
        return None, None, None

    out_path = os.path.join(work_dir, "stream_out.mp4")
    base_cmd = [
        ffmpeg_bin,
        "-y",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "http,https,tcp,tls,crypto,data",
        "-i",
        stream_url.strip(),
        "-c",
        "copy",
        "-movflags",
        "+faststart",
    ]
    for extra in ([], ["-bsf:a", "aac_adtstoasc"]):
        try:
            proc = subprocess.run(
                base_cmd + extra + [out_path],
                capture_output=True,
                timeout=90,
                check=False,
            )
            if proc.returncode == 0:
                fmt, ext = verify_video_file(out_path)
                if fmt:
                    return out_path, fmt, ext
        except Exception:
            pass
    return None, None, None


def download_via_ytdlp(page_url, work_dir):
    ytdlp_bin = shutil.which("yt-dlp")
    if not ytdlp_bin or not is_http_url(page_url):
        return None, None, None

    out_tpl = os.path.join(work_dir, "ytdlp_out.%(ext)s")
    cmd = [
        ytdlp_bin,
        "--no-playlist",
        "--no-warnings",
        "--no-progress",
        "--max-filesize",
        "400M",
        "-S",
        "res:1080,ext:mp4:m4a,vcodec:h264",
        "--merge-output-format",
        "mp4",
        "-o",
        out_tpl,
        "--",
        page_url.strip(),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120, check=False)
        if proc.returncode != 0:
            return None, None, None
    except Exception:
        return None, None, None

    candidates = []
    for entry in os.listdir(work_dir):
        if not entry.startswith("ytdlp_out.") or entry.endswith(".part"):
            continue
        full = os.path.join(work_dir, entry)
        if os.path.isfile(full):
            candidates.append((os.path.getsize(full), full))
    candidates.sort(reverse=True)
    if not candidates:
        return None, None, None

    best_path = candidates[0][1]
    fmt, ext = verify_video_file(best_path)
    if fmt:
        return best_path, fmt, ext

    # Remux Matroska (.mkv) to MP4 if yt-dlp merged incompatible codecs into mkv.
    ffmpeg_bin = shutil.which("ffmpeg")
    if ffmpeg_bin and best_path.lower().endswith(".mkv"):
        remux_path = os.path.join(work_dir, "ytdlp_remux.mp4")
        try:
            proc = subprocess.run(
                [
                    ffmpeg_bin,
                    "-y",
                    "-loglevel",
                    "error",
                    "-i",
                    best_path,
                    "-c",
                    "copy",
                    "-movflags",
                    "+faststart",
                    remux_path,
                ],
                capture_output=True,
                timeout=60,
                check=False,
            )
            if proc.returncode == 0:
                r_fmt, r_ext = verify_video_file(remux_path)
                if r_fmt:
                    return remux_path, r_fmt, r_ext
        except Exception:
            pass
    return None, None, None


def handle_save_video(msg):
    directory_kind = msg.get("directory", "videos")
    if directory_kind not in ("videos", "downloads"):
        directory_kind = "videos"

    target_dir = resolve_target_dir(directory_kind)
    os.makedirs(target_dir, exist_ok=True)
    stem, default_ext = sanitize_basename(
        msg.get("filename", "reddit-video.mp4"),
        default_stem="reddit-video",
        default_ext=".mp4",
        allowed_exts=(".mp4", ".webm", ".mov", ".m4v"),
    )

    b64_data = msg.get("base64Data")
    direct_urls = msg.get("directUrls") or []
    if not isinstance(direct_urls, list):
        direct_urls = []
    v_reddit_id = msg.get("vRedditId") or ""
    stream_url = msg.get("streamUrl") or ""
    page_url = msg.get("pageUrl") or ""

    chosen_path = None
    chosen_fmt = None
    chosen_ext = default_ext
    errors = []

    with tempfile.TemporaryDirectory(prefix=".rjs-vid-", dir=target_dir) as work_dir:
        # Tier 1: Inline base64 video payload
        if isinstance(b64_data, str) and b64_data:
            try:
                raw_bytes = base64.b64decode(_strip_data_url_prefix(b64_data), validate=True)
                if 128 <= len(raw_bytes) <= MAX_VIDEO_BYTES:
                    fmt, ext = detect_video_container(raw_bytes[:32])
                    if fmt:
                        tmp_b64 = os.path.join(work_dir, f"inline{ext}")
                        with open(tmp_b64, "wb") as fh:
                            fh.write(raw_bytes)
                        chosen_path, chosen_fmt, chosen_ext = tmp_b64, fmt, ext
                    else:
                        errors.append("Inline video had unrecognized container magic bytes")
            except Exception as exc:
                errors.append(f"Invalid base64 video data: {exc}")

        # Tier 2: Direct pre-muxed video URLs (packaged-media.redd.it, preview.redd.it mp4, Imgur, <video src>)
        if not chosen_path:
            normalized_direct = []
            seen_direct = set()
            for raw_url in direct_urls:
                if not isinstance(raw_url, str):
                    continue
                cand = rewrite_imgur_video_url(raw_url) or raw_url.strip()
                if not is_http_url(cand) or is_vreddit_dash_video_only(cand):
                    continue
                if urllib.parse.urlparse(cand).path.lower().endswith(".gifv"):
                    continue
                if cand not in seen_direct:
                    seen_direct.add(cand)
                    normalized_direct.append(cand)

            for idx, url in enumerate(normalized_direct):
                direct_path = os.path.join(work_dir, f"direct_{idx}.bin")
                ok, err = download_url_to_file(url, direct_path, referer=page_url, timeout=25)
                if not ok:
                    errors.append(f"Direct fetch failed ({err})")
                    continue
                fmt, ext = verify_video_file(direct_path)
                if fmt:
                    chosen_path, chosen_fmt, chosen_ext = direct_path, fmt, ext
                    break
                errors.append("Direct URL response was not a valid MP4/WebM video")

            # If a direct Reddit MP4 has no audio track and vRedditId is available,
            # verify whether v.redd.it has a separate audio track to mux losslessly.
            if chosen_path and v_reddit_id and not mp4_has_audio_track(chosen_path):
                mux_path, mux_fmt, mux_ext = download_vreddit_muxed(v_reddit_id, work_dir)
                if mux_path and mp4_has_audio_track(mux_path):
                    chosen_path, chosen_fmt, chosen_ext = mux_path, mux_fmt, mux_ext

        # Tier 3: Lossless v.redd.it DASH/HLS audio+video muxer
        if not chosen_path and v_reddit_id:
            mux_path, mux_fmt, mux_ext = download_vreddit_muxed(v_reddit_id, work_dir)
            if mux_path:
                chosen_path, chosen_fmt, chosen_ext = mux_path, mux_fmt, mux_ext
            else:
                errors.append(f"v.redd.it mux failed for {v_reddit_id}")

        # Tier 4: Generic HLS (.m3u8) / DASH (.mpd) stream via ffmpeg
        if not chosen_path and stream_url:
            st_path, st_fmt, st_ext = download_stream_via_ffmpeg(stream_url, work_dir)
            if st_path:
                chosen_path, chosen_fmt, chosen_ext = st_path, st_fmt, st_ext
            else:
                errors.append("HLS/DASH stream remux failed")

        # Tier 5: Universal short-video fallback via yt-dlp (Shorts, Reels, TikTok, Vimeo, Redgifs, X, Reddit)
        if not chosen_path and page_url:
            yt_path, yt_fmt, yt_ext = download_via_ytdlp(page_url, work_dir)
            if yt_path:
                chosen_path, chosen_fmt, chosen_ext = yt_path, yt_fmt, yt_ext
            else:
                errors.append("yt-dlp could not extract a short video from this URL")

        if not chosen_path or not chosen_fmt:
            detail = "; ".join(errors[:3]) if errors else "No downloadable video source found"
            return {"ok": False, "error": detail}

        dest_path, final_name, byte_length = commit_unique_file(
            target_dir, stem, chosen_ext or default_ext, chosen_path
        )
        return {
            "ok": True,
            "savedPath": dest_path,
            "directory": target_dir,
            "displayDir": format_display_dir(target_dir),
            "filename": final_name,
            "byteLength": byte_length,
            "mediaKind": "video",
            "videoFormat": chosen_fmt,
        }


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
        videos_dir = resolve_target_dir("videos")
        downloads_dir = resolve_target_dir("downloads")
        return {
            "ok": True,
            "version": VERSION,
            "picturesDir": pictures_dir,
            "picturesDisplayDir": format_display_dir(pictures_dir),
            "videosDir": videos_dir,
            "videosDisplayDir": format_display_dir(videos_dir),
            "downloadsDir": downloads_dir,
        }

    if action == "save_jpeg":
        b64_data = msg.get("base64Data")
        if not isinstance(b64_data, str) or not b64_data:
            return {"ok": False, "error": "Missing base64Data"}
        try:
            raw_bytes = base64.b64decode(_strip_data_url_prefix(b64_data), validate=True)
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
            "mediaKind": "image",
        }

    if action == "save_video":
        return handle_save_video(msg)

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
