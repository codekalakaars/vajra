# Security Policy

## Scope

Vajra is a Linux CLI that confines a command, or a shell, to a project directory. The confinement combines a bubblewrap filesystem view, Landlock file rules from `.vajra.json`, a seccomp filter, and an optional private network namespace with an allowlisting egress proxy. **Vajra supports Linux only (x86_64 and arm64)**: on any other platform, including Windows, the CLI refuses to start rather than running unconfined.

In scope, and welcome:

- escaping the filesystem policy of `vajra` on Linux, including reaching a path that the policy, the view or the built-in rules should deny;
- a `.vajra.json` that is accepted but not enforced as written;
- an escape from restricted network mode, including reaching a host outside the allowlist, a private address through DNS, or the host's loopback or filesystem sockets;
- a way for the confined shell to reach a session's control socket, change its rules through it, or obtain the dashboard token from inside the sandbox;
- a secret value surviving `redact` in the native API;
- path traversal or command injection through `runShell` or another exposed library function.

The attacker model, the layer that stops each attack, and the test for each claim are in [docs/threat-model.md](docs/threat-model.md). Please read it before reporting behaviour that is listed there as a known limitation.

Not in scope:

- unsupported platforms, including Windows, musl systems and other architectures. There is no build, no CI run and no package published for them, and a start attempt is rejected outright;
- files inside the project being readable by the confined command by default. The project starts read-only, not unreadable; `.vajra.json` can hide paths with `"read": false`;
- the environment being passed through unchanged, or an allowed network host being usable as a data channel. Both are stated limitations, not escapes;
- a malicious developer, kernel exploits, side channels, malicious code the agent writes that the developer later runs unsandboxed, or supply-chain attacks through installed packages. These are non-goals in the threat model.

## Verifying a Release

Nothing has been published to npm yet (see [docs/releasing.md](docs/releasing.md));
this section describes how a published release can be verified once one
exists, and matches what the packaging scripts produce today.

Each release is accompanied by `SHA256SUMS` and a CycloneDX SBOM
(`vajra-sbom.cyclonedx.json`) listing the five published packages with
their versions, licenses and tarball hashes. They are not inside the
tarballs (a tarball cannot contain its own checksum); the maintainer
attaches them to the GitHub release. To verify tarballs downloaded
from npm:

1. Download the tarball(s) from the npm registry, for example with
   `npm pack @codekalakaars/vajra@<version>` (and likewise for the
   other packages), which fetches them using the integrity hash npm
   recorded at publish time.
2. Download `SHA256SUMS` from the corresponding GitHub release — a
   copy obtained independently of the tarballs themselves.
3. In the directory holding the tarballs, run `sha256sum -c SHA256SUMS`.
   Every line must report `OK`.
4. Open the SBOM and confirm it names the same five packages at the
   same version, with the hashes you just verified.

npm provenance is a separate, stronger signal — an attestation that a
package was built by a specific GitHub Actions workflow — but trusted
publishing is **not set up yet**, so locally published releases carry
no provenance attestation (the npm package page shows whether one
exists). Until it is set up, the checksums and SBOM above, plus npm's
own recorded integrity hash, are the verification available; they show
the tarball matches the verified build, and the SBOM shows what was
published, but neither substitutes for a provenance attestation once
maintainers enable one. See "Publishing with provenance" in
[docs/releasing.md](docs/releasing.md).

## Reporting a Vulnerability

Report it privately through GitHub: in this repository's **Security** tab,
choose **Report a vulnerability** (private vulnerability reporting,
<https://github.com/codekalakaars/vajra/security/advisories/new>). Do not
file a public issue.

You should receive a response within **6 business days**.

Please include the Vajra version or commit, the kernel and distribution,
whether restricted networking was on, the policy file if it matters, the
output of `vajra doctor --json` with any secrets, tokens and home-directory
paths stripped out, and the smallest reproduction you can make. Do not
include real credentials.

## Disclaimer

Vajra is experimental, pre-release software provided "as is," without warranty of any kind (see [LICENSE](LICENSE), Apache 2.0 Section 7). You run it at your own risk. The maintainers are not responsible for data loss, a sandbox escape, an agent doing something unwanted, or any other consequence of using it.
