#!/usr/bin/env bash
set -euo pipefail

VERSION="$(node -p "require('./package.json').version")"
TAG="v${VERSION}"
mkdir -p dist
APK="dist/LanChat-Android-debug-${VERSION}.apk"
CHECKSUM="dist/LanChat-Android-${VERSION}-SHA256.txt"
NOTES="release-notes-${TAG}.md"

cp android/app/build/outputs/apk/debug/app-debug.apk "$APK"
HASH="$(sha256sum "$APK" | cut -d' ' -f1)"
printf '%s  %s\n' "$HASH" "$(basename "$APK")" > "$CHECKSUM"
cat "$CHECKSUM"

for attempt in 1 2 3; do
  if gh release view "$TAG" --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then
    if gh release upload "$TAG" "$APK" "$CHECKSUM" --repo "$GITHUB_REPOSITORY" --clobber; then
      exit 0
    fi
  else
    if gh release create "$TAG" "$APK" "$CHECKSUM" \
      --repo "$GITHUB_REPOSITORY" \
      --title "LanChat ${TAG}（Windows 空格路径修复预发布）" \
      --notes-file "$NOTES" \
      --prerelease; then
      exit 0
    fi
  fi
  sleep 10
done

echo "Failed to create or update GitHub release $TAG after 3 attempts." >&2
exit 1
