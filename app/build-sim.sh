#!/bin/sh
# Builds the app for a simulator (default iPhone 17 Pro), then installs and opens it.
# Usage: ./build-sim.sh ["iPad Pro 13-inch (M5)"]
set -e
cd "$(dirname "$0")"
node copy-web.mjs
npx cap sync ios
DEVICE="${1:-iPhone 17 Pro}"
SIM=$(xcrun simctl list devices available | grep -m1 -F "$DEVICE (" | grep -oE "[0-9A-F-]{36}")
xcrun simctl boot "$SIM" 2>/dev/null || true
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Debug \
  -destination "id=$SIM" -derivedDataPath ios/App/build/dd -scmProvider system build 2>&1 | grep -E "error:|Fetching|Resolv|Downloading|BUILD|\*\*"
xcrun simctl install "$SIM" ios/App/build/dd/Build/Products/Debug-iphonesimulator/App.app
xcrun simctl launch "$SIM" io.github.marlonsteiner.memorychiess
echo "BUILD-SIM DONE"
