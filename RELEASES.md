# Releases

This repository uses a trimmed Git Flow. `main` is production, `develop` is
integration, and a version tag is the release event. The release tag publishes
the container image to GHCR.

The workflow files are the enforcement point. If this document and the
workflows disagree, fix the workflow before tagging.

## Branch model

| Branch                  | Created from | Merges into            | Purpose                                               |
| ----------------------- | ------------ | ---------------------- | ----------------------------------------------------- |
| `main`                  | -            | -                      | Production. Only release and hotfix merges land here. |
| `develop`               | `main`       | -                      | Integration. Feature work lands here.                 |
| `feature/<slug>`        | `develop`    | `develop`              | One feature or change.                                |
| `fix/<slug>`            | `develop`    | `develop`              | A non-release bug fix.                                |
| `chore/<slug>`          | `develop`    | `develop`              | Housekeeping such as a `main` back-merge or docs.     |
| `release/<major.minor>` | `develop`    | `main`, then `develop` | Version bump and release fixes only.                  |
| `hotfix/<version>`      | `main`       | `main`, then `develop` | Minimal production fix.                               |

If you use the git-flow client, configure the clone for this repository's
branches and no version-tag prefix:

```bash
git config gitflow.branch.master main
git config gitflow.branch.develop develop
git config gitflow.prefix.versiontag ""
```

That configuration is local to the clone and is not committed.

Rules:

- `main` and `develop` are protected; changes arrive through pull requests.
- Features never branch from `main`.
- A release branch accepts version bumps, documentation, and fixes only. No new
  features.
- Release and hotfix merges use `--no-ff` so the release boundary is visible.
- Delete release and hotfix branches after the back-merge.

## Branch protection

Repository rulesets (Settings → Rules → Rulesets) enforce this model. The branch
rulesets are active and have no bypass actors, so repository administrators are
bound by them too.

| Ruleset   | Targets              | Rules                                                                                                                                                                                                                |
| --------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `develop` | `refs/heads/develop` | Require a pull request (0 approvals, resolved threads, squash or merge commits); require the `checks`, `web-e2e`, and `image` status checks with branches up to date; block force pushes and deletion.               |
| `main`    | `refs/heads/main`    | Require a pull request (0 approvals, resolved threads, merge commits only); require the same three status checks with branches up to date; block force pushes and deletion. Release and hotfix merges use `--no-ff`. |
| `tags`    | `refs/tags/[0-9]*`   | Restrict creation to the Maintain role; block force updates and deletion.                                                                                                                                            |

`develop` is the repository default branch, so pull requests target it unless a
different base is chosen. Release and hotfix pull requests must select `main`.

The required check names are the CI job names: `checks` and `web-e2e` from
`ci.yml`, and `image` from `container.yml`. Renaming a job requires updating the
ruleset in the same change.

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
git switch develop
git pull --ff-only
git switch -c feature/27-release-ci
# implement and commit
git push -u origin feature/27-release-ci
```

Open a pull request into `develop`. CI must pass before merge. Squash or merge
the feature branch according to the pull request, then delete the branch.

## Normal release

1. Cut the release branch and bump the version.

   ```bash
   git switch develop
   git pull --ff-only
   git switch -c release/0.2
   # edit the root package.json version to 0.2.0
   git add package.json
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
   git push -u origin release/0.2
   gh pr create --base main --head release/0.2 --title "Release 0.2.0"
   ```

4. Merge with a merge commit after the checks pass. Do not squash a release
   branch.

5. Tag the merge commit on `main`.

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

9. Back-merge `main` into `develop` and clean up.

   `develop` rejects direct pushes, so the back-merge is a pull request. The
   `develop` ruleset allows merge commits for exactly this case.

   ```bash
   git switch develop
   git pull --ff-only
   git switch -c chore/back-merge-0.2.0
   git merge --no-ff main
   git push -u origin chore/back-merge-0.2.0
   gh pr create --base develop --head chore/back-merge-0.2.0 \
     --title "chore: back-merge 0.2.0"
   ```

   Merge that pull request with a merge commit, then delete the branches.

   ```bash
   git switch develop
   git pull --ff-only
   git branch -d release/0.2
   git push origin --delete release/0.2
   ```

10. If the Unraid template pins a version instead of `latest`, update it to the
    new version or digest.

## Hotfix release

1. Branch from `main`.

   ```bash
   git switch main
   git pull --ff-only
   git switch -c hotfix/0.2.1
   ```

2. Apply the smallest fix and add a regression test. Do not include unrelated
   changes.
3. Run the release gate from the normal-release section.
4. Open a pull request into `main`, merge with `--no-ff`, then tag the merge
   commit:

   ```bash
   git switch main
   git pull --ff-only
   git tag -a 0.2.1 -m "0.2.1"
   git push origin 0.2.1
   ```

5. Back-merge `main` into `develop` through a pull request, as in the normal
   release, then delete the hotfix branch.

Hotfix tags publish exactly like normal releases and move `latest` forward.

## GHCR tags

| Git event                                      | GHCR tags                |
| ---------------------------------------------- | ------------------------ |
| Tag `0.2.0`                                    | `0.2.0`, `0.2`, `latest` |
| Manual dispatch on tag `0.2.0`                 | Same tags                |
| Pull request                                   | No image published       |
| Push to `main`, `develop`, or a feature branch | No image published       |

Only version tags are published, so the package page's install command always
shows `latest` or a release number. Commit identity is in the image's `revision`
label and the digest, not in a tag.

`latest` always points at the newest published release tag. Use `0.2.0` or the
digest for reproducible deployments. A digest is the only immutable reference:

```bash
docker pull ghcr.io/tylerwest/hikvision-dashboard@sha256:<digest>
```

## CI gates

Pull requests and pushes to `main`, `develop`, `release/**`, and `hotfix/**`
run:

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

- Keep `develop` as the default branch so pull requests target integration work.
- Protect `main` and `develop` with the rulesets described in
  [Branch protection](#branch-protection).
- Protect release tags (`[0-9]*`): restrict creation and deletion.
- Set the default Actions token to read-only; the publish workflow grants
  `packages: write` itself.
- Make the GHCR package public, or keep it private and log the Unraid host in
  with a token that has `read:packages`.
- Enable private vulnerability reporting for [SECURITY.md](SECURITY.md).
- Keep Dependabot enabled for Actions, pnpm, and Docker updates.

## Troubleshooting

| Symptom                          | Action                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Tag/version check fails          | The tag does not match the root `package.json`. Delete the unpublished tag, fix the version, and retag. |
| Checks fail on a tag             | Fix on `main` through a hotfix, then create a new patch tag. Do not move a published tag.               |
| Publish cannot write the package | Confirm the workflow has `packages: write` and the repository allows Actions to create packages.        |
| Unraid cannot pull the image     | Make the package public, or run `docker login ghcr.io` with `read:packages` on the host.                |
| Wrong image on `latest`          | Deploy the intended version or digest. Publish a new patch; do not retag `latest` by hand.              |
