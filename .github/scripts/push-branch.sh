#!/usr/bin/env bash
# Publish a freshly built update branch. The checkout keeps no credentials on
# disk, so the token is passed for this one command only. A branch left from
# an earlier run is never deleted: deleting a PR's head branch closes the PR.
# Instead the rebuilt tree is committed on top of the remote tip, so the push
# is a fast-forward and any open pull request stays open and updates.
set -euo pipefail
branch="$1"
auth="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
if git ls-remote --exit-code --heads origin "$branch" > /dev/null; then
  git -c "http.extraheader=$auth" fetch origin "$branch"
  remote_tip="$(git rev-parse FETCH_HEAD)"
  tree="$(git rev-parse 'HEAD^{tree}')"
  if [ "$(git rev-parse "$remote_tip^{tree}")" = "$tree" ]; then
    exit 0
  fi
  rebuilt="$(git commit-tree "$tree" -p "$remote_tip" -m "$(git log -1 --format=%B HEAD)")"
  git -c "http.extraheader=$auth" push origin "$rebuilt:refs/heads/$branch"
else
  git -c "http.extraheader=$auth" push origin "$branch"
fi
