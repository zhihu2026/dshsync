# Vendored `yaml` 2.9.1

The Desktop transaction code validates the pnpm lockfile with the `yaml`
package instead of a hand-written parser.

- Upstream: https://github.com/eemeli/yaml
- Version: 2.9.1
- License: ISC (see `LICENSE`)
- Source tarball: `https://registry.npmjs.org/yaml/-/yaml-2.9.1.tgz`
- Published SHA-512 integrity:
  `sha512-3NxN8+78OdzbT7C/WjGsyfPAtJaN3FNDsWxv7Y7mcDsT/oOmgW8BpyQQFFBnvZE3j9Y2Sdz1ULFLezL7Eb2yFw==`

The tarball was downloaded from the public npm registry and its SHA-512 was
verified against the integrity published in the registry metadata. The
upstream runtime distribution (`dist/`, `LICENSE`, and `util.js`) is retained
byte-for-byte: 76 upstream runtime files are unchanged. The upstream code was
not reformatted or rewritten. In particular, the trailing space in
`dist/doc/Document.js:129` is an upstream byte and is intentionally preserved;
it is the one expected `git diff --check` exception under this vendor tree.

`package.json` is a local packaging manifest, not an unchanged copy of the
published manifest. It retains only the runtime fields needed by this project
(`type: commonjs`, `main`, `exports`, version, and license); TypeScript
declaration files and the CLI entry are omitted because the runtime never
loads them. `NOTICE.md` is also local project metadata. No lifecycle script was
run.

When checking this repository, apply `git diff --check` to project-owned paths
and exclude `src/desktop/vendor/yaml/**`; the upstream trailing-space byte
above is an intentional vendor exception.
