#!/usr/bin/env bash
# Publish a freshly built update branch with a plain push. The checkout keeps no
# credentials on disk, so the token is passed for this one command only. A
# branch left from an earlier run is deleted first because the update branches
# are rebuilt from main on every run and a plain push cannot replace them.
set -euo pipefail
branch="$1"
auth="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
if git ls-remote --exit-code --heads origin "$branch" > /dev/null; then
  git -c "http.extraheader=$auth" push origin --delete "$branch"
fi
git -c "http.extraheader=$auth" push origin "$branch"
