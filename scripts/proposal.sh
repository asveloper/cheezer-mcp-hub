#!/usr/bin/env bash
# Puts pull request $1 into the folder $2, as it would be merged into what is checked out here.
# It is a stranger's: its files are read there, and nothing of it is ever run.
set -euo pipefail
git fetch --quiet origin "refs/pull/$1/head"
proposed=$(git rev-parse FETCH_HEAD)
git -c core.symlinks=false worktree add --quiet --detach "$2" HEAD
if ! git -C "$2" -c core.symlinks=false -c user.name=check -c user.email=check@localhost merge --quiet --no-ff --no-edit "$proposed"; then
    echo "::error::Somebody else has changed the same lines meanwhile. Please bring your branch up to date."
    exit 1
fi
