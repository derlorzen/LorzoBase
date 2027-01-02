#!/usr/bin/env bash
# Maintainer command. Use npm login with publish rights for @lorzobase first.
set -euo pipefail
version=$(node -p "require('./package.json').version")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$(git describe --exact-match --tags HEAD)" == "v$version" ]]
[[ -z "$(git status --porcelain)" ]]
pnpm demo:build
node --import tsx scripts/clubs.ts --check
for name in sdk react; do
  file="dist/clients/lorzobase-$name-$version.tgz"
  npm publish "$file" --access public --dry-run
  if [[ "${1:-}" == "--publish" ]]; then
    npm publish "$file" --access public
    npm view "@lorzobase/$name@$version" version
  fi
done
