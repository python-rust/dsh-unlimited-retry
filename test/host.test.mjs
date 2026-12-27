/**
 * Unit tests for the retry decision path.
 *
 * The plugin is exercised through a fake Cordis context, so these tests assert
 * observable behaviour (what the listener returns, what it appends, how long it
 * waited) rather than internal function names.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DSH_PROFILE = process.env.DSH_PROFILE ?? "web";
process.env.DSH_PROFILE_DIR = process.env.DSH_PROFILE_DIR ?? `${process.env.HOME}/.dsh/profiles/web`;

const plugin = await import("../index.js");

/** Build a fake context that records registrations and lets a test fire events. */
function fakeContext(options = {}) {
  const listeners = new Map();
  const disposers = [];
  const services = new Map(Object.entries(options.services ?? {}));

  /** Cordis exposes services as context properties, so the double must too. */
  function serviceProps() {
    return Object.fromEntries(services);
  }

  function base() {
    return {
      logger: options.logger ?? { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      fiber: options.fiber ?? { entry: { options: { id: "unlimited-retry" } } },
      ...serviceProps(),
      on(event, listener) {
        listeners.set(event, listener);
        const off = () => listeners.delete(event);
        disposers.push(off);
        return off;
      },
      effect(create, label) {
        const dispose = create();
        const off = typeof dispose === "function" ? dispose : () => {};
        disposers.push(off);
        off.label = label;
        return off;
      },
      get(name) {
        return services.get(name);
      },
      inject(deps, callback) {
        if (deps.every((dep) => services.has(dep))) callback(makeChild());
        return { then: (fn) => Promise.resolve(fn?.()) };
      },
    };
  }

  /** Child context sharing the service table, used by the route branch. */
  function makeChild() {
    return base();
  }

  // A faithful-enough session-projection registry: state folds over the events
  // a session records, held per session in a Map the test can inspect.
  const projections = new Map();
  const projectionCells = new Map();
  services.set("sessionProjections", {
    register(definition) {
      projections.set(definition.key, definition);
      if (options.registrationFailure === true) {
        return Promise.reject(new Error("registration failed"));
      }
      // The shipped shape: a thenable delivering the retention handle. `stateOf` on the
      // handle is the only reader; the deprecated service-level reader is absent
      // so a regression that reaches for it fails loudly.
      const handle = {
        stateOf: (session) => {
          const id = session?.id ?? "unidentified-session";
          return projectionCells.get(id)?.get(definition.key) ?? definition.init();
        },
        readerFor: (session) => () => handle.stateOf(session),
      };
      const thenable = () => undefined;
      thenable.then = (onFulfilled, onRejected) => Promise.resolve(handle).then(onFulfilled, onRejected);
      thenable.catch = (onRejected) => Promise.resolve(handle).catch(onRejected);
      return thenable;
    },
    /** Fold one recorded event, the way the real registry drives its units. */
    fold(session, event) {
      const id = session?.id ?? "unidentified-session";
      if (!projectionCells.has(id)) projectionCells.set(id, new Map());
      const cell = projectionCells.get(id);
      for (const [key, definition] of projections) {
        const previous = cell.get(key) ?? definition.init();
        cell.set(key, definition.apply(previous, event));
      }
    },
  });

  const ctx = base();

  return {
    ctx,
    listeners,
    services,
    fire(event, ...args) {
      const listener = listeners.get(event);
      assert.ok(listener, `no listener registered for ${event}`);
      return listener(...args);
    },
    async dispose() {
      for (const off of [...disposers].reverse()) await off();
      disposers.length = 0;
    },
  };
}

/** A minimal agent double whose session records appended events. */
/**
 * @param id - session identity.
 * @param projection - projection registry to fold, when one is available.
 * @param emit - dispatcher for `session/event`, matching the real Session.
 */
function fakeAgent(id = "session-1", projection, emit) {
  const appended = [];
  const session = {
    id,
    append(type, data) {
      appended.push({ type, data });
      const event = { type, data };
      // The real Session both drives registered projections and emits
      // `session/event`. A double that did only one of the two would silently
      // pass the projection path and fail the fallback path.
      projection?.fold(session, event);
      emit?.(session, event);
      return { seq: appended.length };
    },
  };
  return { id, appended, session };
}

/** One finished failed attempt, in the 0.4 `agent/request-finish` shape. */
function failurePayload(code = "TRANSPORT", extra = {}) {
  return {
    agent: fakeAgent("session-1", extra.projection),
    turn: 1,
    step: 1,
    attemptId: 1,
    config: { provider: "deepseek", model: "deepseek-chat" },
    reason: {
      kind: code === "ABORTED" ? "aborted" : "error",
      failure: { message: `boom: ${code}`, code, ...extra },
    },
    retryPolicy: undefined,
    signal: new AbortController().signal,
  };
}

test("module exports the Cordis function-plugin shape", () => {
  assert.equal(plugin.name, "unlimited-retry");
  assert.equal(typeof plugin.apply, "function");
});

// `Config` is built from the schemastery copy that ships with the Harness,
// reached through DSH_PROFILE_DIR (which dsh-shell-env sets at runtime). A bare
// checkout has neither, so these two skip there instead of failing — the
// defaults they assert are also pinned by cordis.patch.yml and checked on every
// run by the bundle suite.
const schemaSkip = plugin.Config === undefined
  ? "no Harness schemastery resolvable; set DSH_PROFILE_DIR to exercise the schema"
  : false;
const schemaTest = (title, fn) => (schemaSkip === false ? test(title, fn) : test.skip(title, fn));

schemaTest("Config is a native schema with defaults and nullable retry limits", () => {
  assert.ok(plugin.Config, "Config must exist when schemastery is resolvable");
  assert.equal(plugin.Config[Symbol.for("schemastery")], true);
  assert.equal(typeof plugin.Config.type, "string");
  const result = plugin.Config["~standard"].validate({});
  assert.equal(result.issues, undefined);
  assert.deepEqual(result.value, {
    autoRetry: true,
    initialDelayMs: 1000,
    maxDelayMs: 60000,
    jitterRatio: 0.2,
    retryWithoutProviderPolicy: true,
    recordSessionEvents: true,
    log: true,
  });
  assert.equal(result.value.maxRetriesPerTurn, undefined, "the schema must preserve missing separately from explicit null");
  const unlimited = plugin.Config["~standard"].validate({ maxRetriesPerTurn: null });
  assert.equal(unlimited.issues, undefined);
  assert.equal(unlimited.value.maxRetriesPerTurn, null, "an explicit null means no turn ceiling");
});

schemaTest("Config rejects a zero attempt limit instead of silently accepting it", () => {
  const result = plugin.Config["~standard"].validate({ maxAttempts: 0 });
  assert.ok(result.issues?.length > 0, "maxAttempts 0 must be a validation error");
});

test("a failure nobody recovered is retried", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const action = await fake.fire("agent/request-finish", failurePayload(), async () => undefined);
  assert.deepEqual(action, { kind: "retry" });
  await fake.dispose();
});

test("a downstream recovery keeps ownership", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const action = await fake.fire("agent/request-finish", failurePayload(), async () => ({ kind: "retry" }));
  assert.deepEqual(action, { kind: "retry" });
  // It delegated instead of waiting on its own schedule.
  await fake.dispose();
});

test("autoRetry:false leaves failures terminal", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { autoRetry: false });

  const action = await fake.fire("agent/request-finish", failurePayload(), async () => undefined);
  assert.equal(action, undefined);
  await fake.dispose();
});

test("removed excludeCodes config no longer stops a retry", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { excludeCodes: ["AUTH"], initialDelayMs: 1, maxDelayMs: 2 });

  const payload = failurePayload("AUTH");
  const action = await fake.fire("agent/request-finish", payload, async () => undefined);
  assert.deepEqual(action, { kind: "retry" });
  assert.equal(payload.agent.appended.length, 2, "the retry is scheduled and started");
  await fake.dispose();
});

test("durable events bracket the wait in the documented order", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const payload = failurePayload("RATE_LIMIT");
  const action = await fake.fire("agent/request-finish", payload, async () => undefined);
  assert.deepEqual(action, { kind: "retry" });

  const types = payload.agent.appended.map((entry) => entry.type);
  assert.deepEqual(types, ["llm/retry", "llm/retry-started"]);

  const scheduled = payload.agent.appended[0].data;
  assert.equal(scheduled.mode, "always", "an unbounded budget renders as unbounded in the chat surface");
  assert.equal(scheduled.policyKey, "unlimited-retry");
  assert.ok(scheduled.delayMs >= 1 && scheduled.delayMs <= 2);
  assert.equal(scheduled.failure.code, "RATE_LIMIT");
  assert.equal(scheduled.retry, 1);
  assert.equal(payload.agent.appended[1].data.retryId, scheduled.retryId);
});

test("recordSessionEvents:false writes no session events", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { recordSessionEvents: false, initialDelayMs: 1, maxDelayMs: 2 });

  const payload = failurePayload();
  const action = await fake.fire("agent/request-finish", payload, async () => undefined);
  assert.deepEqual(action, { kind: "retry" });
  assert.equal(payload.agent.appended.length, 0);
  await fake.dispose();
});

test("a provider-requested delay is honoured but clamped by maxDelayMs", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 });

  const payload = failurePayload("RATE_LIMIT", { providerRetryAfterMs: 60_000 });
  const action = await fake.fire("agent/request-finish", payload, async () => undefined);
  assert.deepEqual(action, { kind: "retry" });
  assert.equal(payload.agent.appended[0].data.delayMs, 5, "the provider hint cannot exceed the ceiling");
  await fake.dispose();
});

test("maxAttempts bounds this plugin and then delegates", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { maxAttempts: 2, initialDelayMs: 1, maxDelayMs: 2 });

  const agent = fakeAgent("session-1", fake.services.get("sessionProjections"));
  const payload = () => ({
    ...failurePayload(),
    agent,
  });

  assert.deepEqual(await fake.fire("agent/request-finish", payload(), async () => undefined), { kind: "retry" });
  assert.deepEqual(await fake.fire("agent/request-finish", payload(), async () => undefined), { kind: "retry" });
  assert.equal(await fake.fire("agent/request-finish", payload(), async () => undefined), undefined);
  await fake.dispose();
});

test("an aborted turn cancels the wait and never reports a retry", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 5_000, maxDelayMs: 5_000, jitterRatio: 0 });

  const controller = new AbortController();
  const payload = { ...failurePayload(), signal: controller.signal };
  const pending = fake.fire("agent/request-finish", payload, async () => undefined);
  setTimeout(() => controller.abort(), 10);

  const action = await pending;
  assert.equal(action, undefined, "an aborted wait must not claim the retry");
  const types = payload.agent.appended.map((entry) => entry.type);
  assert.deepEqual(types, ["llm/retry"], "the scheduled record survives, the started record does not");
  await fake.dispose();
});

test("retryWithoutProviderPolicy:false skips failures with no policy", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { retryWithoutProviderPolicy: false, initialDelayMs: 1, maxDelayMs: 2 });

  const action = await fake.fire("agent/request-finish", failurePayload(), async () => undefined);
  assert.equal(action, undefined);
  await fake.dispose();
});

test("a new step restarts the ladder instead of continuing at the ceiling", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 });

  const projection = fake.services.get("sessionProjections");
  const emit = (session, event) => fake.listeners.get("session/event")?.(session, event);
  const agent = fakeAgent("session-1", projection, emit);
  await fake.fire("agent/request-finish", { ...failurePayload(), agent }, async () => undefined);
  await fake.fire("agent/request-finish", { ...failurePayload(), agent }, async () => undefined);
  assert.equal(agent.appended.at(-1).data.retry, 2);

  // A new step begins: the recorded boundary resets the folded ladder.
  agent.session.append("step/start", { turn: 2, step: 1 });
  await fake.fire("agent/request-finish", { ...failurePayload(), agent }, async () => undefined);
  assert.equal(agent.appended.at(-1).data.retry, 1, "attempt numbering restarts per step");
  await fake.dispose();
});

test("removed retry-scope config keys are ignored and reported", async () => {
  const warnings = [];
  const fake = fakeContext({
    logger: {
      info: () => {},
      warn: (message) => warnings.push(String(message)),
      error: () => {},
      debug: () => {},
    },
  });
  // A stale profile patch still mounts, but every old scope key is reported as
  // removed so the operator knows it no longer narrows what gets retried.
  plugin.apply(fake.ctx, {
    retryAllCodes: true,
    retryCodes: ["TRANSPORT"],
    excludeCodes: ["AUTH"],
    classifyTransientFailures: false,
    terminalCodes: ["AUTH"],
    initialDelayMs: 1,
    maxDelayMs: 2,
  });

  assert.ok(
    warnings.some((line) => line.includes("terminalCodes was removed in 5.0.0")),
    "terminalCodes is reported as removed",
  );
  assert.ok(
    warnings.some((line) => line.includes("excludeCodes was removed in 5.0.0")),
    "excludeCodes is reported as removed",
  );
  assert.ok(warnings.some((line) => line.includes("retryCodes was removed in 5.0.0")));
  assert.ok(warnings.some((line) => line.includes("classifyTransientFailures was removed in 5.0.0")));

  const action = await fake.fire("agent/request-finish", failurePayload("AUTH"), async () => undefined);
  assert.deepEqual(action, { kind: "retry" }, "the removed keys no longer narrow the scope");
  await fake.dispose();
});

test("dispose aborts in-flight recovery and stops retrying", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 5_000, maxDelayMs: 5_000, jitterRatio: 0 });

  const payload = failurePayload();
  const pending = fake.fire("agent/request-finish", payload, async () => undefined);

  // Wait until the scheduled record has landed, so the test observes an actual
  // in-flight wait rather than racing the listener's first await.
  for (let tick = 0; tick < 50 && payload.agent.appended.length === 0; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(payload.agent.appended.length, 1, "the wait was scheduled");

  await fake.dispose();

  assert.equal(await pending, undefined, "a disposed plugin claims no retry");
  assert.deepEqual(
    payload.agent.appended.map((entry) => entry.type),
    ["llm/retry"],
    "the cancelled wait never reports that it started",
  );
});

test("the stats endpoint reports the live read model", async () => {
  const routes = new Map();
  const fake = fakeContext({
    services: {
      webServer: {
        register(route) {
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      },
    },
  });
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  assert.ok(routes.has("/unlimited-retry/stats"));

  const response = captureResponse();
  routes.get("/unlimited-retry/stats").handler(fakeRequest("GET"), response.res);
  assert.equal(response.status, 200);
  const body = JSON.parse(response.text());
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.plugin.name, "unlimited-retry");
  assert.equal(body.config.maxAttempts, null);
  assert.equal(body.config.maxRetriesPerTurn, 40, "an omitted turn ceiling keeps its runtime default");
  assert.equal(body.capabilities.unlimited, true);
  assert.equal(body.config.retryCodes, undefined, "removed scope keys stay out of the read model");
  assert.ok(Array.isArray(body.ladder) && body.ladder.length > 0);
  await fake.dispose();
});

test("the stats endpoint answers HEAD and rejects other methods", async () => {
  const routes = new Map();
  const fake = fakeContext({
    services: { webServer: { register: (route) => (routes.set(route.path, route), () => {}) } },
  });
  plugin.apply(fake.ctx, {});

  const route = routes.get("/unlimited-retry/stats");
  const head = captureResponse();
  route.handler(fakeRequest("HEAD"), head.res);
  assert.equal(head.status, 200);
  assert.equal(head.text(), "");

  const post = captureResponse();
  route.handler(fakeRequest("POST"), post.res);
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, "GET, HEAD");
  await fake.dispose();
});

test("every panel route declares the Host-owned browser admission", async () => {
  const routes = new Map();
  const fake = fakeContext({
    services: { webServer: { register: (route) => (routes.set(route.path, route), () => {}) } },
  });
  plugin.apply(fake.ctx, {});

  // The shipped WebServer admits a route before its handler through webserver/authorize.
  // The handler must not re-check a removed `connection.requestRejection`: doing
  // that refused every panel write with "no admission service".
  for (const pathname of ["/unlimited-retry/stats", "/unlimited-retry/config", "/unlimited-retry/reset"]) {
    assert.equal(routes.get(pathname)?.auth, "required", pathname);
  }
  await fake.dispose();
});

test("config writes go through the config editor for an addressable row", async () => {
  const routes = new Map();
  const edits = [];
  const entry = { options: { id: "unlimited-retry", name: "dsh-unlimited-retry" } };
  const fake = fakeContext({
    services: {
      webServer: { register: (route) => (routes.set(route.path, route), () => {}) },
      configEditor: {
        entries: () => [entry],
        edit: async (target, change) => {
          edits.push({ target, next: change({ autoRetry: true, maxAttempts: null }, {}) });
        },
      },
    },
  });
  plugin.apply(fake.ctx, {});

  const response = captureResponse();
  await routes.get("/unlimited-retry/config").handler(
    fakeRequest("POST", { "content-type": "application/json" }, JSON.stringify({ autoRetry: false, maxAttempts: 7 })),
    response.res,
  );
  assert.equal(response.status, 200);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].target, entry);
  assert.equal(edits[0].next.autoRetry, false);
  assert.equal(edits[0].next.maxAttempts, 7);
  await fake.dispose();
});

test("the panel's whole policy body is validated field by field", async () => {
  const routes = new Map();
  let written;
  const fake = fakeContext({
    services: {
      webServer: { register: (route) => (routes.set(route.path, route), () => {}) },
      configEditor: {
        entries: () => [{ options: { id: "unlimited-retry" } }],
        edit: async (_entry, change) => {
          written = change({}, {});
        },
      },
    },
  });
  plugin.apply(fake.ctx, {});

  // This is exactly the body the panel submits. Every key it carries must be
  // validated and written; a key that is merely known but never built here is
  // silently dropped, which is how "retry every code" could look applied in the
  // UI while the Host still ran with its old scope.
  const body = {
    autoRetry: true,
    maxAttempts: null,
    initialDelayMs: 1000,
    maxDelayMs: 60000,
    jitterRatio: 0.2,
    retryWithoutProviderPolicy: true,
    maxRetriesPerTurn: 18,
    recordSessionEvents: true,
  };
  const response = captureResponse();
  await routes.get("/unlimited-retry/config").handler(
    fakeRequest("POST", { "content-type": "application/json" }, JSON.stringify(body)),
    response.res,
  );
  assert.equal(response.status, 200);
  for (const [key, value] of Object.entries(body)) {
    assert.deepEqual(written[key], value, `${key} must be written, not ignored`);
  }
  await fake.dispose();
});

test("a config patch with an unknown key is rejected before any write", async () => {
  const routes = new Map();
  let edits = 0;
  const fake = fakeContext({
    services: {
      webServer: { register: (route) => (routes.set(route.path, route), () => {}) },
      configEditor: { entries: () => [{ options: { id: "unlimited-retry" } }], edit: async () => { edits += 1; } },
    },
  });
  plugin.apply(fake.ctx, {});

  const response = captureResponse();
  await routes.get("/unlimited-retry/config").handler(
    fakeRequest("POST", { "content-type": "application/json" }, JSON.stringify({ retryEveryCode: true })),
    response.res,
  );
  assert.equal(response.status, 400);
  assert.equal(JSON.parse(response.text()).code, "unknown-key");
  assert.equal(edits, 0);
  await fake.dispose();
});

test("removed policy keys are rejected by the config route", async () => {
  const routes = new Map();
  let edits = 0;
  const fake = fakeContext({
    services: {
      webServer: { register: (route) => (routes.set(route.path, route), () => {}) },
      configEditor: {
        entries: () => [{ options: { id: "unlimited-retry" } }],
        edit: async () => { edits += 1; },
      },
    },
  });
  plugin.apply(fake.ctx, {});

  for (const body of [
    { resetToRecommendedExcludes: true },
    { retryCodes: ["TRANSPORT"] },
    { retryAllCodes: true },
    { classifyTransientFailures: false },
    { excludeCodes: ["AUTH"] },
  ]) {
    const response = captureResponse();
    await routes.get("/unlimited-retry/config").handler(
      fakeRequest("POST", { "content-type": "application/json" }, JSON.stringify(body)),
      response.res,
    );
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(JSON.parse(response.text()).code, "unknown-key");
  }
  assert.equal(edits, 0, "a removed key must never reach the config editor");
  await fake.dispose();
});

test("reset clears the counters it is asked to clear", async () => {
  const routes = new Map();
  const fake = fakeContext({
    services: {
      webServer: { register: (route) => (routes.set(route.path, route), () => {}) },
    },
  });
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  // Produce one counted retry, so a reset has something observable to clear.
  await fake.fire("agent/request-finish", failurePayload(), async () => undefined);
  const before = captureResponse();
  routes.get("/unlimited-retry/stats").handler(fakeRequest("GET"), before.res);
  assert.ok(JSON.parse(before.text()).stats.totalRetries >= 1);

  const route = routes.get("/unlimited-retry/reset");
  const refused = captureResponse();
  await route.handler(fakeRequest("POST", { "content-type": "application/json" }, JSON.stringify({})), refused.res);
  assert.equal(refused.status, 400);
  assert.equal(JSON.parse(refused.text()).code, "confirmation-required");

  const accepted = captureResponse();
  await route.handler(
    fakeRequest("POST", { "content-type": "application/json" }, JSON.stringify({ confirm: true })),
    accepted.res,
  );
  assert.equal(accepted.status, 200);
  assert.equal(JSON.parse(accepted.text()).stats.totalRetries, 0);

  const after = captureResponse();
  routes.get("/unlimited-retry/stats").handler(fakeRequest("GET"), after.res);
  const cleared = JSON.parse(after.text()).stats;
  assert.equal(cleared.totalRetries, 0);
  assert.deepEqual(cleared.byCode, []);
  assert.deepEqual(cleared.recent, []);
  await fake.dispose();
});

test("non-JSON config bodies are refused with 415", async () => {
  const routes = new Map();
  const fake = fakeContext({
    services: {
      webServer: { register: (route) => (routes.set(route.path, route), () => {}) },
    },
  });
  plugin.apply(fake.ctx, {});

  const response = captureResponse();
  await routes.get("/unlimited-retry/config").handler(
    fakeRequest("POST", { "content-type": "text/plain" }, "autoRetry=false"),
    response.res,
  );
  assert.equal(response.status, 415);
  await fake.dispose();
});

test("an oversized config body is refused with 413", async () => {
  const routes = new Map();
  const fake = fakeContext({
    services: {
      webServer: { register: (route) => (routes.set(route.path, route), () => {}) },
    },
  });
  plugin.apply(fake.ctx, {});

  const response = captureResponse();
  const huge = JSON.stringify({ excludeCodes: ["x".repeat(9000)] });
  await routes.get("/unlimited-retry/config").handler(
    fakeRequest("POST", { "content-type": "application/json" }, huge),
    response.res,
  );
  assert.equal(response.status, 413);
  await fake.dispose();
});

test("counters survive a plugin reload", async () => {
  const first = fakeContext();
  plugin.apply(first.ctx, { initialDelayMs: 1, maxDelayMs: 2 });
  await first.fire("agent/request-finish", failurePayload(), async () => undefined);
  await first.dispose();

  // A second mount in the same process reads the same shared counters.
  const second = fakeContext({
    services: { webServer: { register: (route) => (route.path === "/unlimited-retry/stats" ? (secondRoute = route, () => {}) : () => {}) } },
  });
  let secondRoute;
  plugin.apply(second.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const response = captureResponse();
  secondRoute.handler(fakeRequest("GET"), response.res);
  const body = JSON.parse(response.text());
  assert.ok(body.stats.totalRetries >= 1, "counters are process-wide, not per mount");
  assert.ok(body.plugin.mounts >= 2);
  await second.dispose();
});

/** Minimal HTTP response double. */
function captureResponse() {
  const chunks = [];
  const capture = {
    status: 0,
    headers: {},
    res: {
      writeHead(status, headers) {
        capture.status = status;
        capture.headers = headers ?? {};
        return capture.res;
      },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.from(chunk));
      },
    },
    text() {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
  return capture;
}

/** Minimal HTTP request double that streams an optional body. */
function fakeRequest(method, headers = {}, body) {
  const stream = (async function* generate() {
    if (body !== undefined) yield Buffer.from(body);
  })();
  return { method, headers, [Symbol.asyncIterator]: () => stream };
}

// ---------------------------------------------------------------------------
// Cancellation is not a fault.
//
// `dsh-llm` produces an `aborted` finish when `signal.aborted || code ===
// "ABORTED"`, so an ABORTED failure reaches this listener with the loop signal
// still live. Retrying it would re-run work the user cancelled — forever, under
// an unbounded budget. These tests pin the guard at every level it can be
// reached from.
// ---------------------------------------------------------------------------

test("a cancelled request is never retried", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { maxAttempts: null, initialDelayMs: 1, maxDelayMs: 2 });

  const payload = failurePayload("ABORTED");
  const action = await fake.fire("agent/request-finish", payload, async () => undefined);
  assert.equal(action, undefined, "a cancellation must not be retried");
  assert.equal(payload.agent.appended.length, 0, "and must not be reported as a retry");
  await fake.dispose();
});

test("the cancellation guard ignores case and surrounding whitespace", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  for (const spelling of ["ABORTED", "aborted", "Aborted", " ABORTED ", "\taborted\n"]) {
    const action = await fake.fire(
      "agent/request-finish",
      failurePayload(spelling),
      async () => undefined,
    );
    assert.equal(action, undefined, `"${spelling}" must be recognised as a cancellation`);
  }
  await fake.dispose();
});

test("a code merely starting with ABORT is not treated as a cancellation", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const action = await fake.fire("agent/request-finish", failurePayload("ABORT_WATCHDOG_EXPIRED"), async () => undefined);
  assert.deepEqual(action, { kind: "retry" }, "the guard is an exact match, not a prefix test");
  await fake.dispose();
});

test("a failure whose message looks permanent is still retried", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const action = await fake.fire("agent/request-finish", failurePayload("AUTH", {
    message: "unauthorized: invalid api key",
  }), async () => undefined);
  assert.deepEqual(action, { kind: "retry" }, "no code or message is classified as terminal");
  await fake.dispose();
});

test("a cancelled request is counted as terminal, not as a silent no-op", async () => {
  const routes = new Map();
  const fake = fakeContext({
    services: { webServer: { register: (route) => (routes.set(route.path, route), () => {}) } },
  });
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  // Counters are process-wide, so read deltas rather than absolutes.
  const read = () => {
    const response = captureResponse();
    routes.get("/unlimited-retry/stats").handler(fakeRequest("GET"), response.res);
    return JSON.parse(response.text()).stats;
  };
  const terminalFor = (stats, code) => stats.terminalSeen.find((row) => row.code === code)?.count ?? 0;

  const before = read();
  await fake.fire("agent/request-finish", failurePayload("aborted"), async () => undefined);
  const after = read();

  assert.equal(after.totalRetries, before.totalRetries, "a cancellation performs no retry");
  assert.equal(terminalFor(after, "ABORTED") - terminalFor(before, "ABORTED"), 1,
    "the panel must show that the cancellation was declined");
  await fake.dispose();
});

test("a submission with no usable session identity keeps one stable ladder", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { maxAttempts: 2, initialDelayMs: 1, maxDelayMs: 2 });

  // No session id anywhere: the ladder must still be shared, not per-call, or
  // maxAttempts could never be reached. This session has no `id`, so both the
  // projection and the fallback collapse to one fixed key.
  const projection = fake.services.get("sessionProjections");
  const session = { append(type, data) { projection.fold(session, { type, data }); } };
  const payload = { ...failurePayload(), agent: { session } };
  assert.deepEqual(await fake.fire("agent/request-finish", payload, async () => undefined), { kind: "retry" });
  assert.deepEqual(await fake.fire("agent/request-finish", payload, async () => undefined), { kind: "retry" });
  assert.equal(await fake.fire("agent/request-finish", payload, async () => undefined), undefined);
  await fake.dispose();
});

// ---------------------------------------------------------------------------
// Ladder lifecycle.
//
// The ladder is per step, and it must stay per step under every configuration.
// A ladder that never resets turns `maxAttempts` into a per-session lifetime cap,
// which is a far sharper failure than it looks: one capped step would leave the
// session permanently unable to retry.
// ---------------------------------------------------------------------------

test("the ladder resets per step even with session events turned off", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, {
    maxAttempts: 2,
    initialDelayMs: 1,
    maxDelayMs: 2,
    recordSessionEvents: false,
  });

  const agent = fakeAgent("session-1");
  const fire = () => fake.fire("agent/request-finish", { ...failurePayload(), agent }, async () => undefined);

  assert.deepEqual(await fire(), { kind: "retry" });
  assert.deepEqual(await fire(), { kind: "retry" });
  assert.equal(await fire(), undefined, "the cap is reached within this step");

  // A new step is a new request series. The real Session dispatches
  // `session/event` as it records, so the double must too.
  agent.session.append("step/start", { turn: 2, step: 1 });
  const onSessionEvent = fake.listeners.get("session/event");
  assert.ok(onSessionEvent, "the fallback ladder must observe session boundaries");
  onSessionEvent(agent.session, { type: "step/start" });
  assert.deepEqual(await fire(), { kind: "retry" }, "the cap applies per step, not per session");
  await fake.dispose();
});

test("ladders do not accumulate one entry per session", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, {
    initialDelayMs: 1,
    maxDelayMs: 1,
    recordSessionEvents: false,
    maxAttempts: 2,
  });

  // 400 distinct sessions is far past the fallback bound; the point is that the
  // plugin keeps working and does not hold an entry per session forever.
  for (let index = 0; index < 400; index += 1) {
    const agent = fakeAgent(`session-${index}`);
    const action = await fake.fire(
      "agent/request-finish",
      { ...failurePayload(), agent, signal: new AbortController().signal },
      async () => undefined,
    );
    assert.deepEqual(action, { kind: "retry" });
  }
  await fake.dispose();
});

test("concurrent waits in one step each get their own attempt number", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const projection = fake.services.get("sessionProjections");
  const agent = fakeAgent("session-1", projection);
  const fire = () => fake.fire("agent/request-finish", { ...failurePayload(), agent }, async () => undefined);

  const [first, second] = await Promise.all([fire(), fire()]);
  assert.deepEqual(first, { kind: "retry" });
  assert.deepEqual(second, { kind: "retry" });

  const attempts = agent.appended
    .filter((entry) => entry.type === "llm/retry")
    .map((entry) => entry.data.retry)
    .sort((a, b) => a - b);
  assert.deepEqual(attempts, [1, 2], "two concurrent waits are attempts 1 and 2, not both 1");
  await fake.dispose();
});

// ---------------------------------------------------------------------------
// Hostile and malformed input.
//
// This listener sits in a waterfall the agent loop awaits with no catch of its
// own, so an exception here would replace the provider's real failure with a
// TypeError and lose the error the user needed to see. Every field is treated as
// untrusted.
// ---------------------------------------------------------------------------

test("a malformed failure is delegated, never thrown from the waterfall", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const signal = new AbortController().signal;
  const session = { id: "s", append: () => {} };
  const hostile = [
    null,
    undefined,
    {},
    { agent: { session }, reason: null, signal },
    { agent: { session }, reason: "boom", signal },
    { agent: { session }, reason: 42, signal },
    { agent: { session }, reason: { kind: "error" }, signal },
    { agent: { session }, reason: { kind: "error", failure: null }, signal },
    { agent: { session }, reason: { kind: "aborted", failure: "boom" }, signal },
    { agent: null, reason: { kind: "error", failure: { code: "TRANSPORT" } }, signal },
    { agent: "not-an-agent", reason: { kind: "error", failure: { code: "TRANSPORT" } }, signal },
    { agent: { session }, reason: { kind: "error", failure: { message: "x", code: 42 } }, signal },
    { agent: { session }, reason: { kind: "error", failure: { message: "x", code: "" } }, signal },
    { agent: { session }, reason: { kind: "error", failure: { message: "x", code: "TRANSPORT" } } },
    { agent: { session }, reason: { kind: "error", failure: { message: "x", code: "TRANSPORT" } }, signal: null },
    { agent: { session }, config: null, reason: { kind: "error", failure: { message: "x", code: "TRANSPORT" } }, signal },
  ];

  for (const payload of hostile) {
    const action = await fake.fire("agent/request-finish", payload, async () => undefined);
    assert.ok(
      action === undefined || action?.kind === "retry",
      `payload ${JSON.stringify(payload)} produced ${JSON.stringify(action)}`,
    );
  }
  await fake.dispose();
});

test("a finished attempt that did not fail is delegated, never resent", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  // `agent/request-finish` fires for every attempt. Answering a success with
  // `{ kind: "retry" }` would discard and resend it without end, so every
  // reason this plugin does not own must come back as the delegated decision.
  for (const reason of [{ kind: "stop" }, { kind: "tool-calls" }, { kind: "max-tokens", maxTokens: 4096 }]) {
    const payload = { ...failurePayload(), reason };
    const action = await fake.fire("agent/request-finish", payload, async () => undefined);
    assert.equal(action, undefined, `${reason.kind} must be delegated, not retried`);
    assert.equal(payload.agent.appended.length, 0, "and no retry event is recorded");
  }
  await fake.dispose();
});

test("an absurd provider delay cannot escape the ceiling", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 });

  for (const providerRetryAfterMs of [1e15, Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY, -5, Number.NaN]) {
    const payload = failurePayload("RATE_LIMIT", { providerRetryAfterMs });
    const action = await fake.fire("agent/request-finish", payload, async () => undefined);
    assert.deepEqual(action, { kind: "retry" });
    const recorded = payload.agent.appended[0].data.delayMs;
    assert.ok(
      Number.isFinite(recorded) && recorded >= 1 && recorded <= 5,
      `providerRetryAfterMs ${providerRetryAfterMs} produced delay ${recorded}`,
    );
  }
  await fake.dispose();
});

test("a failing config editor is reported, not thrown out of the route", async () => {
  const routes = new Map();
  const fake = fakeContext({
    services: {
      webServer: { register: (route) => (routes.set(route.path, route), () => {}) },
      configEditor: {
        entries() {
          throw new Error("entries exploded");
        },
        edit() {
          throw new Error("edit exploded");
        },
      },
    },
  });
  plugin.apply(fake.ctx, {});

  // The read model must survive an unusable editor and simply report read-only.
  const stats = captureResponse();
  routes.get("/unlimited-retry/stats").handler(fakeRequest("GET"), stats.res);
  assert.equal(stats.status, 200);

  const write = captureResponse();
  await routes.get("/unlimited-retry/config").handler(
    fakeRequest("POST", { "content-type": "application/json" }, JSON.stringify({ autoRetry: false })),
    write.res,
  );
  // 409 is the specific answer: the row could not be resolved, which is a
  // different condition from a malformed patch (400).
  assert.ok(write.status === 400 || write.status === 409, `unexpected status ${write.status}`);
  assert.match(JSON.parse(write.text()).code, /bad-request|not-addressable|no-editor/);
  await fake.dispose();
});

// ---------------------------------------------------------------------------
// Configuration is a promise, not a hint.
//
// `maxDelayMs` is the only setting that bounds an otherwise unbounded budget.
// Clamping it upward to accommodate another field would silently break the one
// guarantee an operator can rely on, and coercing a cleared field with Number()
// would turn "unset" into zero.
// ---------------------------------------------------------------------------

test("maxDelayMs wins a conflict with an oversized initialDelayMs", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 90_000, maxDelayMs: 10, jitterRatio: 0 });

  const payload = failurePayload();
  const action = await fake.fire("agent/request-finish", payload, async () => undefined);
  assert.deepEqual(action, { kind: "retry" });
  assert.ok(
    payload.agent.appended[0].data.delayMs <= 10,
    `the ceiling must hold, got ${payload.agent.appended[0].data.delayMs}`,
  );
  await fake.dispose();
});

test("every delay stays within the ceiling across a full ladder", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 50_000, maxDelayMs: 25, jitterRatio: 1 });

  const payload = failurePayload();
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await fake.fire("agent/request-finish", payload, async () => undefined);
  }
  const delays = payload.agent.appended
    .filter((entry) => entry.type === "llm/retry")
    .map((entry) => entry.data.delayMs);
  assert.equal(delays.length, 6);
  for (const delay of delays) {
    assert.ok(Number.isFinite(delay) && delay >= 1 && delay <= 25, `delay out of bounds: ${delay}`);
  }
  await fake.dispose();
});

test("a cleared numeric field falls back to its default instead of zero", async () => {
  const fake = fakeContext();
  // Number(null), Number("") and Number(false) are all 0; treating them as a
  // configured zero would busy-loop instead of backing off.
  plugin.apply(fake.ctx, { initialDelayMs: null, maxDelayMs: "", jitterRatio: false });

  const payload = failurePayload();
  const action = await fake.fire("agent/request-finish", payload, async () => undefined);
  assert.deepEqual(action, { kind: "retry" });
  const delay = payload.agent.appended[0].data.delayMs;
  // Default initial delay is 1000 with 20% jitter, so anything in the hundreds.
  assert.ok(delay >= 500, `an absent delay must take the default, got ${delay}`);
  await fake.dispose();
});

// ---------------------------------------------------------------------------
// Projection reader and retry-chain identity.
//
// The shipped registry returns one handle from `register`, and the Session format keys one
// retry chain by (turn, step, provider, policyKey). A new step must therefore
// start at attempt 1 with a fresh retryId; keeping the earlier identity writes a
// log the loader later refuses to open (issue #1).
// ---------------------------------------------------------------------------

test("the registry handle drives the ladder, and a new step mints a fresh chain", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2, maxAttempts: 2 });

  const projection = fake.services.get("sessionProjections");
  const emit = (session, event) => fake.listeners.get("session/event")?.(session, event);
  const agent = fakeAgent("handle-1", projection, emit);

  const pass = (step) => fake.fire(
    "agent/request-finish",
    { ...failurePayload(), agent, turn: 1, step },
    async () => undefined,
  );

  assert.deepEqual(await pass(1), { kind: "retry" });
  assert.deepEqual(await pass(1), { kind: "retry" });
  assert.equal(await pass(1), undefined, "the handle-backed ladder still enforces maxAttempts");

  const first = agent.appended.filter((event) => event.type === "llm/retry");
  assert.equal(first.length, 2);
  assert.equal(first[0].data.retry, 1);
  assert.equal(first[1].data.retry, 2);
  assert.equal(first[0].data.retryId, first[1].data.retryId, "one chain keeps one retryId");

  agent.session.append("step/start", { turn: 1, step: 2 });
  assert.deepEqual(await pass(2), { kind: "retry" });
  const next = agent.appended.filter((event) => event.type === "llm/retry").at(-1);
  assert.equal(next.data.retry, 1, "a new chain starts at attempt 1");
  assert.equal(next.data.step, 2);
  assert.notEqual(next.data.retryId, first[0].data.retryId, "and must not reuse the previous chain identity");
  await fake.dispose();
});

test("a provider change inside one step starts a new chain", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 });

  const projection = fake.services.get("sessionProjections");
  const agent = fakeAgent("provider-chain", projection);
  const fire = (provider) => fake.fire(
    "agent/request-finish",
    { ...failurePayload(), agent, config: { provider, model: "mock" } },
    async () => undefined,
  );

  assert.deepEqual(await fire("alpha"), { kind: "retry" });
  assert.deepEqual(await fire("beta"), { kind: "retry" });
  const retries = agent.appended.filter((event) => event.type === "llm/retry");
  assert.equal(retries[0].data.provider, "alpha");
  assert.equal(retries[1].data.provider, "beta");
  assert.equal(retries[1].data.retry, 1, "a new provider is a new policy chain");
  assert.notEqual(retries[1].data.retryId, retries[0].data.retryId);
  await fake.dispose();
});

test("declares its custom settings page so the Settings service does not generate one", () => {
  const calls = [];
  const fake = fakeContext({
    services: {
      settings: {
        configure(policy, owner) {
          calls.push([policy, owner]);
          return () => {};
        },
      },
    },
  });
  plugin.apply(fake.ctx, { log: false });

  assert.equal(calls.length, 1, "the plugin owns its page, so it declares exactly one policy");
  assert.deepEqual(calls[0][0], { auto: false });
  assert.equal(calls[0][1], fake.ctx.fiber, "the policy is owned by this plugin's fiber");
});

test("an unavailable registry still retries, but writes no unprovable retry events", async () => {
  const fake = fakeContext({ registrationFailure: true });
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2, maxAttempts: 2 });

  const agent = fakeAgent("unregistered-1");
  const fire = () => fake.fire(
    "agent/request-finish",
    { ...failurePayload(), agent },
    async () => undefined,
  );

  assert.deepEqual(await fire(), { kind: "retry" });
  assert.deepEqual(await fire(), { kind: "retry" });
  assert.equal(await fire(), undefined, "the local ladder still enforces maxAttempts");
  assert.equal(
    agent.appended.filter((event) => event.type === "llm/retry" || event.type === "llm/retry-started").length,
    0,
    "without a registered fold there is no provable chain identity, so nothing may enter the session log",
  );
  await fake.dispose();
});

// ---------------------------------------------------------------------------
// The live counters and the ladder must describe what is actually happening.
//
// Both of these were wrong in shipped builds: the session count dropped to zero
// while a wait was still running, and the ladder row printed a delay that
// contradicted its own label. Neither is visible from the retry decisions alone,
// which is why they are asserted from the read model instead.
// ---------------------------------------------------------------------------

/** Mount with both the read model and projections, and expose the stats reader. */
function mountingWithStats(config) {
  const routes = new Map();
  const fake = fakeContext({
    services: {
      webServer: { register: (route) => (routes.set(route.path, route), () => {}) },
    },
  });
  plugin.apply(fake.ctx, { log: false, ...config });
  const readStats = () => {
    const response = captureResponse();
    routes.get("/unlimited-retry/stats").handler(fakeRequest("GET"), response.res);
    return JSON.parse(response.text()).stats;
  };
  return { fake, readStats };
}

test("a staggered second wait keeps the session counted while it is still waiting", async () => {
  // Two waits for one session with different delays: when the shorter one
  // finishes, the session must stay counted because the other is still in flight.
  const { fake, readStats } = mountingWithStats({ initialDelayMs: 100, maxDelayMs: 900, jitterRatio: 0 });

  const projection = fake.services.get("sessionProjections");
  const emit = (session, event) => fake.listeners.get("session/event")?.(session, event);
  const agent = fakeAgent("staggered", projection, emit);
  const fire = () => fake.fire("agent/request-finish", { ...failurePayload(), agent }, async () => undefined);

  const first = fire();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = fire();
  await new Promise((resolve) => setTimeout(resolve, 130));   // the first wait is done

  assert.equal(readStats().activeWaits, 1, "one wait is still in flight");
  assert.equal(readStats().sessionsRetrying, 1, "and its session must still be counted");

  await Promise.all([first, second]);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(readStats().sessionsRetrying, 0, "and released once every wait ended");
  await fake.dispose();
});

test("records stay internally consistent with the counters", async () => {
  const { fake, readStats } = mountingWithStats({ initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 });

  const projection = fake.services.get("sessionProjections");
  const emit = (session, event) => fake.listeners.get("session/event")?.(session, event);
  const agent = fakeAgent("consistent", projection, emit);
  const fire = () => fake.fire("agent/request-finish", { ...failurePayload(), agent }, async () => undefined);

  const before = readStats();
  for (let index = 0; index < 3; index += 1) await fire();
  const after = readStats();

  const delta = after.totalRetries - before.totalRetries;
  const codeSum = after.byCode.reduce((total, row) => total + row.count, 0)
    - before.byCode.reduce((total, row) => total + row.count, 0);
  const providerSum = after.byProvider.reduce((total, row) => total + row.count, 0)
    - before.byProvider.reduce((total, row) => total + row.count, 0);
  assert.equal(delta, 3);
  assert.equal(codeSum, 3, "every retry counted once by code");
  assert.equal(providerSum, 3, "and once by provider");
  // Attempts restart per step, so newest-first within one step counts down.
  assert.deepEqual(after.recent.slice(0, 3).map((row) => row.attempt), [3, 2, 1]);
  await fake.dispose();
});

// ---------------------------------------------------------------------------
// Retry scope: every failure is retried.
//
// There is no code allow-list, message classifier or exclusion list: if an
// error reaches this listener and it is not a cancellation, it is retried.
// The turn ceiling remains the bounded stop for a fault that survives every
// step.
// ---------------------------------------------------------------------------

test("an adapter code the Harness calls non-retryable is retried", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  // The observed failure: pi-ai reports `upstream request failed` as
  // PI_AI_ERROR, which both dsh-llm-retry and the old classifier declined.
  const action = await fake.fire("agent/request-finish", failurePayload("PI_AI_ERROR", {
    message: "upstream_error: Upstream request failed",
  }), async () => undefined);
  assert.deepEqual(action, { kind: "retry" });
  await fake.dispose();
});

test("an unclassified code is retried, not declined", async () => {
  const routes = new Map();
  const fake = fakeContext({
    services: { webServer: { register: (route) => (routes.set(route.path, route), () => {}) } },
  });
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const action = await fake.fire("agent/request-finish", failurePayload("SOMETHING_NEW"), async () => undefined);
  assert.deepEqual(action, { kind: "retry" });

  const response = captureResponse();
  routes.get("/unlimited-retry/stats").handler(fakeRequest("GET"), response.res);
  const stats = JSON.parse(response.text()).stats;
  assert.ok(
    !stats.terminalSeen.some((row) => row.code === "SOMETHING_NEW"),
    "a retried failure must not be counted as declined",
  );
  await fake.dispose();
});

test("removed excludeCodes no longer wins over a retryable failure", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { excludeCodes: ["TRANSPORT"], initialDelayMs: 1, maxDelayMs: 2 });

  const action = await fake.fire("agent/request-finish", failurePayload("TRANSPORT"), async () => undefined);
  assert.deepEqual(action, { kind: "retry" }, "the removed exclusion list is ignored");
  await fake.dispose();
});

test("the turn ceiling stops a fault that survives every step", async () => {
  // The step ladder restarts at 1 every step, so a persistent fault would spend
  // the whole budget again and again and the turn would never end. The ceiling is
  // what makes that impossible, whatever the failure.
  const fake = fakeContext();
  plugin.apply(fake.ctx, { maxRetriesPerTurn: 3, initialDelayMs: 1, maxDelayMs: 2 });

  // One durable session that drives the real projection fold, so the ceiling is
  // measured where it actually lives rather than against an always-empty cell.
  const projection = fake.services.get("sessionProjections");
  const agent = fakeAgent("turn-ceiling", projection, (session, event) =>
    fake.listeners.get("session/event")?.(session, event)).session;

  const results = [];
  for (let step = 1; step <= 4; step += 1) {
    const payload = failurePayload("TRANSPORT", {});
    payload.step = step;
    payload.agent = { session: agent };
    results.push(await fake.fire("agent/request-finish", payload, async () => undefined));
  }

  assert.deepEqual(
    results.map((action) => (action === undefined ? "declined" : action.kind)),
    ["retry", "retry", "retry", "declined"],
    "three retries inside the turn, then the loop gets the failure back",
  );
  await fake.dispose();
});

// ---------------------------------------------------------------------------
// Explicitly cleared values remain distinct from missing settings.
// ---------------------------------------------------------------------------

test("an explicit null turn ceiling stays unlimited", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { maxRetriesPerTurn: null, initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 });

  const projection = fake.services.get("sessionProjections");
  const agent = fakeAgent("unbounded-turn", projection, (session, event) =>
    fake.listeners.get("session/event")?.(session, event)).session;

  const results = [];
  for (let step = 1; step <= 41; step += 1) {
    const payload = failurePayload("TRANSPORT", {});
    payload.step = step;
    payload.agent = { session: agent };
    results.push(await fake.fire("agent/request-finish", payload, async () => undefined));
  }

  assert.equal(results.length, 41);
  assert.ok(results.every((action) => action?.kind === "retry"), "a null turn ceiling must not decline the 41st retry");
  await fake.dispose();
});

// ---------------------------------------------------------------------------
// Provider error shapes that used to be classified terminal by message.
// ---------------------------------------------------------------------------

test("the observed CodeArts 400 is retried too", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const action = await fake.fire("agent/request-finish", failurePayload("InferHub.ModelArts.81001.400", {
    message: "CodeArts: Invalid Argument (InferHub.ModelArts.81001.400)",
  }), async () => undefined);

  assert.deepEqual(action, { kind: "retry" });
  await fake.dispose();
});

test("a namespaced transient failure is retried even though its code is unknown", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  // Same provider, same code shape, different meaning: 429 is throttling.
  const action = await fake.fire("agent/request-finish", failurePayload("InferHub.ModelArts.81001.429", {
    message: "CodeArts: Too Many Requests (InferHub.ModelArts.81001.429)",
  }), async () => undefined);

  assert.deepEqual(action, { kind: "retry" }, "throttling clears by itself");
  await fake.dispose();
});

test("a concurrency limit wrapped in a generic upstream error still retries", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const action = await fake.fire("agent/request-finish", failurePayload("PI_AI_ERROR", {
    message: "Open Design: [code=tier_limit_exceeded] membership concurrency limit exceeded: 11/10",
  }), async () => undefined);

  assert.deepEqual(action, { kind: "retry" }, "the text says the condition clears");
  await fake.dispose();
});

test("context overflow is retried too", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  const action = await fake.fire("agent/request-finish", failurePayload("vendor.400", {
    message: "maximum context length is 128000 tokens",
  }), async () => undefined);

  assert.deepEqual(action, { kind: "retry" }, "no message classification can decline it");
  await fake.dispose();
});

test("the only recorded decline is a cancellation", async () => {
  const routes = new Map();
  const fake = fakeContext({
    services: { webServer: { register: (r) => (routes.set(r.path, r), () => {}) } },
  });
  plugin.apply(fake.ctx, { initialDelayMs: 1, maxDelayMs: 2 });

  // The decline ring is process-wide (counters survive a plugin reload), so
  // earlier tests in this file have already written to it; compare deltas.
  const readDeclines = () => {
    const response = captureResponse();
    routes.get("/unlimited-retry/stats").handler(fakeRequest("GET"), response.res);
    return JSON.parse(response.text()).declines;
  };
  const before = readDeclines().length;

  const retried = await fake.fire("agent/request-finish", failurePayload("SOMETHING_NEW"), async () => undefined);
  assert.deepEqual(retried, { kind: "retry" });
  const cancelled = await fake.fire("agent/request-finish", failurePayload("ABORTED"), async () => undefined);
  assert.equal(cancelled, undefined);

  const fresh = readDeclines().slice(0, readDeclines().length - before);

  assert.deepEqual(
    fresh.map((row) => row.reason),
    ["cancelled"],
    "only a cancellation is refused",
  );
  assert.equal(fresh[0].code, "ABORTED");
  await fake.dispose();
});

test("removed classifyTransientFailures:false cannot narrow the scope", async () => {
  const fake = fakeContext();
  plugin.apply(fake.ctx, { classifyTransientFailures: false, initialDelayMs: 1, maxDelayMs: 2 });

  const action = await fake.fire("agent/request-finish", failurePayload("PI_AI_ERROR", {
    message: "membership concurrency limit exceeded",
  }), async () => undefined);

  assert.deepEqual(action, { kind: "retry" }, "the removed toggle is ignored");
  await fake.dispose();
});
