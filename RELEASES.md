# Releases

This repository uses GitHub Flow. `main` is the default branch, the integration
branch, and the only long-lived branch. Work lands through short-lived pull
requests, and a version tag is the release event that publishes the container
image to GHCR.

`main` is the next release, not what users are running. Users run a version tag
or an image digest.

The workflow files are the enforcement point. If this document and the
workflows disagree, fix the workflow before tagging.

## Branch model

| Branch           | Created from | Merges into | Purpose                                     |
| ---------------- | ------------ | ----------- | ------------------------------------------- |
| `main`           | -            | -           | Default and integration; tagged to release. |
| `feature/<slug>` | `main`       | `main`      | One feature or change.                      |
| `fix/<slug>`     | `main`       | `main`      | A bug fix or patch-release change.          |
| `chore/<slug>`   | `main`       | `main`      | Housekeeping, docs, or the version bump.    |

Rules:

- `main` is protected; changes arrive through pull requests.
- Branch from `main`, and update the branch from `main` before merging when the
  pull request is out of date.
- A release is a squashed version-bump pull request, then a tag on `main`.
- Delete branches after the pull request merges.
- There are no long-lived side branches and no back-merges.

## Branch protection

Repository rulesets (Settings → Rules → Rulesets) enforce this model. The branch
rulesets are active and have no bypass actors, so repository administrators are
bound by them too.

| Ruleset | Targets            | Rules                                                                                                                                                                                             |
| ------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main`  | `refs/heads/main`  | Require a pull request (0 approvals, resolved threads, squash merges only); require the `checks`, `web-e2e`, and `image` status checks with branches up to date; block force pushes and deletion. |
| `tags`  | `refs/tags/[0-9]*` | Restrict creation to the Maintain role; block force updates and deletion.                                                                                                                         |

`main` is the repository default branch, so pull requests target it unless a
different base is chosen.

The required check names are the CI job names: `checks` and `web-e2e` from
`ci.yml`, and `image` from `container.yml`. Renaming a job requires updating the
ruleset in the same change.

`checks` runs on every pull request. `web-e2e` and `image` are scoped to the
changed files: a docs-only or metadata-only pull request reports them as
skipped, which the ruleset treats as success, while app, workflow, lockfile, and
container changes run them. A tag always runs all three before publishing.

Zero required approvals keeps a single-maintainer repository unblocked. Raise it
to one and enable stale-approval dismissal if a second reviewer joins.

## Versioning

- Use SemVer: `MAJOR.MINOR.PATCH`.
- The root `package.json` version is the source of truth. Keep the app package
  versions in step when they are part of the release.
- The Git tag is the root version with no prefix: `0.2.0`, not `v0.2.0`.
- The publish workflow fails if the tag does not match `package.json` exactly.
- Never move or delete a tag that has already published an image. Ship a new
  patch instead.

## Day-to-day work

```bash
git switch main
git pull --ff-only
git switch -c feature/27-release-ci
# implement and commit
git push -u origin feature/27-release-ci
```

Open a pull request into `main`. CI must pass before merge. Squash the pull
request and delete the branch.

If `main` moves while the pull request is open, update the branch from `main`
and wait for the checks to run again on the new head before merging.

## Concurrent work

Two features branch from `main` independently. The first pull request to merge
moves `main`; the second becomes out of date. Because the ruleset requires
branches to be up to date, the second author merges or rebases `main` into their
branch, resolves conflicts, and waits for `checks`, `web-e2e`, and `image` to
pass again. That rerun is the integration proof: the second change is tested
against the first.

Tests cannot prove that every pair of features composes. The tag still runs the
full gate and the container smoke test on the combined `main` commit before an
image is published. A GitHub merge queue is not enabled; the update-and-rerun
loop is sufficient at the current merge volume.

## Normal release

1. Cut the version bump and commit it.

   ```bash
   git switch main
   git pull --ff-only
   git switch -c chore/release-0.2.0
   # edit the root package.json version to 0.2.0
   # keep apps/api and apps/web versions in step
   git add package.json apps/*/package.json
   git commit -m "chore: release 0.2.0"
   ```

2. Run the gate:

   ```bash
   pnpm install --frozen-lockfile
   pnpm format:check
   pnpm lint
   pnpm --filter web typecheck
   pnpm --filter api exec vitest run --exclude test/live.integration.test.ts
   pnpm -r build
   pnpm --filter web test:ci
   docker build -t hikvision-dashboard:release-check .
   ```

   Run the image with a fresh `/data` volume on ports 3001, 1984, and 8555 and
   confirm it becomes healthy, `/login` returns 200, and `/api/setup` reports
   setup required. `container.yml` runs the same smoke test in CI.

3. Push the branch and open a pull request into `main`.

   ```bash
   git push -u origin chore/release-0.2.0
   gh pr create --base main --head chore/release-0.2.0 \
     --title "chore: release 0.2.0"
   ```

4. Squash the pull request after the checks pass. The squash commit is the
   release commit on `main`.

5. Tag that commit on `main`.

   ```bash
   git switch main
   git pull --ff-only
   git tag -a 0.2.0 -m "0.2.0"
   git push origin 0.2.0
   ```

   The tag push runs the checks and then publishes the image. Do not tag before
   the release pull request is merged.

6. Watch **Actions → Publish image** finish. The image is
   `ghcr.io/tylerwest/hikvision-dashboard`.

7. Verify the published artifact.

   ```bash
   docker pull ghcr.io/tylerwest/hikvision-dashboard:0.2.0
   docker image inspect ghcr.io/tylerwest/hikvision-dashboard:0.2.0 \
     --format '{{json .RepoDigests}}'
   docker run --rm --entrypoint ls \
     ghcr.io/tylerwest/hikvision-dashboard:0.2.0 \
     /usr/share/hikvision-dashboard/THIRD_PARTY_NOTICES.md
   ```

   Record the digest with the release.

8. Create the GitHub release and include the digest.

   ```bash
   gh release create 0.2.0 --generate-notes --title "0.2.0"
   ```

9. If the Unraid template pins a version instead of `latest`, update it to the
   new version or digest.

## Patch release

1. Branch from `main` and apply the smallest fix plus a regression test.

   ```bash
   git switch main
   git pull --ff-only
   git switch -c fix/0.2.1-timeline-seek
   ```

2. Open a pull request into `main`, squash it after the checks pass, and delete
   the branch.
3. Cut the version bump and tag as in a normal release.

A patch is cut from `main`, so it includes every change already merged there.
This project supports the latest release only. Patching an older release line
would require a maintenance branch and a new plan; do not improvise one.

## GHCR tags

| Git event                          | GHCR tags                |
| ---------------------------------- | ------------------------ |
| Tag `0.2.0`                        | `0.2.0`, `0.2`, `latest` |
| Manual dispatch on tag `0.2.0`     | Same tags                |
| Pull request                       | No image published       |
| Push to `main` or a feature branch | No image published       |

Only version tags are published, so the package page's install command always
shows `latest` or a release number. Commit identity is in the image's `revision`
label and the digest, not in a tag.

`latest` always points at the newest published release tag. Use `0.2.0` or the
digest for reproducible deployments. A digest is the only immutable reference:

```bash
docker pull ghcr.io/tylerwest/hikvision-dashboard@sha256:<digest>
```

## CI gates

Pull requests and pushes to `main` run:

- frozen install;
- Prettier, ESLint, web typecheck, and the non-live API suite;
- the credential-free Playwright browser gate;
- workspace build;
- root Docker build, container health check, `/login`, and `/api/setup`.

A numeric version tag such as `0.2.0` runs the same checks first, then verifies
the tag against `package.json` and publishes. Live-device tests never run in CI.

Documentation-only pull requests still run the full gate; there is no path
filter that skips CI.

## Manual publish

Use **Actions → Publish image → Run workflow** only to rebuild an existing tag
after a workflow failure. Select the tag ref, or run
`gh workflow run publish.yml --ref 0.2.0`, not a branch. Re-running a failed job
is safe when the tag and image have not changed. Do not use manual dispatch to
publish a new version.

## Rollback

- Deploy the previous version tag or digest. Do not move `latest` backwards by
  editing tags.
- If the release itself is broken, ship a new patch from `main`.
- If an image has not published successfully, the tag may be deleted and
  recreated after the fix. Once an image is published, never reuse the tag.

## One-time GitHub settings

These are repository settings, not workflow code:

- Keep `main` as the default branch so pull requests and Dependabot target it.
- Protect `main` with the ruleset described in
  [Branch protection](#branch-protection), allowing squash merges only.
- Protect release tags (`[0-9]*`): restrict creation and deletion.
- Set the default Actions token to read-only; the publish workflow grants
  `packages: write` itself.
- Make the GHCR package public, or keep it private and log the Unraid host in
  with a token that has `read:packages`.
- Enable private vulnerability reporting for [SECURITY.md](SECURITY.md).
- Keep Dependabot version updates for Actions, pnpm, and Docker, and leave
  Dependabot alerts plus automated security fixes on so advisory updates open
  pull requests too. Dependabot commits use the `chore(deps)` prefix, and
  minor/patch updates are grouped per ecosystem.

## Troubleshooting

| Symptom                          | Action                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Tag/version check fails          | The tag does not match the root `package.json`. Delete the unpublished tag, fix the version, and retag. |
| Checks fail on a tag             | Fix on `main` through a `fix/*` pull request, then create a new patch tag. Do not move a published tag. |
| Publish cannot write the package | Confirm the workflow has `packages: write` and the repository allows Actions to create packages.        |
| Unraid cannot pull the image     | Make the package public, or run `docker login ghcr.io` with `read:packages` on the host.                |
| Wrong image on `latest`          | Deploy the intended version or digest. Publish a new patch; do not retag `latest` by hand.              |
