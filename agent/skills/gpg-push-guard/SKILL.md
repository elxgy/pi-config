---
name: gpg-push-guard
description: Verify every unpushed local git commit is validly GPG-signed before pushing, handle away-from-keyboard GPG passphrase timeouts safely with unsigned local commits, and guide re-signing before any git push. Use before any git commit or git push in repositories with GPG signing enabled.
example-prompt: Verify all unpushed commits in this repository are GPG-signed and show how to re-sign any unsigned commits before pushing.
---

# GPG Push Guard

Protect git history so commits are authored solely by the user and never pushed unsigned.

## Constraints

- Never ask for, store, log, or automate the user's GPG passphrase.
- Never run `git push`, `git reset --hard`, or `git push --force` unless the user explicitly requested it. Treat `git clean`, `git branch -D`, and discarding work with `git restore`/`git checkout --` as explicit-user-only too.
- Keep all commits as local `git` commits authored solely by the user—never add an AI co-author trailer and never commit through remote bot/API file-commit tools.

## Incremental Local Commits (Per Feature / Batch)

- Commit locally after each verified feature, fix, or coherent batch (every 1–2 small related slices at most) so changes never pile up into one bloated commit.
- Stage only the intended files for that batch (avoid blind `git add -A` over unrelated work) and verify checks pass before committing.
1. Attempt a normal signed commit first (`git commit -m "..."`).
2. Classify a signing failure:
   - Passphrase prompt timed out or was canceled while the user is away → fall back to a local unsigned commit:
     `git commit --no-gpg-sign -m "..."`
   - Missing, expired, or unusable key, broken pinentry/signer configuration, or any other error → stop and report the actual error; do not bypass signing.
3. Report created unsigned commit hash(es) clearly as **unsigned (pending signature before push)**.

## Mandatory Pre-Push Check

Before running `git push`:

1. Establish the exact push range:
   - With an upstream branch: `@{u}..HEAD` (confirm `git rev-parse --abbrev-ref @{u}` resolves).
   - Without an upstream branch: pass an explicit comparison base—the branch's fork point or the integration base named in the task (e.g., `main` or `origin/main`). Verify it with `git merge-base HEAD <base>`. Never leave `@{u}` unresolved, guess a base, or scan unrelated history by default.
2. Check every unpushed commit's signature and author:
   `git log --format="%h %G? %an <%ae> %s" <range>`
   - `G`: valid good signature.
   - Anything other than `G` (`N`, `U`, `B`, `E`, `X`, `Y`, …): unsigned, unverified, bad, or expired—blocking.
   - Every commit must be authored by the user's git identity; reject bot/AI authors.
3. Check for AI co-author trailers in the same range:
   `git log --format="%B" <range> | grep -in "co-authored-by"`
   Any match is a failure; the team rule is no AI co-author trailer.
4. If **any** unpushed commit is not `G`, is not authored by the user, or carries a disallowed trailer:
   - **Stop immediately. Do not push.**
   - List each failing commit hash and subject with the reason.
   - Provide the exact re-sign command for when the user is at the keyboard:
     - Single HEAD commit: `git commit --amend --no-edit -S`
     - Multiple unpushed commits: `git rebase --exec 'git commit --amend --no-edit -S' <base-commit-or-upstream>`
   - Report an authorship problem separately; a signature fix does not make a bot-authored commit the user's. Wait for the user.
5. After re-signing, re-run the signature, author, and trailer checks and confirm every unpushed commit passes before pushing.

## Verification

Success means every commit in the push range shows `G` in `git log --format="%h %G? %an <%ae> %s"`, is authored by the user, and has no AI co-author trailer.
