---
name: create-release
description: Prepare, verify, push, tag, open the pull request for, and merge a new hikvision-dashboard release (normal or hotfix). Use when the developer wants to ship a new version, cut a release branch, bump the version, publish a GHCR image, or create a patch/minor release.
---

# Create a release

Follow `RELEASES.md`; it is authoritative. This skill is the executable path
through it. Confirm the release type and version with the developer before
changing anything.

## Inputs

- **Version**: SemVer `MAJOR.MINOR.PATCH` (root `package.json` is the source of
  truth). Ask if not given.
- **Type**: normal release (from `develop`, branch `release/<major.minor>`) or
  hotfix (from `main`, branch `hotfix/<version>`). Ask if ambiguous.

A patch such as `0.1.1` is a normal release on `release/0.1` when cut from
`develop`; use a hotfix branch only when the fix must come from `main`.

## Guardrails

- Never push to a remote, tag, or open a PR without explicit approval from the
  developer. Commit locally first, then ask.
- `main` and `develop` are protected: all changes arrive through PRs.
- Release PRs target `main`. Feature/fix/chore PRs target `develop`.
- Merge releases with a merge commit (`--no-ff`); never squash a release branch.
- A tag must equal root `package.json` exactly, with no `v` prefix. The publish
  workflow rejects a mismatch.
- Never move or delete a git tag that already published an image. Ship a new
  patch instead.
- No credentials, device captures, or `.env` files in commits.
- Conventional Commits for every commit (`chore: release X.Y.Z`).

## 1. Prepare the branch and version

Normal release:

```bash
git switch develop
git pull --ff-only
git switch -c release/<major.minor>
```

Hotfix:

```bash
git switch main
git pull --ff-only
git switch -c hotfix/<version>
```

Bump the version:

- Root `package.json` → the new version.
- Keep `apps/api/package.json` and `apps/web/package.json` in step when they are
  part of the release (they currently track the root).

```bash
git add package.json apps/*/package.json
git commit -m "chore: release <version>"
```

Hotfixes also include the smallest fix plus a regression test, committed
separately before the version bump.

## 2. Run the release gate

Run every check, in this order. Host commands are pre-checks; the container run
is the actual gate.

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

Then run the image on a fresh `/data` volume and ports 3001, 1984, 8555 and
confirm:

- the container becomes healthy;
- `http://127.0.0.1:3001/login` returns 200;
- `http://127.0.0.1:3001/api/setup` reports `"required":true`.

`container.yml` runs the same smoke test in CI. Do not proceed on a failure —
fix it on the release branch (fixes only) and re-run the gate.

## 3. Push and open the release PR

Ask for approval, then:

```bash
git push -u origin <release-or-hotfix-branch>
gh pr create --base main --head <branch> --title "Release <version>"
```

The PR needs the `checks`, `web-e2e`, and `image` status checks green. Do not
retitle or re-scope it into feature work.

## 4. Merge

After the checks pass, merge with a merge commit. Do not squash.

If the developer merges in the UI, confirm the merge method is **Create a merge
commit**.

## 5. Tag the merge commit

Only after the release PR is merged and `main` contains it:

```bash
git switch main
git pull --ff-only
git tag -a <version> -m "<version>"
git push origin <version>
```

Ask for approval before pushing the tag. The tag push runs the full checks and
then publishes the image `ghcr.io/tylerwest/hikvision-dashboard` with tags:

| Git tag | GHCR image tags          |
| ------- | ------------------------ |
| `0.1.1` | `0.1.1`, `0.1`, `latest` |
| `0.2.0` | `0.2.0`, `0.2`, `latest` |

`<major>.<minor>` and `latest` are moving tags: a patch moves `0.1` forward to
the new release. Tell the developer this so anything pinned to `0.1` picks up
the patch.

Do not tag before the PR is merged, and do not tag a commit that is not on
`main`.

## 6. Verify the published artifact

Watch **Actions → Publish image** finish, then:

```bash
docker pull ghcr.io/tylerwest/hikvision-dashboard:<version>
docker image inspect ghcr.io/tylerwest/hikvision-dashboard:<version> \
  --format '{{json .RepoDigests}}'
docker run --rm --entrypoint ls \
  ghcr.io/tylerwest/hikvision-dashboard:<version> \
  /usr/share/hikvision-dashboard/THIRD_PARTY_NOTICES.md
```

Record the digest with the release. A digest is the only immutable reference.

## 7. Create the GitHub release

```bash
gh release create <version> --generate-notes --title "<version>"
```

Include the image digest in the notes.

## 8. Back-merge `main` into `develop` and clean up

```bash
git switch develop
git pull --ff-only
git switch -c chore/back-merge-<version>
git merge --no-ff main
git push -u origin chore/back-merge-<version>
gh pr create --base develop --head chore/back-merge-<version> \
  --title "chore: back-merge <version>"
```

Ask for approval before pushing. Merge that PR with a merge commit, then delete
the release/hotfix branch locally and remotely:

```bash
git switch develop
git pull --ff-only
git branch -d <release-or-hotfix-branch>
git push origin --delete <release-or-hotfix-branch>
```

## 9. Deployment follow-up

If the Unraid template pins a version instead of `latest`, update it to the new
version or digest. Otherwise nothing else is needed — `latest` already moved.

## Failure handling

- **Tag/version mismatch**: delete the unpublished tag, fix `package.json`, and
  retag. Never move a tag that already published an image.
- **Checks failed on the tag**: fix on `main` through a hotfix, then create a
  new patch tag.
- **Publish failed before any image was pushed**: re-run the failed job
  (Actions → Publish image → Re-run), or run
  `gh workflow run publish.yml --ref <version>`. Do not use manual dispatch to
  publish a new version.
- **Wrong image on `latest`**: deploy the intended tag/digest and publish a new
  patch. Do not retag by hand.

## Done when

- [ ] Version is the same in root and app `package.json`, tag matches exactly.
- [ ] Release gate passed, including the container smoke test.
- [ ] Release PR merged into `main` with a merge commit.
- [ ] Tag pushed; `Publish image` finished; digest recorded.
- [ ] GitHub release created.
- [ ] `main` back-merged into `develop`; release branch deleted.
