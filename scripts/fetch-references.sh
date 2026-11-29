#!/usr/bin/env bash
# Clone (or update) the reference repositories listed in scripts/references.tsv
# into reference/. They are read-only study material and are git-ignored.
# Usage: scripts/fetch-references.sh [group ...]   (groups: doc user extra)
set -u
root="$(cd "$(dirname "$0")/.." && pwd)"
list="$root/scripts/references.tsv"
dest="$root/reference"
manifest="$dest/MANIFEST.tsv"
mkdir -p "$dest"
want=" $* "
fail=0
tmp="$(mktemp)"
printf 'repo\tdir\tcommit\tcommit_date\tgroup\n' > "$tmp"
while IFS=$'\t' read -r repo dir group why; do
  case "$repo" in ''|'#'*) continue ;; esac
  if [ "$#" -gt 0 ] && [ "${want#* $group }" = "$want" ]; then continue; fi
  target="$dest/$dir"
  if [ -d "$target/.git" ]; then
    echo "== $repo: present"
  else
    echo "== $repo: cloning"
    if ! git clone --quiet --depth 1 "https://github.com/$repo.git" "$target"; then
      echo "!! $repo: clone failed" >&2
      fail=1
      continue
    fi
  fi
  printf '%s\t%s\t%s\t%s\t%s\n' "$repo" "$dir" \
    "$(git -C "$target" rev-parse --short=10 HEAD)" \
    "$(git -C "$target" log -1 --format=%cs)" "$group" >> "$tmp"
done < "$list"
if [ "$#" -eq 0 ]; then mv "$tmp" "$manifest"; else cat "$tmp"; rm -f "$tmp"; fi
exit "$fail"
