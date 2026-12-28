#!/bin/sh
# Exercise real paired claim changes using only a disposable local Git remote.
set -eu
hs=$1
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
cd "$root"
git init -q --bare --object-format="${FORMAT:-sha1}" origin.git
git init -q -b main --object-format="${FORMAT:-sha1}" work
cd work
git config user.name Tester
git config user.email test@example.org
git remote add origin ../origin.git
if [ -f "$(dirname "$hs")/config-loader.mjs" ]; then
  cp "$(dirname "$hs")/../workflow.config.json" .
  for module in handshake contracts; do
    mkdir -p "packages/$module"
    cp "$(dirname "$hs")/../packages/$module/index.mjs" "packages/$module/"
  done
fi
mkdir -p .agents/skills/git-handshake/scripts
cp "$hs" .agents/skills/git-handshake/scripts/
git add .
git commit -qm seed --allow-empty
git push -q origin main
branch=feat/plan-301-example
git switch -qc work-orders
mkdir orders
printf 'ID: 301\nTITLE: Test\nBASE: main\nBRANCH: %s\nWORKFLOW: CROSS\nRISK: R2\nMERGE_POLICY: AUTO_AFTER_PASS\nPRIORITY: P1\nWRITE_SCOPE: example\nDEPLOY: NO\n## Builder\nBuild\n## Reviewer\nReview\n' "$branch" > orders/301.md
if [ "${RISK:-R2}" = R3 ]; then
  sed -i 's/RISK: R2/RISK: R3/;s/WORKFLOW: CROSS/WORKFLOW: CRITICAL/' orders/301.md
fi
git add .
git commit -qm '[ORDER:NEW] 301 Example'
git commit --allow-empty -qm '[ORDER:CLAIM] 301 agent=claude pending'
b=$(git rev-parse HEAD)
git commit --allow-empty -qm "[ORDER:START] 301 role=builder agent=claude claim=$b"
git commit --allow-empty -qm '[ORDER:REVIEWER] 301 agent=codex pending'
r=$(git rev-parse HEAD)
git commit --allow-empty -qm "[ORDER:START] 301 role=reviewer agent=codex claim=$r"
git push -q origin work-orders
git switch -qc "$branch" main
builder=claude; reviewer=codex
build() {
  echo "$1" >> example
  HS_AGENT=$builder HS_ROLE=builder HS_CLAIM=$b sh "$hs" push-ready "$branch" "$1" test
}
review() {
  printf '%s\n' "$1" > ../review
  HS_AGENT=$reviewer HS_ROLE=reviewer HS_CLAIM=$r sh "$hs" push-review "$branch" ../review
}
exchange() {
  status=$(sh "$hs" order-status 301)
  echo "$status"
  echo "$status" | grep -qx "BUILDER: $reviewer"
  echo "$status" | grep -qx "REVIEWER: $builder"
  echo "$status" | grep -qx "CROSS_REVIEW_BOUNDARY: $(git rev-parse HEAD)"
  old=$builder; builder=$reviewer; reviewer=$old
  b=$(echo "$status" | sed -n 's/^BUILDER_CLAIM: //p')
  r=$(echo "$status" | sed -n 's/^REVIEWER_CLAIM: //p')
  test "$b" != "$r"
}
build 1
review '[REVIEW:FIX:1] first'
build 2
original=$r
review '[REVIEW:FIX:2] second'
exchange
if HS_AGENT=codex HS_ROLE=reviewer HS_CLAIM=$original sh "$hs" order-swap 301 "$(git rev-parse HEAD)" stale; then exit 1; fi
if review '[REVIEW:PASS] stale'; then exit 1; fi
build 3
pass() {
  review "[REVIEW:PASS] verified
READY: $(git rev-parse HEAD)
BASE: $(git rev-parse main)
REVIEWER: $reviewer
MERGE: $1
DEPLOY: NO"
}
if [ "${RISK:-R2}" = R3 ]; then
  if pass squash; then exit 1; fi
  pass HOLD
else
  pass squash
fi
git log -1 --format=%B | grep '^CROSS_REVIEW:'
# Exercise merge policy without making any GitHub request.
mkdir ../fake
printf '#!/bin/sh\nexit 0\n' > ../fake/gh
chmod +x ../fake/gh
if PATH="$root/fake:$PATH" HS_AGENT=$builder HS_ROLE=builder HS_CLAIM=$b sh "$hs" merge-pr main "$branch" > ../merge 2>&1; then exit 1; fi
cat ../merge
if [ "${RISK:-R2}" = R3 ]; then
  grep -q 'exchanged critical work requires manual approval' ../merge
else
  grep -q 'no unique main PR' ../merge
fi
manual() {
  HS_AGENT=$builder HS_ROLE=builder HS_CLAIM=$b sh "$hs" order-swap 301 "$1" 'owner request'
}
if manual "$(git rev-parse HEAD^)"; then exit 1; fi
# Simulate a ledger rejection. The topic must stay on PASS.
before=$(git rev-parse HEAD)
printf '#!/bin/sh\n[ "$1" != refs/heads/work-orders ]\n' > ../origin.git/hooks/update
chmod +x ../origin.git/hooks/update
if manual "$before"; then exit 1; fi
test "$(git --git-dir=../origin.git rev-parse "$branch")" = "$before"
rm ../origin.git/hooks/update
manual "$before"
git merge -q --ff-only "origin/$branch"
exchange
build 4
review '[REVIEW:FIX:4] unresolved'
git log -1 --format=%s | grep '^\[REVIEW:ESCALATE\]'
