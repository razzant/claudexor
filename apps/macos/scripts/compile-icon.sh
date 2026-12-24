#!/usr/bin/env bash
#
# Compile an Icon Composer document into the files macOS reads from an app:
#   compile-icon.sh path/to/AppIcon.icon path/to/Claudexor.app/Contents/Resources
# Writes Assets.car (the layered icon: Light, Dark, Clear, Tinted) and AppIcon.icns
# (the flat fallback). actool ships only with full Xcode.
set -euo pipefail

ICON="$1"
RESOURCES="$2"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

/usr/bin/xcrun actool "$ICON" --compile "$WORK" --platform macosx \
  --minimum-deployment-target 26.0 --app-icon AppIcon \
  --output-partial-info-plist "$WORK/partial.plist" --errors --warnings >"$WORK/actool.log" 2>&1 \
  || { cat "$WORK/actool.log" >&2; exit 1; }
# actool can succeed and still write no icon, for example when the name does not match.
for file in Assets.car AppIcon.icns; do
  [ -s "$WORK/$file" ] || { cat "$WORK/actool.log" >&2; echo "ERROR: actool wrote no $file" >&2; exit 1; }
  /usr/bin/ditto "$WORK/$file" "$RESOURCES/$file"
done
