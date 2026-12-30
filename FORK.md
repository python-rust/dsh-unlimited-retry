# Local fork

Cloned from https://github.com/xalor888/dsh-unlimited-retry (v4.0.1) and maintained here for DSH 0.4. Public fork: https://github.com/python-rust/dsh-unlimited-retry.

**Only DSH >= 0.4 is supported.** DSH 0.3 and earlier are out of scope for this fork from 5.1.0 on.

## 5.1.0 — DSH 0.4

- `package.json`: `engines.dsh` `^0.3.0-rc.1` → `^0.4.0-rc.1` (top-level `engines`, which is the only field the host's compatibility preflight reads); version `5.0.0` → `5.1.0`.
- `index.js`: the listener moved from `agent/request-error` (removed in 0.4, official guide v0.3.0-rc.4 item "agent/request-finish replaces agent/request-error") to `agent/request-finish`. The failure is read from `reason.failure` and only for finish kinds `error`/`aborted` — every other finish reason is delegated with `next()`, so successful attempts are never resent. The serving route is read from `config.provider` in place of the removed payload `provider` field.
- Retry semantics are unchanged: innermost listener, one chain per `(turn, step, provider)`, `ABORTED` never retried.
- `client.js`: unchanged. `@deepseek-ai/dsh-client-store` is still a seed module of the 0.4 Web frontend bundle, and the `slots`/`locale` services and the `settings.section` slot keep their previous shapes.
- Legacy compatibility branches removed (0.4 is the only runtime): the
  `ctx.sessionProjections` direct-property fallback next to `ctx.get()`, the
  `typeof ctx.inject === "function"` / `ctx.fiber !== undefined` feature
  sniffing around the `webServer` and `settings` injections, and their
  try/catch fallbacks. `package-lock.json` mirrors the new engines range.
- Tests updated to the 0.4 payload shape, plus a new test pinning that non-failure finish reasons (`stop`/`tool-calls`/`max-tokens`) are delegated, never resent.

## What changed in 5.0.0 (DSH 0.3 history)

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
