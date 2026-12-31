# Changelog

Entries describe user-visible client changes.

## Unreleased

- `perch channel` shows this checkout's release channel (stable for `main`, the branch name otherwise); `perch channel stable|beta` switches and reloads the watcher.
- Update checks and `perch version` follow the checkout's branch, so a beta checkout is offered beta updates.
- `setup.sh` keeps an existing checkout on its current branch; pass `--branch beta` (or `PERCH_BRANCH=beta`) to install or move to beta.
- CI runs the test suite and `bash -n setup.sh` on every push and pull request.
