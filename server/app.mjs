const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_TOO_MANY_REQUESTS = 429;

/** Hot-reloadable HTTP application composition. Durable state remains owned by server.mjs. */
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCandidateState, createDisposableScope, createRequestLifecycle,
  validateCatalogAccess, validateDependencyConstruction, validateRepositoryAvailability,
} from "./application-candidate.mjs?reload=1";
// Include nanosecond mtime and size so rapid same-tick saves cannot reuse a stale ESM entry.
const __dirname = dirname(fileURLToPath(import.meta.url));
const moduleVersion = (name) => { const info = statSync(join(__dirname, name), { bigint: true }); return `${info.mtimeNs}-${info.size}`; };
const bust = (name) => `./${name}?v=${moduleVersion(name)}`;

function migrateCandidateState(state) {
  // Patch state created by an older stable core; migrations are idempotent.
  if (!state.eventBuffer) return;
  delete state.eventBuffer;
  state.broadcast = (line) => {
    for (const res of state.sseClients) {
      if (!res.writableEnded && !res.destroyed) res.write(`data: ${line}\n\n`);
    }
  };
  console.log("[oyster] migrated state: removed dead eventBuffer, patched broadcast");
}

async function initializeSessionCatalog(state, { scope, SESSIONS_ROOT, jsonlSessionCatalog }) {
  const { config } = state; const catalogModule = config.PERSISTENT_STORE === "sqlite" ? "sessions/sqliteCatalog.mjs" : "sessions.mjs";
  state.sessionCatalog = config.PERSISTENT_STORE === "sqlite" ? (await import(bust(catalogModule)))["createSqlite" + "SessionCatalog"]({ databasePath: config.SQLITE_PATH }) : jsonlSessionCatalog;
  state.sessionCatalogKey = `${config.PERSISTENT_STORE}:${config.SQLITE_PATH ?? SESSIONS_ROOT}:${moduleVersion(catalogModule)}`;
  if (config.PERSISTENT_STORE === "sqlite") { const candidateCatalog = state.sessionCatalog; scope.defer(() => candidateCatalog.close?.()); }
  const validateCatalog = validateCatalogAccess; await validateCatalog(state.sessionCatalog, { backend: config.PERSISTENT_STORE ?? "jsonl", cwd: config.PI_DIR });
}

async function reconcileCandidateSessionDeletions(state, hydratedStore, { closeSessionHublots, deleteSessionRoutines, reconcileSessionDeletions }) {
  if (state.sessionDeletionReconciled) return;
  const { appStore } = state;
  state.sessionDeletionReconciliation = await reconcileSessionDeletions({ appStore, sessionReferences: state.sessionReferences, sessionCatalog: state.sessionCatalog, sessionOperations: state.sessionOperations, closeSessionHublots: (id) => closeSessionHublots(state, id), deleteSessionRoutines: (id) => deleteSessionRoutines(state, id) });
  state.incompleteOperations = new Map(hydratedStore.incompleteOperations.map((entry) => [entry.id, entry])); state.sessionDeletionReconciled = true;
}

function setupCredentialRefreshes({ scope, credentialService, restartActiveRunners, oauthRefreshByHarness, createClaudeOAuthRefreshService, claudeOAuthCredentialSink, codexOAuthCredentialSink, geminiOAuthCredentialSink }) {
  const scopedTimer = (callback, delay) => setTimeout(scope.guard(callback), delay);
  const registerRefresh = (harness, refresh, { startup = false } = {}) => { oauthRefreshByHarness.set(harness, refresh); refresh.start(); if (startup) void refresh.refreshNow({ reason: "startup" }); scope.defer(() => refresh.stop()); };
  if (claudeOAuthCredentialSink) registerRefresh("claude-code", createClaudeOAuthRefreshService({ rotate: (options) => credentialService.rotateAnthropicOAuth(options), restartRunners: () => restartActiveRunners({ harness: "claude-code", idleOnly: true }), setTimer: scopedTimer }));
  if (codexOAuthCredentialSink) registerRefresh("codex", createClaudeOAuthRefreshService({ rotate: (options) => credentialService.rotateProviderOAuth("openai-codex", options), restartRunners: () => restartActiveRunners({ harness: "codex", idleOnly: true }), providerLabel: "OpenAI", runnerLabel: "Codex", setTimer: scopedTimer }));
  if (geminiOAuthCredentialSink) registerRefresh("gemini", createClaudeOAuthRefreshService({ rotate: (options) => geminiOAuthCredentialSink.rotate(options), restartRunners: () => restartActiveRunners({ harness: "gemini", idleOnly: true }), providerLabel: "Google", runnerLabel: "Gemini CLI", setTimer: scopedTimer }), { startup: true });
}

function createApplicationHandlers({ routeTable, openRoutes, requestContext }) {
  const { json, checkAuth } = requestContext;
  const openRouteKeys = new Set(Object.keys(openRoutes));
  const knownPaths = new Set([...routeTable.keys()].map((key) => key.slice(key.indexOf(" ") + 1)));
  async function handleRequest(req, res) {
    let url; try { url = new URL(req.url ?? "/", "http://localhost"); } catch { json(res, HTTP_BAD_REQUEST, { error: "invalid request URL" }); return; }
    const key = `${req.method} ${url.pathname}`;
    const staticFallback = routeTable.get(`${req.method} /*`);
    if (staticFallback?.(req, res, url)) return;
    const open = openRouteKeys.has(key) ? routeTable.get(key) : undefined;
    if (open) return open(req, res, url);
    // Every privileged route requires an explicit credential. Loopback is not an authentication boundary.
    const auth = checkAuth(req, url);
    if (auth !== "ok") { json(res, auth === "throttled" ? HTTP_TOO_MANY_REQUESTS : HTTP_UNAUTHORIZED, { error: auth === "throttled" ? "too many auth failures — try again later" : "unauthorized" }); return; }
    const route = routeTable.get(key);
    if (route) return route(req, res, url);
    const pathKnown = knownPaths.has(url.pathname);
    json(res, pathKnown ? HTTP_METHOD_NOT_ALLOWED : HTTP_NOT_FOUND, { error: pathKnown ? "method not allowed" : "not found" });
  }
  return { handleRequest };
}

export async function buildCandidate(stableState, { generation = Symbol("application-candidate") } = {}) {
  const { listTunnels, reserveHublot, recordHublotTransition, rebindHublot, openTunnel, closeTunnel, reopenHublot, closeSessionHublots, shutdownHublots } =
    await import(bust("tunnels.mjs"));
  const { listRoutines, createRoutine, deleteRoutine, startRoutine, stopRoutine, teardownRoutine, releaseRoutine, stopSessionRoutines, deleteSessionRoutines, stopAllRoutines, routinesDir, spawnRoutineAgent } =
    await import(bust("routines.mjs"));
  const {
    SESSIONS_ROOT, readSessionHeaderInfo, forkSessionAt,
    sessionFileParam, sessionFileFromSearch, sessionCatalog: jsonlSessionCatalog,
  } = await import(bust("sessions.mjs"));
  const { createThreadService } = await import(bust("threads.mjs"));
  const { createRunnerManager } = await import(bust("runners.mjs")); const { createSubagentService } = await import(bust("subagents.mjs")); const { createLoopService } = await import(bust("loops.mjs"));
  const { createMcpSettings, createMcpSettingsRoutes } = await import(bust("mcp-settings.mjs")); const { createConfiguredRunnerDrivers } = await import(bust("runner-drivers/configured.mjs")); const { createClaudeTranscriptSink, createClaudeRunnerSessions } = await import(bust("persistence/claudeTranscriptSink.mjs"));
  const { createSessionReferenceCodec, createSessionRequestResolver } = await import(bust("session-references.mjs"));
  const { createSessionOperations } = await import(bust("session-operations.mjs"));
  const { createPiCredentialService } = await import(bust("pi-credential-service.mjs")); const { createClaudeOAuthCredentialSink } = await import(bust("claude-oauth-credential-sink.mjs")); const { createCodexOAuthCredentialSink } = await import(bust("codex-oauth-credential-sink.mjs")); const { createGeminiOAuthCredentialSink } = await import(bust("gemini-oauth-credential-sink.mjs")); const { createAmpOAuthCredentialSink } = await import(bust("amp-oauth-credential-sink.mjs")); const { createClaudeOAuthRefreshService } = await import(bust("claude-oauth-refresh-service.mjs")); const { createPiOAuthFlowService } = await import(bust("pi-oauth-flow-service.mjs")); const { createRestartActiveRunners } = await import(bust("runner-restart-service.mjs")); const { createSubscriptionUsageService } = await import(bust("subscription-usage-service.mjs"));
  const { createSessionOwnerResolver } = await import(bust("persistence/sessionOwners.mjs")); const { createSessionDeletionWorkflow } = await import(bust("persistence/sessionDeletion.mjs"));
  const { reconcileSessionDeletions } = await import(bust("persistence/sessionDeletionReconciler.mjs"));
  const { createPiProcessLauncher } = await import(bust("pi-processes.mjs")); const { createHublotSupervisor, scheduleHublotStartupReconciliation } = await import(bust("persistence/hublotSupervisor.mjs"));
  const { createPinnedWidgetRoutes, ensurePinnedHublot } = await import(bust("pinned-widgets.mjs"));
  const { createWebPushService } = await import(bust("web-push-service.mjs"));
  const [
    { createRequestContext }, { createRouteTable }, { dispatchRoute },
    { createOpenRoutes }, { createStaticRoutes }, { createRunnerRoutes },
    { createSessionRoutes, setSessionFamilyArchived, stopSessionFamilyRunners }, { createFileRoutes }, { createWorkdirRoutes },
    { createTunnelRoutes }, { createRoutineRoutes },
    { createCredentialRoutes }, { createOAuthRoutes }, { createPushRoutes }, { createMcpRoutes }, { createThreadRoutes }, { createSubscriptionUsageRoutes }, { createLoopRoutes },
  ] = await Promise.all([
    "http/createRequestContext.mjs", "http/createRouteTable.mjs", "http/internalDispatch.mjs",
    ...[
      "openRoutes", "staticRoutes", "runnerRoutes", "sessionRoutes", "fileRoutes",
      "workdirRoutes", "tunnelRoutes", "routineRoutes", "credentialRoutes", "oauthRoutes", "pushRoutes", "mcpRoutes", "threadRoutes", "subscriptionUsageRoutes", "loopRoutes",
    ].map((name) => `http/routes/${name}.mjs`),
  ].map((name) => import(bust(name))));

  const scope = createDisposableScope({ generation });
  const requests = createRequestLifecycle();
  let application = null;
  let activation = null;
  let disposal = null;
  let disposed = false;
  async function activate() {
    if (disposed) throw new Error("candidate application is disposed");
    if (application) return application;
    if (activation) return activation;
    activation = (async () => {
      const state = createCandidateState(stableState);
      try {
  const { config, appStore } = state; const mcpSettings = createMcpSettings(join(config.PI_AGENT_DIR, "mcp-servers.json"));
  const hydratedStore = await validateRepositoryAvailability(appStore);
  migrateCandidateState(state);

  await initializeSessionCatalog(state, { scope, SESSIONS_ROOT, jsonlSessionCatalog });
  state.sessionReferences = createSessionReferenceCodec({
    agentDir: config.PI_AGENT_DIR ?? dirname(SESSIONS_ROOT),
    jsonlRoot: SESSIONS_ROOT,
    sqlitePath: config.SQLITE_PATH ?? undefined,
  });
  state.piProcesses = createPiProcessLauncher({ config }); if (!state.hublotSupervisor) state.hublotSupervisor = createHublotSupervisor({ appStore, recordTransition: (id, status, options) => recordHublotTransition(state, id, status, options) });
  state.sessionOperations = createSessionOperations({ config, appStore, sessionReferences: state.sessionReferences });
  await reconcileCandidateSessionDeletions(state, hydratedStore, { closeSessionHublots, deleteSessionRoutines, reconcileSessionDeletions });
  const ensureSessionOwner = createSessionOwnerResolver({ appStore, sessionReferences: state.sessionReferences,
    sessionCatalog: state.sessionCatalog, runners: () => state.runners?.values() ?? [] });
  const deleteOwnedSession = createSessionDeletionWorkflow({ appStore, ensureSessionOwner });
  const webPushService = await createWebPushService({ repository: appStore.repositories.webPush });
  const { createOpenRouterRouting } = await import(bust("openrouter-routing.mjs")); const openRouterRouting = await createOpenRouterRouting({ repository: appStore.repositories.settings, config }); const runnerDrivers = createConfiguredRunnerDrivers({ config, piProcesses: state.piProcesses, openRouterRouting, mcpSettings });
  const claudeTranscriptSink = config.CLAUDE_CODE_BIN && config.SQLITE_PATH ? createClaudeTranscriptSink({ projectsDir: config.CLAUDE_CODE_PROJECTS_DIR, sqlitePath: config.SQLITE_PATH, piBin: config.PI_BIN }) : null; const claudeRunnerSessions = createClaudeRunnerSessions({ sink: claudeTranscriptSink, state });
  const oauthRefreshByHarness = new Map(); // populated below after credential services are composed
  let threadService = null; // composed after the runner manager, whose listings describe thread lineage through it
  const runners = await createRunnerManager(state, { appStore, ensureSessionOwner, saveForkedSession: claudeRunnerSessions.save, describeRunner: (runner) => threadService?.describeRunner(runner) ?? null, notifyRunnerEvent: webPushService.handleRunnerEvent, unarchiveSession: (rootReference) => setSessionFamilyArchived({ state, catalog: state.sessionCatalog, rootReference, archived: false, includeAncestors: true }), onHarnessAuthFailure: (runner, event) => oauthRefreshByHarness.get(runner.harness)?.recover({ reason: `${event.reason}:${runner.id}` }), runnerDrivers, guardCallback: scope.guard });
  const {
    runnerInfo, listRunnerInfo, replayRunnerEvents, runnersChanged,
    spawnRunner, startRunner, stopRunner, sendToRunner, requestRunnerUi, observeRunner, acknowledgeRunnerAttention,
    runnerFromReq, openSessionRunner, updateRunnerSessionReference, startPi, stopPi,
  } = runners;
  threadService = createThreadService({ state, appStore, catalog: state.sessionCatalog, sessionOperations: state.sessionOperations, forkJsonlSession: forkSessionAt, ensureSessionOwner, runnerDrivers, syncClaudeTranscript: claudeTranscriptSink ? (options) => claudeTranscriptSink.sync(options) : null });
  threadService.attachRunners({ spawnRunner, sendToRunner, runnerInfo, runnersChanged, srvId: runners.srvId });
  await threadService.refreshIndex();
  validateDependencyConstruction({
    threadService: { value: threadService, methods: ["create", "tree", "descendants", "describeRunner"] },
    sessionReferences: { value: state.sessionReferences, methods: ["validate", "serialize"] },
    sessionOperations: { value: state.sessionOperations, methods: ["deleteSession", "forkSession"] },
    piProcesses: { value: state.piProcesses, methods: ["launch", "ephemeral"] },
    runnerDrivers: { value: runnerDrivers, methods: ["get", "has", "compatible", "list"] },
    runnerManager: { value: runners, methods: ["startRunner", "stopRunner", "runnerFromReq", "updateRunnerSessionReference", "startPi", "stopPi"] },
  });
  const watchdogTimer = state.runnerWatchdogTimer;
  const reaperTimer = state.runnerReaperTimer;
  scope.defer(() => { clearInterval(reaperTimer); clearInterval(watchdogTimer); });
  const requestContext = createRequestContext(state);
  const openRoutes = createOpenRoutes({ state, listRunnerInfo, runnerHarnesses: () => runnerDrivers.list(), requestContext });
  const staticRoutes = createStaticRoutes({ config, requestContext });
  const {
    referenceFor: sessionReferenceFor,
    targetFromSearch: sessionTargetFromSearch,
    referenceParam: sessionReferenceParam,
  } = createSessionRequestResolver({
    codec: state.sessionReferences,
    sessionFileParam,
    sessionFileFromSearch,
    readSessionHeaderInfo,
  }); const subagents = createSubagentService({ spawnRunner, observeRunner, sendToRunner, stopRunner }); const loops = createLoopService({ state, subagents, resolveSafePath: requestContext.resolveSafePath });
  const runnerRoutes = createRunnerRoutes({
    subagents, state, appStore, requestContext, runnerFromReq, startRunner, listRunnerInfo, runnersChanged,
    sendToRunner, requestRunnerUi, acknowledgeRunnerAttention, stopRunner, stopRunnerFamily: (rootRunner) => threadService.stopRunnerFamily(rootRunner, { stopRunner, stopFamily: (runner) => stopSessionFamilyRunners({ state, catalog: state.sessionCatalog, rootRunner: runner, stopRunner }) }),
    spawnRunner, observeRunner, runnerInfo, replayRunnerEvents, openSessionRunner, sessionReferenceParam,
    runnerHarnesses: () => runnerDrivers.list(),
    syncClaudeTranscript: (options) => { if (!claudeTranscriptSink) throw new Error("Claude transcript sink requires the SQLite session store"); return claudeTranscriptSink.sync(options); },
    updateRunnerSessionReference,
    lookupSessionReference: async (reference) => reference.backend === state.sessionCatalog.backend
      ? await state.sessionCatalog.findById(reference.id)
      : null,
  });
  const fileRoutes = createFileRoutes({ state, requestContext });
  const workdirRoutes = createWorkdirRoutes({ state, appStore, requestContext, spawnRunner, runnerInfo });
  const tunnelRoutes = createTunnelRoutes({
    state, appStore, config, requestContext, listTunnels, reserveHublot, recordHublotTransition, rebindHublot, openTunnel, closeTunnel, reopenHublot,
    ensureSessionOwner,
    pinHublot: (hublot) => ensurePinnedHublot(state, hublot),
  });
  const pinnedWidgetRoutes = createPinnedWidgetRoutes({ state, requestContext, ensureSessionOwner, listTunnels });
  const claudeOAuthCredentialSink = config.CLAUDE_CODE_BIN ? createClaudeOAuthCredentialSink({ configDir: config.CLAUDE_CONFIG_DIR }) : null;
  const codexOAuthCredentialSink = config.CODEX_BIN ? createCodexOAuthCredentialSink({ configDir: config.CODEX_HOME }) : null; const geminiOAuthCredentialSink = config.GEMINI_BIN ? createGeminiOAuthCredentialSink({ credentialPath: config.GEMINI_OAUTH_PATH, geminiBin: config.GEMINI_BIN }) : null;
  const ampOAuthCredentialSink = config.AMP_BIN ? createAmpOAuthCredentialSink({ bin: config.AMP_BIN, settingsPath: config.AMP_SETTINGS_PATH, markerPath: config.AMP_AUTH_MARKER_PATH }) : null;
  const credentialService = createPiCredentialService({ config, claudeOAuthCredentialSink, codexOAuthCredentialSink, geminiOAuthCredentialSink, ampOAuthCredentialSink });
  const restartActiveRunners = createRestartActiveRunners({ runners: () => state.runners, stopRunner, startRunner });
  setupCredentialRefreshes({ scope, credentialService, restartActiveRunners, oauthRefreshByHarness, createClaudeOAuthRefreshService, claudeOAuthCredentialSink, codexOAuthCredentialSink, geminiOAuthCredentialSink });
  const credentialRoutes = createCredentialRoutes({ requestContext, credentialService, restartActiveRunners, openRouterRouting, getAmpAuthStatus: () => ampOAuthCredentialSink?.status().configured === true }); const subscriptionUsageRoutes = createSubscriptionUsageRoutes({ requestContext, usageService: createSubscriptionUsageService({ readAccess: (provider) => credentialService.readSubscriptionAccess(provider) }) });
  state.oauthFlows ??= new Map(); const oauthRegistry = new Map(); state.oauthFlows.set(generation, oauthRegistry); scope.defer(() => state.oauthFlows.delete(generation));
  const oauthFlowService = createPiOAuthFlowService({ registry: oauthRegistry, credentialService, restartActiveRunners, setTimer: (callback, delay) => setTimeout(scope.guard(callback), delay) }); scope.defer(() => oauthFlowService.shutdown()); const oauthRoutes = createOAuthRoutes({ requestContext, credentialService, flowService: oauthFlowService, restartActiveRunners });
  const routineRoutes = createRoutineRoutes({
    state, appStore, requestContext, ensureSessionOwner,
    routines: {
      listRoutines, routinesDir, createRoutine, startRoutine, stopRoutine,
      teardownRoutine, releaseRoutine, deleteRoutine, spawnRoutineAgent,
    },
  });
  const pushRoutes = createPushRoutes({ requestContext, pushService: webPushService }); const mcpRoutes = createMcpRoutes({ state, requestContext, loops, dispatch: (method, path, body, options) => dispatchRoute(routeTable, method, path, body, options) });
  const sessionRoutes = createSessionRoutes({
    state,
    appStore,
    requestContext,
    sessions: {
      catalog: state.sessionCatalog,
      readSessionHeaderInfo,
      sessionReferenceFor,
      sessionTargetFromSearch,
    },
    runners: { stopRunner, runnersChanged },
    resources: { closeTunnel, closeSessionHublots, listTunnels, stopSessionRoutines, deleteSessionRoutines },
    sessionOperations: state.sessionOperations,
    deleteOwnedSession,
    threads: threadService, recoverMissingSession: claudeRunnerSessions.recover,
  });
  const threadRoutes = createThreadRoutes({ state, requestContext, threads: threadService, deleteSession: (sessionKey) => dispatchRoute(routeTable, "DELETE", `/session?key=${encodeURIComponent(sessionKey)}`) });

  const routeTable = createRouteTable({ static: staticRoutes, open: openRoutes, runner: runnerRoutes, session: sessionRoutes, file: fileRoutes, workdir: workdirRoutes, tunnel: tunnelRoutes, pinnedWidget: pinnedWidgetRoutes, routine: routineRoutes, mcpSettings: createMcpSettingsRoutes({ settings: mcpSettings, requestContext }), credential: credentialRoutes, subscriptionUsage: subscriptionUsageRoutes, oauth: oauthRoutes, push: pushRoutes, mcp: mcpRoutes, thread: threadRoutes, loop: createLoopRoutes({ requestContext, loops }) });
  const { handleRequest } = createApplicationHandlers({ routeTable, openRoutes, requestContext });

  scheduleHublotStartupReconciliation({ state, supervisor: state.hublotSupervisor });
  application = {
    handleRequest, startPi, stopPi,
    stopTunnels: () => { state.hublotSupervisor?.stop(); return shutdownHublots(state); },
    stopRoutines: () => stopAllRoutines(state), stopOAuth: () => oauthFlowService.shutdown(),
  };
  return application;
      } catch (error) {
        disposed = true;
        await scope.dispose().catch((cleanupError) => { error.cleanupError = cleanupError; });
        throw error;
      }
    })();
    return activation;
  }
  return {
    activate,
    handleRequest: (...args) => {
      if (!application) throw new Error("candidate application is not active");
      return requests.handle(application.handleRequest, args);
    },
    dispose: () => {
      disposed = true; return disposal ??= requests.retire().then(() => scope.dispose()).catch((error) => { disposal = null; throw error; });
    },
    generation, get startPi() { return application?.startPi; },
    get stopPi() { return application?.stopPi; },
    get stopTunnels() { return application?.stopTunnels; },
    get stopRoutines() { return application?.stopRoutines; },
    get stopOAuth() { return application?.stopOAuth; },
  };
}
/** Compatibility entry point for embedders; stable core uses buildCandidate(). */
export async function init(state) {
  const candidate = await buildCandidate(state); await candidate.activate(); return candidate;
}
