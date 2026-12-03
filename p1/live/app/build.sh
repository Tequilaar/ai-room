#!/bin/zsh -f
# Builds "AI Room.app" next to this script, in build/. The app carries its own copy of the room's code
# (Contents/Resources/live) and runs that, so editing the project, switching branches or half-finished work
# never changes what the app runs: run this script again to put new code into the app. The rooms themselves
# are kept in ~/Library/Application Support/AI Room/, not in the project or the app.
set -euo pipefail
here=${0:A:h}
live=${here:h}
app="$here/build/AI Room.app"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
xcrun swiftc -O -o "$app/Contents/MacOS/AIRoom" "$here/AIRoom.swift" -framework AppKit -framework WebKit -framework Speech -framework AVFoundation

# The room's code, without tests, notes, the app's own sources or any rooms.
code="$app/Contents/Resources/live"
mkdir -p "$code"
rsync -a --exclude='*.test.mjs' --exclude='state/' --exclude='app/' --exclude='README.md' --exclude='*.json' --exclude='*.command' \
  --exclude='web/browser-check.mjs' --exclude='web/desk-shots.mjs' --exclude='web/screenshot.mjs' --exclude='.DS_Store' "$live/" "$code/"
commit=$(git -C "$live" rev-parse --short HEAD 2>/dev/null || echo unknown)
[[ -z "$(git -C "$live" status --porcelain -- . 2>/dev/null)" ]] || commit="$commit+未提交的改动"
printf '{"source":%s,"commit":%s,"builtAt":"%s"}\n' "$(printf '%s' "$live" | /usr/bin/python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))')" \
  "$(printf '%s' "$commit" | /usr/bin/python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))')" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$code/build-info.json"
echo "代码：$commit"

xcrun swift "$here/icon.swift" "$work/icon.png"
mkdir "$work/AppIcon.iconset"
for size in 16 32 128 256 512; do
  sips -z $size $size "$work/icon.png" --out "$work/AppIcon.iconset/icon_${size}x${size}.png" >/dev/null
  sips -z $((size * 2)) $((size * 2)) "$work/icon.png" --out "$work/AppIcon.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$work/AppIcon.iconset" -o "$app/Contents/Resources/AppIcon.icns"

cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>local.airoom.app</string>
  <key>CFBundleName</key><string>AI Room</string>
  <key>CFBundleDisplayName</key><string>AI Room</string>
  <key>CFBundleExecutable</key><string>AIRoom</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>CFBundleURLTypes</key><array><dict>
    <key>CFBundleURLName</key><string>local.airoom.link</string>
    <key>CFBundleURLSchemes</key><array><string>airoom</string></array>
  </dict></array>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>NSMicrophoneUsageDescription</key><string>语音输入：把你说的话转成文字放进输入框。</string>
  <key>NSSpeechRecognitionUsageDescription</key><string>语音输入只用这台 Mac 本机的语音识别，声音不会传到服务器。</string>
  <key>AIRoomLiveFolder</key><string></string>
</dict></plist>
PLIST
plutil -replace AIRoomLiveFolder -string "$live" "$app/Contents/Info.plist"
# Signing. macOS remembers the microphone and speech-recognition permissions by the app's signature, and an
# ad hoc signature is different after every build, so the permissions would be asked for again each time.
# When this Mac has an "Apple Development" identity in the keychain (Xcode makes one for a signed-in Apple
# ID; it is free and only works on your own Macs), the build signs with it and the permissions stay.
# AIROOM_SIGN_IDENTITY=- forces ad hoc. For other people's Macs, set AIROOM_SIGN_IDENTITY to a
# "Developer ID Application: …" identity and AIROOM_NOTARY_PROFILE to a profile saved with
# `xcrun notarytool store-credentials`; the app is then signed with the hardened runtime, sent to Apple for
# notarization and stapled. That needs your own paid Apple developer account.
identity=${AIROOM_SIGN_IDENTITY:-}
if [[ -z "$identity" ]]; then
  identity=$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Apple Development: [^"]*\)".*/\1/p' | head -1)
  [[ -n "$identity" ]] || identity=-
fi
adhoc() { codesign --force --sign - "$app"; echo "签名：本机临时签名（每次构建后，麦克风和语音识别权限可能要重新允许）。" }
if [[ "$identity" == "-" ]]; then
  adhoc
elif [[ "$identity" == "Apple Development: "* ]]; then
  # Give up after a minute if the keychain asks a question nobody answers, and sign ad hoc instead.
  if perl -e 'alarm 60; exec @ARGV' codesign --force --sign "$identity" "$app" 2>"$work/sign.log"; then
    echo "签名：用这台 Mac 的 Apple Development 证书，重新构建后权限不用再允许。"
  else
    echo "用 Apple Development 证书签名没有成功（$(head -1 "$work/sign.log")），改用本机临时签名。" >&2
    adhoc
  fi
else
  # The hardened runtime needs the microphone entitlement for voice input.
  cat > "$work/entitlements.plist" <<'ENT'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>com.apple.security.device.audio-input</key><true/></dict></plist>
ENT
  codesign --force --options runtime --timestamp --entitlements "$work/entitlements.plist" --sign "$identity" "$app"
  if [[ -n "${AIROOM_NOTARY_PROFILE:-}" ]]; then
    ditto -c -k --keepParent "$app" "$work/AIRoom.zip"
    xcrun notarytool submit "$work/AIRoom.zip" --keychain-profile "$AIROOM_NOTARY_PROFILE" --wait
    xcrun stapler staple "$app"
  fi
fi
codesign --verify --strict "$app"
echo "$app"
# ./build.sh --install also puts a copy in ~/Applications, where Launchpad and Spotlight find it.
if [[ "${1:-}" == "--install" ]]; then
  mkdir -p "$HOME/Applications"
  rm -rf "$HOME/Applications/AI Room.app"
  cp -R "$app" "$HOME/Applications/AI Room.app"
  echo "$HOME/Applications/AI Room.app"
fi
