# Repository workflow

## Complete delivery

- Approved bot changes are not finished until they are tested, committed, pushed to the current upstream branch, deployed to **Spectreon (Dev)**, and verified. Do these steps without another confirmation unless the user explicitly requests local-only work, deferred publishing, or a different destination.
- Report the actual delivery state. If a test, push, deployment, or verification is blocked, explain it clearly; do not present a Git push as a live deployment.
- Inspect existing edits and coordinate with other agents. Keep commits scoped, preserve unrelated work, and include previously approved changes when the user directs you to publish them.
- Automatic deployment targets the dev bot. Production requires an explicit production request.

## Dev deployment

- Use a clean committed runtime snapshot under `.cache/spectreon-dev-<commit>-<unique>/`, created with `git archive`. Preserve other agents' releases. Exclude tests from runtime snapshots to avoid duplicate test discovery.
- Use the repository's `.env.development.local` through an absolute `DOTENV_CONFIG_PATH`, with `ENV=dev`. Never print credentials or complete process environments.
- Before replacing a process, verify its exact PID, executable, working directory, and dev environment. Avoid broad process-kill helpers.
- Preflight the dev identity and local database before stopping the old process. Reuse the existing Node executable and dependencies, preserve the `logs` and `.spectreon-metrics-export` links, and retain the previous release for rollback.
- Launch the replacement detached with a private log. Verify successful dev login, database readiness, slash synchronization, and affected command registration in Discord. Restore the previous release if startup fails.
