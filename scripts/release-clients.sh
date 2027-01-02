#!/usr/bin/env bash
# Maintainer command. Use npm login with publish rights for @lorzobase first.
set -euo pipefail
version=$(node -p "require('./package.json').version")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[1-9][0-9]*)?$ ]]
tag=latest
if [[ "$version" == *-rc.* ]]; then tag=next; fi
[[ "$(git describe --exact-match --tags HEAD)" == "v$version" ]]
[[ -z "$(git status --porcelain)" ]]
pnpm demo:build
node --import tsx scripts/clubs.ts --check
for name in sdk react; do
  file="dist/clients/lorzobase-$name-$version.tgz"
  npm publish "$file" --access public --tag "$tag" --dry-run
  if [[ "${1:-}" == "--publish" ]]; then
    npm publish "$file" --access public --tag "$tag"
    npm view "@lorzobase/$name@$version" version
  fi
done
