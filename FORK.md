# Local fork

Cloned from https://github.com/xalor888/dsh-unlimited-retry (v4.0.1) and maintained here for DSH 0.3.

## What changed

- `package.json`: version `4.0.2`; `engines.dsh` `>=0.2.3-0 <0.3.0-0` → `^0.3.0-rc.1`. The old range excludes
  every 0.3 prerelease, so the bundle was skipped while the profile composed.
- `index.js`: `PLUGIN_VERSION` aligned to `4.0.2`; removed the stale `retryAllCodes` entry from
  `RETIRED_KEYS`. `retryAllCodes` is a live 4.x setting and must not emit the 2.0.0 "removed"
  warning; `terminalCodes` remains a supported 1.x alias for `excludeCodes`.
- `README.md`, `README.zh.md`, `package-lock.json`: compatibility table, DSH badge, lockfile
  version and engines metadata follow the fork.
- Source: no change to the retry decision path. The surfaces it uses all still exist in 0.3: the
  `agent/request-error` waterfall (payload still carries `provider`, `failure`, `retryPolicy`),
  `session/event`, `sessionProjections`, `webServer.register`, and the `settings` service.

## Verifying it mounted

Set `markerFile` to an absolute path in the profile patch config; the plugin writes one JSON
line there on mount:

```yaml
- id: unlimited-retry
  config:
    markerFile: /tmp/unlimited-retry-mount.json
```

The stats panel is served at `/unlimited-retry/stats` (401 without admission, which proves
the route mounted).
