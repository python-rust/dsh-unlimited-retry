# Local fork

Cloned from https://github.com/xalor888/dsh-unlimited-retry (v4.0.1) and maintained here for DSH 0.3.

## What changed

- `package.json`: version `5.0.0`; `engines.dsh` `>=0.2.3-0 <0.3.0-0` → `^0.3.0-rc.1`. The old range excludes
  every 0.3 prerelease, so the bundle was skipped while the profile composed.
- `index.js`: `PLUGIN_VERSION` aligned to `5.0.0`. The retry decision path is unconditional:
  every failure that reaches the listener retries except `ABORTED` (and an already-aborted
  signal). The code allow-list, message classifier and exclusion list were removed;
  `retryCodes`, `retryAllCodes`, `classifyTransientFailures`, `excludeCodes` and `terminalCodes`
  mount from old configs with a removal warning and are rejected by the panel config route.
- `client.js`, `cordis.patch.yml`, `locale/*.json`, `README.md`, `README.zh.md`,
  `package-lock.json`: remove the scope controls and document version 5.0.0; DSH 0.3
  compatibility metadata follows the fork.
- Source compatibility: the surfaces it uses all still exist in 0.3: the `agent/request-error`
  waterfall (payload still carries `provider`, `failure`, `retryPolicy`), `session/event`,
  `sessionProjections`, `webServer.register`, and the `settings` service.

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
