# Releasing

Relay releases are created from version tags. The release workflow is the only
supported publication path for container images and GitHub Releases.

## Release contract

A release tag must:

- Use Docker-tag-compatible SemVer with a `v` prefix, for example, `v0.1.0`.
- Do not use build metadata (`+...`); Docker image tags cannot represent it.
- Match the exact `version` in the root `package.json`.
- Point to a commit reachable from `origin/main`.

Protect the `v*` tag namespace with a repository ruleset that prevents tag
updates and deletion after publication. The workflow also pins the publish job
to the verified commit and rechecks the remote tag before pushing images.

The workflow runs `pnpm check`, `pnpm test:all`, and `pnpm security:audit`
before publishing. It builds both runtime images for `linux/amd64` and
`linux/arm64`, publishes SBOM and BuildKit provenance metadata, creates signed
GitHub build-provenance attestations, verifies the published OCI attestations,
and attaches a release manifest with the image digests to the GitHub Release.

## Create a release

Update the root `package.json` version and commit that change to `main`. Then
create and push an annotated tag:

```sh
node scripts/verify-release-tag.mjs v0.1.0
git tag -a v0.1.0 -m "Relay v0.1.0"
git push origin v0.1.0
```

Replace `0.1.0` with the version committed in `package.json`. Do not move or
reuse a published version tag.

The API image defaults to `pnpm start:api`; the worker image defaults to
`pnpm start:worker`. Both share the same runtime filesystem; they differ only in which process they run.

The workflow publishes:

| Image  | Version tag                            | Commit tag          | Stable alias |
| ------ | -------------------------------------- | ------------------- | ------------ |
| API    | `ghcr.io/weluvabid/relay-api:0.1.0`    | `sha-<full-commit>` | `latest`     |
| Worker | `ghcr.io/weluvabid/relay-worker:0.1.0` | `sha-<full-commit>` | `latest`     |

The version and commit tags are immutable by release convention: publish each
version once and never retag it. The workflow checks that the GitHub Release
and both version image tags are absent before publishing. If a run fails after
one image has been pushed but before the GitHub Release is created, remove its
orphaned version and commit tags from the corresponding GHCR package before
retrying. The `latest` alias is updated only for stable SemVer releases;
prereleases do not move it.

## Registry visibility

GitHub Container Registry packages may be created with private visibility.
After the first successful publication, open each package under the repository's
**Packages** section and set its visibility to **Public** if public pulls are
intended. Keep the package linked to this repository so its source and access
inheritance remain clear.

## Verify a published image

```sh
docker login ghcr.io
docker buildx imagetools inspect ghcr.io/weluvabid/relay-api:0.1.0
docker buildx imagetools inspect ghcr.io/weluvabid/relay-worker:0.1.0
gh attestation verify oci://ghcr.io/weluvabid/relay-api:0.1.0 --repo weluvabid/relay --bundle-from-oci
gh attestation verify oci://ghcr.io/weluvabid/relay-worker:0.1.0 --repo weluvabid/relay --bundle-from-oci
```

The GitHub Release includes `release-manifest.json`, which records the exact
image digests produced by that workflow run. Deploy by digest when strict
artifact pinning is required; use the version tag for normal deployments.
