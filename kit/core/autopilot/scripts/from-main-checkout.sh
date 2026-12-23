#!/bin/bash
# from-main-checkout.sh <release command...>: run a product's release command in its clean main checkout at origin/main.
#
# For `autopilot.jobs.<id>.deploy.run` in kit.config.ts:
#   deploy: { run: "bash kit/core/autopilot/scripts/from-main-checkout.sh bun run deploy:prod" }
# The runner calls the deploy command inside the run's worktree, whose HEAD is the PR branch, not the squash-merged
# origin/main that a production release must ship. This script, instead of a per-product wrapper:
#   1. finds the main checkout: $KIT_MAIN_CHECKOUT, else the worktree that has <branch> checked out, else $KIT_REPO_DIR
#      (the runner checkout), else the directory of the shared git dir;
#   2. takes the release lock ($KIT_RELEASE_LOCK, default <git common dir>/release.lock; waits $KIT_RELEASE_LOCK_WAIT_S,
#      default 3600) so two releases of one checkout never overlap (the runner's own product lock is separate);
#   3. refuses (exit 3) a checkout that is not on <branch> or has uncommitted changes to tracked files;
#   4. fetches origin, fast-forwards to origin/<branch>, and refuses (exit 4) when $KIT_COMMIT (the run's merge commit,
#      set by the runner) is not on it;
#   5. runs `bun install --frozen-lockfile` (pinned @kit copies dropped first) when bun.lock, a package.json or .kit/pin
#      moved, or a pinned @kit copy differs from .kit/pin (kit-runner-sync may have moved HEAD and the pin before);
#   6. exports KIT_RELEASE_FROM = what is live: $KIT_LAST_DEPLOYED (the last released commit from the runner ledger /
#      `kit release` journal) when it is on HEAD, else the older of the checkout's commit before the fast-forward and
#      $KIT_COMMIT's parent (an earlier run may have fast-forwarded the checkout and shipped nothing: diffing from there
#      deploys nothing); then execs the command there. Its exit code is the result.
# Under `kit release` ($KIT_RESULT set) every refusal above exits 4 with an `unchanged` result (release-contract rule 7).
# Env: KIT_COMMIT (required), KIT_MAIN_BRANCH (default main), HEAVY (optional command prefix for installs and the command,
# e.g. `heavy build`).
set -euo pipefail
[ $# -gt 0 ] || { echo "usage: from-main-checkout.sh <release command...>" >&2; exit 2; }
: "${KIT_COMMIT:?KIT_COMMIT not set (the autopilot runner sets it to the merge commit of the run)}"
BRANCH="${KIT_MAIN_BRANCH:-main}"
say() { echo "from-main-checkout: $*" >&2; }
# refuse <exit> <why>: nothing was released. Under `kit release` ($KIT_RESULT set) that is the contract's exit 4 with
# the evidence (`unchanged`, no target touched); outside it the old exit code stays.
refuse() {
  say "$2"
  if [ -n "${KIT_RESULT:-}" ]; then
    printf '{"state":"unchanged","targets":[],"note":"from-main-checkout refused: %s"}\n' "$(printf '%s' "$2" | tr -d '"\\' | cut -c1-200)" >"$KIT_RESULT"
    exit 4
  fi
  exit "$1"
}

# Bun names a pinned @kit copy (node_modules/.bun/@kit+<n>@file+.kit+pin+...) by a hash that stays the same when
# .kit/pin moves, so an install keeps the old revision's copy, and a recopy writes over files without truncating them (a
# shorter file keeps the old tail). Stale = a copy that differs from the pin it links to.
pinned_stale() {
  [ -L .kit/pin ] && [ -d node_modules/.bun ] && [ ! -L node_modules ] && [ ! -L node_modules/.bun ] || return 1
  local d n
  for d in node_modules/.bun/@kit+*@file+.kit+pin+packages+@kit+*; do
    [ -d "$d" ] || continue
    n="${d#node_modules/.bun/@kit+}"; n="${n%%@*}"
    [ -d ".kit/pin/packages/@kit/$n" ] || continue
    diff -rq -x node_modules "$d/node_modules/@kit/$n" ".kit/pin/packages/@kit/$n" >/dev/null 2>&1 || return 0
  done
  return 1
}

MAIN="${KIT_MAIN_CHECKOUT:-}"
if [ -z "$MAIN" ]; then
  MAIN="$(git worktree list --porcelain 2>/dev/null | awk -v b="branch refs/heads/$BRANCH" '/^worktree /{w=substr($0,10)} $0==b && !m{print w; m=1}')"
fi
[ -n "$MAIN" ] || MAIN="${KIT_REPO_DIR:-}"
[ -n "$MAIN" ] || MAIN="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
git -C "$MAIN" rev-parse --git-dir >/dev/null 2>&1 || refuse 3 "$MAIN is not a git checkout"

LOCK="${KIT_RELEASE_LOCK:-$(git -C "$MAIN" rev-parse --path-format=absolute --git-common-dir)/release.lock}"
exec 9>>"$LOCK"
WAIT_S="${KIT_RELEASE_LOCK_WAIT_S:-3600}"
# flock(2) on fd 9: the lock belongs to the open file, so it holds until this script and the command it execs exit.
# macOS has no flock(1); perl's flock takes the same lock on the inherited fd.
if command -v flock >/dev/null 2>&1; then
  flock -w "$WAIT_S" 9 || refuse 3 "release lock $LOCK is busy"
else
  perl -MFcntl=:flock -e 'open(my $f, ">&=", 9) or exit 2; my $end = time + $ARGV[0];
    until (flock($f, LOCK_EX | LOCK_NB)) { exit 1 if time >= $end; select(undef, undef, undef, 0.2) }' "$WAIT_S" ||
    refuse 3 "release lock $LOCK is busy"
fi

cd "$MAIN"
[ "$(git symbolic-ref -q --short HEAD || true)" = "$BRANCH" ] || refuse 3 "$MAIN is not on $BRANCH"
[ -z "$(git status --porcelain --untracked-files=no)" ] || refuse 3 "$MAIN has uncommitted changes"
git fetch -q origin "$BRANCH"
OLD="$(git rev-parse HEAD)"
git merge -q --ff-only "origin/$BRANCH" || refuse 3 "$MAIN cannot fast-forward to origin/$BRANCH"
git merge-base --is-ancestor "$KIT_COMMIT" HEAD || refuse 4 "merge commit $KIT_COMMIT is not on origin/$BRANCH"
STALE=""; pinned_stale && STALE=1
if [ -n "$STALE" ] || ! git diff --quiet "$OLD" HEAD -- bun.lock package.json 'packages/*/package.json' .kit/pin 2>/dev/null; then
  [ -n "$STALE" ] && say "pinned @kit copies differ from .kit/pin: reinstalling them"
  # Bun recopies pinned @kit packages in place without truncating (a shorter file keeps the old tail): drop those
  # copies first (host/cli/src/pinned-bun-install.ts), never through a linked node_modules or store.
  if [ -L .kit/pin ] && [ -d node_modules/.bun ] && [ ! -L node_modules ] && [ ! -L node_modules/.bun ]; then
    rm -rf node_modules/.bun/@kit+*@file+.kit+pin+packages+@kit+*
  fi
  # umask 022: bun chmods the bin targets it hard-links from the host's shared cache to 0777 & ~umask; a release
  # unit's 077 closed them for every other tree on the host (autopilot git.ts sharedUmask)
  (umask 022 && ${HEAVY:-} bun install --frozen-lockfile >/dev/null)
fi
# Without a known release the checkout's previous HEAD is only a guess: another job (an app release, a run that
# refused) may already have fast-forwarded it past KIT_COMMIT, and diffing from there deploys nothing. Never start
# after the parent of the commit being released: FROM = merge-base(previous HEAD, KIT_COMMIT^).
FROM="$OLD"
if PARENT="$(git rev-parse -q --verify "$KIT_COMMIT^1" 2>/dev/null)"; then
  FROM="$(git merge-base "$OLD" "$PARENT" 2>/dev/null || echo "$PARENT")"
fi
if [ -n "${KIT_LAST_DEPLOYED:-}" ]; then
  if git merge-base --is-ancestor "$KIT_LAST_DEPLOYED" HEAD 2>/dev/null; then
    FROM="$(git rev-parse "$KIT_LAST_DEPLOYED")"
  else
    say "last deployed $KIT_LAST_DEPLOYED is not on HEAD: diffing from $(git rev-parse --short "$FROM")"
  fi
fi
say "$MAIN at $(git rev-parse --short HEAD) (was $(git rev-parse --short "$OLD"), live $(git rev-parse --short "$FROM"))"
export KIT_RELEASE_FROM="$FROM"
# the product command never runs under the dispatcher's Kit pin (a vendored rollout CLI would refuse it)
unset KIT_PIN KIT_HOME
exec ${HEAVY:-} "$@"
