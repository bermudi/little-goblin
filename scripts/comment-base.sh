#!/usr/bin/env bash
set -euo pipefail

default_ref="refs/remotes/origin/${DEFAULT_BRANCH:?DEFAULT_BRANCH is required}"
base="${COMMENT_BASE:-}"

if [[ ${GITHUB_EVENT_NAME:-} == push ]]; then
	if [[ ${GITHUB_REF_NAME:-} != "$DEFAULT_BRANCH" ]] ||
		! git merge-base --is-ancestor "$base" HEAD 2>/dev/null; then
		base="$(git merge-base HEAD "$default_ref")"
	fi
fi
printf '%s\n' "$base"
