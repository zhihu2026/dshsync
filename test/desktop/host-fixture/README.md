# Fixed-action Host fixture (test-only)

No generic command/file endpoint. One owner-only Remote method `run` performs one
fixed sequence in the running rc.5 Host: install fixture v1 from a verified file
tarball, reinstall the exact same version (generation proof), then replace it with
a broken-patch v2 and report the real M5 results and inventories. Build from the committed M5 source:

```bash
node test/desktop/host-fixture/build.mjs /tmp/m5-host-smoke
```

Install the printed tarball with the app's own CLI into an isolated
`DSH_HOME=<home>` (M8 layout: profile at `<home>/profiles/desktop`), launch the
isolated app with a disposable `--user-data-dir`, then call
`POST /api/m5hostsmoke/run` `{args:{}}` with the owner cookie. It writes no user
DSH/profile data.
