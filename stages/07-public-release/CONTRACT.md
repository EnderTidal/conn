# Stage 07: public release

Paths are relative to this folder. Map: `../../CONTEXT.md`.

## Purpose (O)
Make the repo safe and useful for strangers before it goes public. Conn goes public first, then hosted (`../../DECISIONS.md`).

## Inputs (S in)
- Every file in the repo, and its full git history.
- The secret scan rules: `../../.gitleaks.toml`.
- Ignore rules: `../../.gitignore`, `../../server/.gitignore`.

## Steps
1. Scan the full history for secrets: `gitleaks git --log-opts="--all"` from the repo root. Any finding blocks release.
2. Search every file and the history for internal hostnames, server addresses, private chat references, personal details and private business notes. List what you find.
3. Decide with the owner: clean these files, or publish a fresh repo with a clean first commit so the private history never goes public. A fresh repo is safer.
4. The owner picks a license. Add `LICENSE`.
5. Add `CONTRIBUTING.md` (how to run tests, what is in scope) and `SECURITY.md` (how to report a problem privately).
6. Make sure the README opens with what Conn is and the one-command run.
7. The owner, or the person they name, changes the visibility. Not the builder AI.

## Outputs (S out)
- A scan report (kept private, not committed) and the cleaned repo or a fresh public one.
- `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`.

## Mind (M)
The builder AI runs the scans and drafts. The owner decides what is public and flips visibility.

## Tools (T)
- `gitleaks` (also runs as the pre-commit hook), `git log -p`, `grep`.

## Limits
- Never bypass the secret scan.
- No private business or money notes go public.
- No private chat message ids, internal server names or other projects' notes in the public repo.

## Proof
A clean full-history scan, the owner's yes on the file list, and a license in place.

## Status
In progress. MIT license chosen and `LICENSE` added. A public `DECISIONS.md` and `CONTRIBUTING.md` are written for a fresh public repo. Still to do: `SECURITY.md`, the full-history scan of the public repo, and the owner's yes before visibility changes.
