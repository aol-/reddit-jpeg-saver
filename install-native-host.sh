#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="$(realpath "${SCRIPT_DIR}/extension")"
HOST_SRC="${SCRIPT_DIR}/native-host/reddit_jpeg_saver_host.py"
BIN_DIR="${HOME}/.local/bin"
HOST_DST="${BIN_DIR}/reddit-jpeg-saver-host"
HOST_NAME="com.yuup.reddit_jpeg_saver"

if [ ! -f "${HOST_SRC}" ]; then
  echo "Error: Native host script not found at ${HOST_SRC}" >&2
  exit 1
fi

mkdir -p "${BIN_DIR}"
install -m 0755 "${HOST_SRC}" "${HOST_DST}"

# Compute Chrome's deterministic unpacked extension ID from the canonical extension/ path.
AUTO_EXT_ID="$(python3 -c '
import hashlib, sys
h = hashlib.sha256(sys.argv[1].encode("utf-8")).hexdigest()[:32]
print("".join(chr(ord("a") + int(c, 16)) for c in h))
' "${EXT_DIR}")"

ORIGINS_JSON="$(python3 -c '
import json, sys
ids = []
for raw in sys.argv[1:]:
    clean = raw.strip().lower()
    if clean and clean not in ids:
        ids.append(clean)
print(json.dumps([f"chrome-extension://{eid}/" for eid in ids], indent=2))
' "${AUTO_EXT_ID}" "$@")"

MANIFEST_CONTENT="$(cat <<EOF
{
  "name": "${HOST_NAME}",
  "description": "Direct ~/Pictures & ~/Videos saver host for Reddit JPEG Saver Chrome extension",
  "path": "${HOST_DST}",
  "type": "stdio",
  "allowed_origins": ${ORIGINS_JSON}
}
EOF
)"

TARGET_DIRS=()
if [ "$(uname -s)" = "Darwin" ]; then
  TARGET_DIRS+=(
    "${HOME}/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    "${HOME}/Library/Application Support/Chromium/NativeMessagingHosts"
    "${HOME}/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
else
  TARGET_DIRS+=(
    "${HOME}/.config/google-chrome/NativeMessagingHosts"
    "${HOME}/.config/chromium/NativeMessagingHosts"
    "${HOME}/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
fi

for dir in "${TARGET_DIRS[@]}"; do
  mkdir -p "${dir}"
  printf '%s\n' "${MANIFEST_CONTENT}" > "${dir}/${HOST_NAME}.json"
  echo "Installed native host manifest: ${dir}/${HOST_NAME}.json"
done

echo "Installed host binary: ${HOST_DST}"
echo "Authorized unpacked extension ID: ${AUTO_EXT_ID} (${EXT_DIR})"
