#!/bin/sh
# Cargo runner for macOS. Runs the Quay app binary from inside a small
# "Quay Dev.app" bundle next to it, signed with the local "Quay Development"
# identity (if present), so that:
# - macOS features that need an app bundle work in development
#   (notifications; later, activity tracking permissions);
# - Keychain "Always Allow" and privacy permissions survive rebuilds, because
#   the bundle id and signing identity stay the same.
# See scripts/macos-dev-cert.sh. Without that certificate the bundle is signed
# ad hoc. Other binaries, such as tests, run untouched.
bin="$1"
shift
if [ "$(basename "$bin")" != "quay-app" ]; then
  exec "$bin" "$@"
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
app="$(dirname "$bin")/Quay Dev.app"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources" || exec "$bin" "$@"

# A copy-on-write clone on APFS, so this is instant and takes no extra space.
rm -f "$contents/MacOS/quay-app"
cp -c "$bin" "$contents/MacOS/quay-app" 2>/dev/null || cp "$bin" "$contents/MacOS/quay-app" || exec "$bin" "$@"
cp "$root/src-tauri/icons/icon.icns" "$contents/Resources/icon.icns" 2>/dev/null

cat > "$contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>app.quay.desktop</string>
  <key>CFBundleName</key><string>Quay Dev</string>
  <key>CFBundleDisplayName</key><string>Quay Dev</string>
  <key>CFBundleExecutable</key><string>quay-app</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.0.0</string>
  <key>CFBundleVersion</key><string>0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

if security find-certificate -c "Quay Development" >/dev/null 2>&1; then
  codesign --force --sign "Quay Development" --identifier app.quay.desktop "$app" >/dev/null 2>&1 \
    || echo "quay: dev signing failed, running unsigned" >&2
else
  codesign --force --sign - --identifier app.quay.desktop "$app" >/dev/null 2>&1
fi
exec "$contents/MacOS/quay-app" "$@"
