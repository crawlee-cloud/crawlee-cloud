#!/usr/bin/env bash
# Publish the package in the current directory with provenance, unless this
# version is already on npm, so a re-run of a partly published release tag
# goes on to the packages that are still missing.
#
#   --skip-if-unpublished   if the package has never been published, warn and
#                           skip (npm's trusted-publisher setting only exists
#                           once the package does; see the package README).
#
# Only a confirmed E404 counts as "not on npm". Any other lookup failure
# (network, registry outage) fails the step instead of skipping a publish.
set -euo pipefail

NAME=$(node -p "require('./package.json').name")
VERSION=$(node -p "require('./package.json').version")

# Prints `found` or `missing`; returns 1 on any other failure.
lookup() {
  local out
  if out=$(npm view "$1" version 2>&1); then
    if [ -n "$out" ]; then
      echo found
      return 0
    fi
    # A success with nothing in it confirms nothing: don't read it as absent.
    echo "::error::npm lookup of $1 returned no version and no error" >&2
    return 1
  fi
  if grep -q 'E404' <<<"$out"; then
    echo missing
    return 0
  fi
  echo "::error::npm lookup of $1 failed (not a 404): $out" >&2
  return 1
}

# Assign before testing: `set -e` ignores a failed substitution inside `[ ]`.
VERSION_STATE=$(lookup "$NAME@$VERSION")
if [ "$VERSION_STATE" = found ]; then
  echo "$NAME@$VERSION is already on npm; skipping."
  exit 0
fi

if [ "${1:-}" = "--skip-if-unpublished" ]; then
  PACKAGE_STATE=$(lookup "$NAME")
fi
if [ "${PACKAGE_STATE:-}" = missing ]; then
  echo "::warning::$NAME is not on npm yet. Publish the first version by hand and configure trusted publishing (packages/$(basename "$PWD")/README.md); skipping."
  exit 0
fi

npm publish --provenance --access public
