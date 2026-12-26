# Publish and verify Hydra packages

The **Hydra Linux packages** workflow publishes only on manual dispatch from `main`. It builds and smoke-tests Linux x64 and ARM64 on native GitHub-hosted runners. The release tag must resolve to the dispatch commit, and the Hydra plugin manifest, npm manifest, Cargo manifest, lockfile and executable must agree on the version. The bundled `pi-env` is checked against the reviewed lockfile pin and per-architecture digests, then exercised by the connector smoke test.

## Repository protections

Before the first release, protect `main` with required review and checks. Set a ruleset for `pi-roam-hydra-v*` that permits creation only by release maintainers and blocks updates and deletions. Configure the `hydra-release` environment for `main` only, with a required reviewer and no self-approval. Enable immutable releases. Limit credentials that can publish releases outside this workflow.

The workflow checks the peeled tag again after environment approval, but cannot make the final tag check and release creation atomic. The tag ruleset is needed to prevent moves between them. The workflow cannot control older commits' workflows: never tag a commit that predates the manual gate or is outside protected `main`. A GitHub environment without explicitly configured protection rules does not enforce approval.

## Publish

1. Merge the reviewed release version on `main` and wait for CI to pass for that commit. Set `version` to that exact version, without `v`.
2. From a repository clone with authenticated GitHub CLI, create the tag at the checked commit and dispatch the workflow:

   ```sh
   repo=rcarmo/pi-roam-plugins
   version=0.2.0 # replace with the approved version
   tag=pi-roam-hydra-v$version
   git fetch origin main
   commit=$(git rev-parse FETCH_HEAD)
   git tag -a "$tag" "$commit" -m "Hydra $version"
   git push origin "refs/tags/$tag"
   gh workflow run hydra.yml --repo "$repo" --ref main -f "release_tag=$tag"
   ```

3. Review both native builds and the provenance job in Actions, then approve `hydra-release`. If rerunning, rerun **all jobs** so both packages are from that attempt. If `main` advances before dispatch, the tag check fails; do not move a protected tag to retry.
4. Check the published assets. `SHA256SUMS` retains the x64 then ARM64 order. `provenance.sigstore.json` is a separate sidecar covering the two archives and `SHA256SUMS`.

## Verify before installing or mirroring

Set `tag` and `commit` to the release tag and its independently reviewed full commit SHA. Use a current `gh` with `attestation verify` support.

```sh
set -eu
: "${tag:?Set the release tag}" "${commit:?Set the reviewed commit SHA}"
repo=rcarmo/pi-roam-plugins
dir=$(mktemp -d)
gh release download "$tag" --repo "$repo" --dir "$dir" \
    --pattern 'pi-roam-hydra-linux-*.tar.gz' --pattern SHA256SUMS --pattern provenance.sigstore.json
cd "$dir"
for asset in pi-roam-hydra-linux-x64.tar.gz pi-roam-hydra-linux-arm64.tar.gz SHA256SUMS; do
    gh attestation verify "$asset" --repo "$repo" --bundle provenance.sigstore.json \
        --signer-workflow "$repo/.github/workflows/hydra.yml" --signer-digest "$commit" \
        --source-ref refs/heads/main --source-digest "$commit" --deny-self-hosted-runners
done
sha256sum --strict -c SHA256SUMS
```

The archives contain `SKILL.md` (the optional hydra-provision agent skill), `RELEASE.json`, the Hydra and `pi-env` licences, and dependency notices for the native Cargo graph, Rust standard library and pinned daemon. If upgrading `pi-env`, review its upstream package and notices, update the checks in `release.mjs` with the lockfile, and test both architectures before tagging.
