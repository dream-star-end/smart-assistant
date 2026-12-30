#!/bin/bash
# Run in apps/desktop, only on the protected signing runner.
set -euo pipefail
: "${CSC_LINK:?}" "${CSC_KEY_PASSWORD:?}" "${APPLE_API_KEY_P8:?}" "${APPLE_API_KEY_ID:?}" "${APPLE_API_ISSUER:?}" "${APPLE_TEAM_ID:?}"
[[ "$APPLE_TEAM_ID" =~ ^[A-Z0-9]{10}$ && "$APPLE_API_KEY_ID" =~ ^[A-Z0-9]+$ ]] || exit 1
umask 077
private="$(mktemp -d "$RUNNER_TEMP/clarvy-sign.XXXXXXXX")"
export APPLE_API_KEY="$private/AuthKey_${APPLE_API_KEY_ID}.p8"
trap 'rm -f "$APPLE_API_KEY"; if [[ -n "${mount:-}" ]]; then hdiutil detach "$mount" >/dev/null || true; fi' EXIT
printf '%s' "$APPLE_API_KEY_P8" | /usr/bin/base64 -D > "$APPLE_API_KEY"
unset APPLE_API_KEY_P8
umask 022

# electron-builder notarizes the app before creating the ZIP and signed DMG.
./node_modules/.bin/electron-builder --config scripts/electron-signing.yml --mac dmg zip --arm64 --x64 --publish never
unset CSC_LINK CSC_KEY_PASSWORD
node scripts/verify-installers.mjs mac
version="$(node -p 'require("./package.json").version')"
verify_identity() {
  codesign --verify --strict --verbose=2 "$1"
  local details
  details="$(codesign --display --verbose=4 "$1" 2>&1)"
  grep -Fxq "TeamIdentifier=$APPLE_TEAM_ID" <<< "$details"
  grep -q '^Authority=Developer ID Application:' <<< "$details"
  xcrun stapler validate "$1"
}
verify_app() {
  verify_identity "$1"
  codesign --verify --strict --deep "$1"
  spctl --assess --type execute "$1"
  [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$1/Contents/Info.plist")" == chat.claudeai.clarvy ]]
  [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$1/Contents/Info.plist")" == "$version" ]]
  lipo -verify_arch "$2" "$1/Contents/MacOS/Clarvy"
}
cd release
for arch in arm64 x64; do
  dmg="Clarvy-$version-$arch.dmg"
  xcrun notarytool submit "$dmg" --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" \
    --issuer "$APPLE_API_ISSUER" --wait --output-format json | jq -e '.status == "Accepted"' >/dev/null
  xcrun stapler staple "$dmg"
  verify_identity "$dmg"
  spctl --assess --type open --context context:primary-signature "$dmg"
  cpu="$arch"
  if [[ "$arch" == x64 ]]; then cpu=x86_64; fi
  mount="$private/mount-$arch"
  mkdir "$mount"
  hdiutil attach "$dmg" -mountpoint "$mount" -readonly -nobrowse -noautoopen
  verify_app "$mount/Clarvy.app" "$cpu"
  hdiutil detach "$mount"
  mount=
  ditto -x -k "Clarvy-$version-$arch.zip" "$private/zip-$arch"
  verify_app "$private/zip-$arch/Clarvy.app" "$cpu"
  echo "$arch=$(shasum -a 256 "$dmg" | cut -d' ' -f1)" >> "$GITHUB_OUTPUT"
done
# A stapled DMG has different bytes from the initial build.
shasum -a 256 Clarvy-*.dmg Clarvy-*.zip > SHA256SUMS-mac.txt
