"use strict";

import { tick } from "svelte";
import { get } from "svelte/store";
import { installAuthenticatedFetch } from "./authClient.js";
import { createLoggedSseDeduper } from "./eventStreamUtils.js";
import { processEventMessage, runCanonicalReload } from "./eventStream.js";
import { createPlatformAssembly } from "../platform/createPlatformAssembly.js";
import { installDebugHooks } from "./debugHooks.js";
import { createLifecycleLogger } from "./lifecycleLogger.js";
import { createLifecycleAssembly, createLifecycleDelayedTasks } from "./createLifecycleAssembly.js";
import { createClaudeTranscriptPoller } from "./claudeTranscriptPoller.js";
import { createFeatureAssembly } from "./featureAssembly.js";
import { createSessionAssembly } from "../features/sessions/createSessionAssembly.js";
import { createTranscriptAssembly } from "../features/transcript/createTranscriptAssembly.js";
import { createDialogAdapters } from "../platform/createDialogAdapters.js";
import { createLayoutDomAdapters } from "../platform/createLayoutDomAdapters.js";
import { createBrowserDomAdapters } from "../platform/createBrowserDomAdapters.js";
import { applySessionState, fetchSessionEntries as fetchPersistedSessionEntries, fetchSessionPreview, openSession, sessionFileQuery, stopSessionRunner, switchSessionRunner } from "./sessionRuntime.js";
import { runnerSessionIdentity, sameSession, sessionOpenSelection } from "../lib/sessionIdentity.js";
import { setCarouselPage } from "../stores/carousel.js";
import { analytics, updateAnalytics } from "../stores/analytics.js";
import { updateCredentialsState } from "../stores/credentials.js";
import { updateTutorialState } from "../stores/tutorial.js";
import { updateAppSession } from "../stores/appSession.js";
import { setCheckpointTarget } from "../stores/checkpointMarker.js";
import { setCheckpointRestores } from "../stores/checkpointRestores.js";
import { setCommandPaletteState, closeCommandPaletteState } from "../stores/commandPalette.js";
import { fileExplorer, updateFileExplorer } from "../stores/fileExplorer.js";
import { filePicker, updateFilePicker } from "../stores/filePicker.js";
import { folderBrowser, updateFolderBrowser } from "../stores/folderBrowser.js";
import { setComposerAttachments, setComposerTextValue, setComposerVoiceState } from "../stores/composer.js";
import { updateHeaderState } from "../stores/header.js";
import { hublotManager, updateHublotManager } from "../stores/hublotManager.js";
import { pinnedWidgetGroups, pinnedWidgets, pinnedWidgetsError, pinnedWidgetsLoading, setPinnedWidgetCollection } from "../stores/pinnedWidgets.js";
import { closeModalState, modalState, openModal as openModalState, updateModal as updateModalState } from "../stores/modal.js";
import { routineCurrentSessionId, routineScopeAll, routines, routinesError, routinesLoading, routinesTotal } from "../stores/routines.js";
import { resetRoutineManager, updateRoutineManager } from "../stores/routineManager.js";
import { sessionPicker, updateSessionPicker } from "../stores/sessionPicker.js";
import { addToast } from "../stores/toasts.js";
import { createComposerAssembly } from "../features/composer/createComposerAssembly.js";
import { createThreadsAssembly } from "../features/threads/createThreadsAssembly.js";
import { usesTouchKeyboard } from "../lib/touchKeyboard.js";
import { runnerRootSessionKey } from "../features/threads/threadModel.js";
import { setThreadFamily, threadBlockSelected, threadDraft, threadFamily, threadPending } from "../stores/threads.js";
import { createCredentialsAssembly } from "../features/credentials/createCredentialsAssembly.js";
import { createTutorialAssembly } from "../features/tutorial/createTutorialAssembly.js";
import { createHublot, hublotVisible, listHublots, removeHublot } from "../lib/hublotActions.js";
import { listPinnedWidgets } from "../lib/pinnedWidgetActions.js";
import { createPinnedWidgetRuntime } from "../features/pinned-widgets/createPinnedWidgetRuntime.js";
import { createResourceAssembly } from "../features/resources/createResourceAssembly.js";
import { generateRoutine, listRoutines, routineVisible as isRoutineVisible, runRoutine } from "../lib/routineActions.js";
import { createSettingsLayoutRuntime } from "../features/settings/createSettingsLayoutRuntime.js";
import { createNewHarnessAuthenticationCheck } from "../lib/newHarnessAuthentication.js";
import { CREDENTIALS_OPEN_ACTION } from "./uiActionNames.js";
import { storeSnapshot } from "../lib/storeSnapshot.js";
import { browseFiles, createAttachmentDir, createFolder, readFile, saveFile, uploadFileChunk } from "../lib/fileBrowserActions.js";
import { ATTACHMENT_PERMANENT, ATTACHMENT_TEMPORARY } from "../lib/composerAttachmentController.js";
import { copyTextToClipboard } from "../lib/clipboardController.js";
import { resetTranscriptItems } from "../stores/transcriptItems.js";
import { clearTranscriptNotice, showTranscriptNotice } from "../stores/transcriptNotice.js";
import { chooseOnlineWorkspace, ensureActiveWorkspace, getActiveWorkspace, isHubRuntime, setActiveWorkspace } from "./workspaceScope.js";

/** Application assembly graph: browser adapters, feature interfaces, and lifecycle wiring. */

export function createApplicationRuntimeDependencies(browser, stores = {}) {
  const { window, document, location, history, storage, find } = browser;
  const { uiActions, dialogs: dialogService, browserActions } = stores;
  // Resolve at request time: authenticated fetch is installed when the runtime
  // starts, after this composition graph has already been constructed.
  const runtimeFetch = (...args) => window.fetch(...args);
  // Browser capabilities are local aliases sourced from the injected mount
  // boundary, never implicit globals captured while this module is imported.
  const fetch = runtimeFetch;

const lifecycleLog = createLifecycleLogger({
  snapshot: () => {
    const events = platformAssembly.snapshotEvents();
    return {
      runner: getCurrentRunner(),
      sessionId: getSessionState()?.sessionId ?? null,
      replaying: events?.replaying ?? true,
      transcriptGateRequired: platformAssembly.state.isTranscriptGateRequired(),
      replayDoneSeen: events?.replayDoneSeen ?? false,
      connected: platformAssembly.state.isConnected(),
    };
  },
});

// ------------------------------------------------------------ token

// Auth/token and RPC construction live in the transport runtime.

// ------------------------------------------------------------ url routes
// /s/<sessionId>            -> open that session on load
// /s/<sessionId>/m/<entryId> -> …and scroll to / flash that message
// The URL is kept in sync with the active session (history.replaceState),
// so a reload or a shared link always lands on the same session.

const dom = createBrowserDomAdapters({ documentTarget: document, findElement: find });
const $ = dom.findElement;
const gate = dom.gate;
const platformAssembly = createPlatformAssembly({
  transport: {
    browser: { document, storage, location, history, fetch: runtimeFetch },
    gate,
    getRunner: () => getCurrentRunner(),
    onInvalidToken: () => updateHeaderState({ stateInfo: "invalid token" }),
    toast: addToast,
  },
});
const delayedTasks = createLifecycleDelayedTasks();
const { token, validateToken, requireToken, probeTokenValidity, rpc, handleResponse, cancelPending: cancelPendingRpc, dispose: disposeRpcClient } = platformAssembly.transport;
// AuthGate.svelte owns the token-entry form behavior.

// ------------------------------------------------------------ rpc plumbing

// ------------------------------------------------------------ markdown (small, escape-first)

const composerAssembly = createComposerAssembly({
  uiActions,
  findElement: $,
  setTextValue: setComposerTextValue,
  setVoiceState: setComposerVoiceState,
  SpeechRecognition: window.SpeechRecognition ?? window.webkitSpeechRecognition,
  voiceLanguage: window.navigator.language,
  useLocalWhisper: !!window.navigator.brave || !(window.SpeechRecognition ?? window.webkitSpeechRecognition),
  mediaDevices: window.navigator.mediaDevices,
  MediaRecorder: window.MediaRecorder,
  AudioContext: window.AudioContext ?? window.webkitAudioContext,
  createWhisperWorker: () => new Worker(new URL("../workers/whisper.worker.js", import.meta.url), { type: "module" }),
  setBusy: (value) => setBusy(value),
  getBusy: () => getBusy(),
  composerReadyForSend: () => composerReadyForSend(),
  addUserMessage: (message) => transcriptOperations.addUserMessage(message),
  addLocalEcho: (text) => transcriptOperations.addLocalEcho(text),
  removeLocalEcho: (text) => transcriptOperations.removeLocalEcho(text),
  rpc: (...args) => rpc(...args),
  schedulePostSendSync: (text) => schedulePostSendFileTranscriptSync(text),
  interceptSend: (text) => threadsAssembly.operations.interceptSend(text),
  enterBreaksLine: () => usesTouchKeyboard(window),
  toast: addToast,
  attachments: {
    publish: setComposerAttachments,
    async chooseDestination(files) {
      const title = files.length === 1 ? `Attach ${files[0].name}` : `Attach ${files.length} files`;
      const choice = await dialogService.openOption(title, [
        "Temporary — keep it in /tmp",
        "Permanent — choose a folder…",
      ]);
      return [ATTACHMENT_TEMPORARY, ATTACHMENT_PERMANENT][choice] ?? null;
    },
    createTempDir: () => createAttachmentDir(fetch),
    chooseFolder: (files) => chooseFolder({
      title: files.length === 1 ? `Save ${files[0].name} to…` : `Save ${files.length} files to…`,
      submitLabel: "Drop here",
      startPath: getWorkdir(),
    }),
    listFileNames: async (dir) => (await browseFiles(fetch, dir)).files?.map((file) => file.name) ?? [],
    confirmReplace: (dir, names) => dialogService.openConfirm(
      names.length === 1 ? `Replace ${names[0]}?` : `Replace ${names.length} files?`,
      `${names.join(", ")} already exist${names.length === 1 ? "s" : ""} in ${dir}. Attaching will overwrite ${names.length === 1 ? "it" : "them"}.`,
    ),
    uploadChunk: (options) => uploadFileChunk(fetch, options),
    createUploadInput: dom.createFileInput,
    toast: addToast,
  },
});
const composerOperations = composerAssembly.operations;
const rememberPrompt = composerOperations.rememberPrompt;

const transcriptAssembly = createTranscriptAssembly({
  findElement: $,
  uiActions,
  storage,
  tick,
  log: lifecycleLog,
  toast: addToast,
  hasBlockSelected: () => get(threadBlockSelected),
  copyPermalink: (element) => copyPermalink(element),
  handleCheckpoint: (event) => handleCheckpointClick(event),
  rollbackCheckpoint: (checkpoint) => rollbackToCheckpoint(checkpoint),
  placeCheckpoint: () => placeCheckpointBtn(),
  rememberPrompt,
  clearComposerHistory: composerOperations.clearHistory,
  updateUsage: (message) => updateUsage(message),
  clearCheckpointState: () => {
    setCheckpointTarget(null);
    setCheckpointRestores([]);
  },
  resetTranscriptItems,
  showTranscriptNotice,
  clearTranscriptNotice,
  composerReadyForSend: () => platformAssembly.events.isComposerReady(platformAssembly.state.isConnected(), platformAssembly.state.isTranscriptGateRequired()),
});
const transcriptOperations = transcriptAssembly.operations;
const assistantAlreadyRendered = transcriptOperations.assistantAlreadyRendered;
const clearMessages = transcriptOperations.clearMessages;
const renderFullMessage = transcriptOperations.renderFullMessage;
const renderTranscript = transcriptOperations.renderTranscript;

// ------------------------------------------------------------ checkpoints
//
// Checkpoint HTTP routes have been removed from the server composition. Keep
// the transcript integration points inert so the UI does not call removed
// `/checkpoint`, `/checkpoints`, `/checkpoint-tree`, or `/rollback` endpoints.

const placeCheckpointBtn = () => {};
const refreshCheckpointMarkers = async () => {};
const refreshTreeIfOpen = () => {};
const handleCheckpointClick = () => {};
const rollbackToCheckpoint = () => {};
const detachCheckpointTreeActions = () => {};

// ------------------------------------------------------------ state / header

const sessionAssembly = createSessionAssembly({
  location,
  history,
  storage,
  updateAppSession,
  updateHeaderState,
  onRunnerChange: ({ currentRunner }) => {
    cancelPendingRpc("runner switched");
    const selectedRunner = getRunners().find((runner) => runner.id === currentRunner);
    setActiveWorkspace(selectedRunner?.workspaceId, storage);
    // Never retain session-owned artifacts while the next runner's identity
    // is resolving. Workspace widgets remain valid across the transition.
    setPinnedWidgetCollection({
      widgets: get(pinnedWidgets).filter((widget) => widget.scope === "workspace"),
      groups: get(pinnedWidgetGroups).filter((group) => group.scope === "workspace"),
    });
    // Scoped resources have their own request lifecycle. Start it at runner
    // selection rather than waiting for get_state/transcript replay to finish.
    void loadHublots(selectedRunner?.sessionId ?? null);
    void loadRoutines();
    void threadsAssembly.operations.sessionChanged();
  },
  stateApplier: {
    applySessionState,
    getEmptySessionRunners: () => sessionOperations.getEmptyRunners(),
    getRoutines: () => resourceOperations.getRoutineItems(),
    routineVisible,
    getTunnelScopeAll: () => resourceAssembly.hublots.getScopeAll(),
    hooks: {
      log: (sessionChanged, sessionState) => lifecycleLog("applyState", { incomingSessionId: sessionState?.sessionId ?? null, previousSessionId: sessionState?.sessionId ?? null, sessionChanged, messageCount: sessionState?.messageCount ?? null, pendingMessageCount: sessionState?.pendingMessageCount ?? null, isStreaming: !!sessionState?.isStreaming, isCompacting: !!sessionState?.isCompacting, model: sessionState?.model?.id ?? null, sessionFile: sessionState?.sessionFile ?? null }),
      updateAppSession,
      setTranscriptGateRequired: (value) => setTranscriptGateRequired(value),
      setRoutines: routines.set,
      setRoutineScopeAll: routineScopeAll.set,
      setRoutineCurrentSessionId: routineCurrentSessionId.set,
      onSessionChanged: () => { void loadHublots(); void threadsAssembly.operations.refresh(); },
      updateHeaderState,
      setBusy: (value) => setBusy(value),
      setCompacting: (value) => setCompacting(value),
    },
  },
  preview: {
    fetchPreview: (sessionPath) => fetchSessionPreview(fetch, sessionPath),
    render: renderTranscript,
    log: lifecycleLog,
  },
  open: {
    open: (options) => openSession(fetch, options),
    onOpened: (runner) => setActiveWorkspace(runner?.workspaceId, storage),
    getCurrentRunner: () => getCurrentRunner(),
    getRunners: () => getRunners(),
    preview: null,
    markEmpty: (runnerId) => sessionOperations.markEmptyRunner(runnerId),
    log: lifecycleLog,
  },
  featureDependencies: ({ sessionOpenController, previewController }) => ({
    getCurrentRunner: () => getCurrentRunner(),
    isRunnerAlive: (id) => Boolean(getRunners().find((runner) => runner.id === id)?.alive),
    switchSessionRunner,
    openSession: (options) => sessionOpenController(options),
    onNewSession: createNewHarnessAuthenticationCheck({
      fetchImpl: fetch, getCurrentRunner,
      openCredentials: (target) => uiActions.invoke(CREDENTIALS_OPEN_ACTION, target),
      toast: addToast,
    }),
    stopSession: (id) => stopSessionRunner(fetch, id),
    openSearchHit: (...args) => searchHitSessionController(...args),
    log: (details) => lifecycleLog("switchToRunner:start", details),
    resetPreview: () => previewController.clear(),
    refreshState,
    setRunner,
    clearTranscript: clearMessages,
    resetSessionUi: () => layoutOperations.reset(),
    renderPreview: () => previewController.renderNow(),
    resetCommands: composerOperations.resetCommands,
    switchComposerDraft: composerOperations.switchDraft,
    setBusy: (value) => setBusy(value),
    connect,
  }),
});
const sessionOperations = sessionAssembly.operations;
const applyState = sessionOperations.applyState;
const getSessionState = sessionOperations.getState;
const getCurrentRunner = sessionOperations.getCurrentRunner;
const getRunnerGeneration = sessionOperations.getRunnerGeneration;
const getRunners = sessionOperations.getRunners;
const setRunner = sessionOperations.setRunner;
const adoptRunner = sessionOperations.adoptRunner;
const setRunnersNow = sessionOperations.setRunners;
updateAppSession({ currentRunner: getCurrentRunner(), runners: getRunners() });
function getSessionRuntime() { return sessionOperations.getRuntime(); }
const getWorkdir = sessionOperations.getWorkdir;
const getBusy = sessionOperations.getBusy;
const setWorkdir = sessionOperations.setWorkdir;
const setBusy = sessionOperations.setBusy;
const setCompacting = sessionOperations.setCompacting;
const resetWorkTimer = sessionOperations.resetWorkTimer;
const updateUsage = sessionOperations.updateUsage;

// ------------------------------------------------------------ event stream

const managedConnection = platformAssembly.configureConnection({
  setConnected: (value) => updateAppSession({ connected: platformAssembly.state.setConnected(value) }),
  setStatus: (stateInfo) => updateHeaderState({ stateInfo }),
  getToken: () => token,
  requireToken,
  setGate: setTranscriptGateRequired,
  setReplaying: (...args) => platformAssembly.setReplaying(...args),
  setReplayDoneSeen: (value) => platformEvents.markReplayDone(value),
  setReplayBuffer: (value) => platformEvents.setReplayBuffer(value),
  getSkipTranscriptGate: () => getCurrentRunner() && sessionOperations.isEmptyRunner(getCurrentRunner()),
  getRunner: () => getCurrentRunner(),
  log: lifecycleLog,
  onOpen: async ({ replay, skipTranscriptGate, started }) => {
    lifecycleLog("connect:onopen", { replay, skipTranscriptGate, ms: Math.round(performance.now() - started) }); managedConnection.state.opened();
    await runCanonicalReload({ skipTranscriptGate, waitForReplayDone: replay, isReplaying: () => platformEvents.isReplaying(), setReplaying, refreshState, reloadTranscript,
      onError: (error) => { if (!String(error.message).includes("unauthorized")) addToast(`init failed: ${error.message}`, "error"); }, });
  },
  onError: () => { managedConnection.state.reconnecting(); probeTokenValidity(); },
  onMessage: (event) => processEventMessage(event.data, { onReceived: () => {}, dedupe: isDuplicateSseEvent, dispatch: platformAssembly.dispatchEvent, onError: (error, message) => console.error("event handling failed", error, message) }),
  refreshState: (...args) => refreshState(...args),
  dispatch: platformAssembly.dispatchEvent,
});
const { coordinator: connectionCoordinator, watchdog: teardownReconnectWatchdog } = managedConnection;
const connect = connectionCoordinator.connect;

const isDuplicateSseEvent = createLoggedSseDeduper({ log: lifecycleLog });
updateAppSession({ replayingTranscript: true, transcriptLoadPhase: "replay", transcriptGateRequired: platformAssembly.state.isTranscriptGateRequired() });
function setTranscriptGateRequired(value) {
  updateAppSession({ transcriptGateRequired: platformAssembly.state.setTranscriptGateRequired(value) });
}
const setReplaying = platformAssembly.setReplaying;
const composerReadyForSend = transcriptOperations.composerReadyForSend;
async function acknowledgeCurrentAttention() {
  if (document.visibilityState !== "visible") return;
  const runnerId = getCurrentRunner();
  if (!runnerId) return;
  try { await fetch(`/runner/attention/read?runner=${encodeURIComponent(runnerId)}`, { method: "POST" }); }
  catch { /* Attention acknowledgement is best-effort. */ }
}
const platformEvents = platformAssembly.configureEvents({
  log: lifecycleLog,
  updateReplayState: (replaying, phase) => updateAppSession({ replayingTranscript: replaying, transcriptLoadPhase: replaying ? phase : null }),
  toast: addToast,
  openUrl: browserActions.openExternal,
  handleResponse,
  refreshState,
  reloadPage: () => location.reload(),
  featureEvents: {
    sessions: {
      setRunner: adoptRunner,
      setRunners: setRunnersNow,
      setWorkdir,
      getRunners: () => getRunners(),
      onRunnersChanged: handleRunnersChanged,
    },
    resources: {
      refreshHublots: () => loadHublots(),
      refreshRoutines: loadRoutines,
      updateRoutine: (...args) => resourceOperations.updateRoutine(...args),
      scheduleRefresh: (delay) => delayedTasks.schedule(() => loadHublots(), delay),
    },
    checkpoints: { refreshTree: refreshTreeIfOpen },
    extensionUi: { handleExtensionUI: (message) => { void acknowledgeCurrentAttention(); return handleExtensionUI(message); } },
    transcript: {
      assistantAlreadyRendered,
      reloadTranscript: () => reloadTranscript(),
      setBusy,
      setCompacting,
      resetWorkTimer,
      isGateRequired: platformAssembly.state.isTranscriptGateRequired,
      agentStart: () => agentStart(),
      agentCompletion: () => { void acknowledgeCurrentAttention(); void threadsAssembly.operations.refresh(); return agentCompletion(); },
      transcriptDispatch: (msg) => transcriptFeature.dispatch(msg),
    },
  },
});
const flushReplayBufferedEvents = platformEvents.flushBufferedEvents;

transcriptAssembly.configureSynchronization({
  rpc,
  applyState,
  fetchImpl: fetch,
  sessionFileQuery,
  getSessionIdentity: () => runnerSessionIdentity(getRunners().find((runner) => runner.id === getCurrentRunner())) ?? getSessionState()?.sessionFile,
  getRunnerInfo: () => getRunners().find((runner) => runner.id === getCurrentRunner()) ?? null,
  isRunnerAlive: () => Boolean(getRunners().find((runner) => runner.id === getCurrentRunner())?.alive),
  getGeneration: () => getRunnerGeneration(),
  clearPreview: sessionOperations.clearPreview,
  log: lifecycleLog,
  setReplaying,
  takeBufferedEvents: platformEvents.takeBufferedEvents,
  flushBufferedEvents: flushReplayBufferedEvents,
  annotate: () => annotateTranscriptEntries(),
  refreshCheckpointMarkers,
  refreshTree: refreshTreeIfOpen,
  isReplaying: () => platformEvents.isReplaying(),
  hasRunner: () => Boolean(getCurrentRunner()),
  onSyncError: (label, error) => {
    if (!String(error.message).includes("unauthorized")) console.warn(`${label} transcript sync failed`, error);
  },
  setBusy,
  setCompacting,
  refreshState,
  getRunner: () => getCurrentRunner(),
  getGeneration: () => getRunnerGeneration(),
  getSessionFile: () => runnerSessionIdentity(getRunners().find((runner) => runner.id === getCurrentRunner())) ?? getSessionState()?.sessionFile,
  logPostSend: (status, sessionFile) => lifecycleLog("postSendFileSync:session-messages:stop", { status, sessionFile }),
});
const reloadTranscript = transcriptOperations.reloadTranscript;
const claudeTranscriptPoller = createClaudeTranscriptPoller({
  getRunner: () => getRunners().find((runner) => runner.id === getCurrentRunner()) ?? null,
  sync: async (runner) => {
    const response = await fetch(`/runner/transcript/sync?runner=${encodeURIComponent(runner.id)}`, { method: "POST" });
    if (response.status === 409) return { changed: false };
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Claude transcript sync failed (${response.status})`);
    return result;
  },
  // Through the scheduler, so a mirrored update waits for a text selection like every other background reload.
  reload: () => { syncTranscriptSoon("claude-poll", 0); },
  onError: (error) => lifecycleLog("claudeTranscriptPoller:error", { error: error?.message ?? String(error) }),
});
const syncTranscriptSoon = transcriptOperations.syncTranscriptSoon;
const agentStart = transcriptOperations.agentStart;
const agentCompletion = transcriptOperations.agentCompletion;
const schedulePostSendFileTranscriptSync = transcriptOperations.schedulePostSendFileTranscriptSync;

const refreshStateNow = sessionAssembly.configureRefresh({
  rpc: async (request) => {
    const started = performance.now();
    lifecycleLog("refreshState:start");
    const value = await rpc(request);
    lifecycleLog("refreshState:done", { ms: Math.round(performance.now() - started) });
    return value;
  },
  applyState,
  isRunnerAlive: () => Boolean(getRunners().find((runner) => runner.id === getCurrentRunner())?.alive),
  getGeneration: () => getRunnerGeneration(),
  onError: (e) => lifecycleLog("refreshState:error", { error: e?.message ?? String(e) }),
});
function refreshState() {
  lifecycleLog("refreshState:scheduled");
  refreshStateNow();
}

// ------------------------------------------------------------ composer

const input = composerOperations.input;

const dialogAdapters = createDialogAdapters({
  dialogService,
  openModal: openModalState,
  closeModal: closeModalState,
  updateModal: updateModalState,
  findElement: $,
  setTitle: (title) => updateAppSession({ titleOverride: title }),
});
const extensionUiAdapters = dialogAdapters.extensionUi;
const tutorialAssembly = createTutorialAssembly({
  uiActions,
  storage,
  setState: updateTutorialState,
  isMobile: () => window.matchMedia("(max-width: 760px)").matches,
});
const credentialsAssembly = createCredentialsAssembly({
  uiActions,
  openModal: openModalState,
  fetchImpl: runtimeFetch,
  confirm: extensionUiAdapters.confirm,
  toast: addToast,
  setState: updateCredentialsState,
  isModalOpen: dialogAdapters.modal.isOverlayOpen,
  onSetupClosed: tutorialAssembly.operations.initialize,
});
const openModal = dialogAdapters.modal.open;
const closeModal = dialogAdapters.modal.close;
const updateModal = dialogAdapters.modal.update;
const showSettingsModal = dialogAdapters.modal.showSettings;

async function loadAnalytics({ range = get(analytics).range, bucket = get(analytics).bucket } = {}) {
  updateAnalytics({ range, bucket, loading: true, error: "" });
  try {
    const res = await fetch(`/analytics/usage?range=${encodeURIComponent(range)}&bucket=${encodeURIComponent(bucket)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `analytics failed (${res.status})`);
    updateAnalytics({ ...data, range, bucket, loading: false, error: "" });
  } catch (error) {
    updateAnalytics({ loading: false, error: error.message });
  }
}

function showAnalyticsModal() {
  openModalState({ title: "Usage analytics", wide: true, content: "analytics" });
  return loadAnalytics();
}

const setupCommandPalette = composerOperations.setupCommandPalette;
const detachComposerActions = () => composerAssembly.teardown();

// ------------------------------------------------------------ attach file

/** Browse server files; onPick(path) gets the chosen file. Defaults to
 *  inserting the path into the composer. */
const resourceAssembly = createResourceAssembly({
  uiActions,
  files: {
  pickerState: () => ({ curDir: "", showHidden: true, onPick: composerOperations.insertText, onCancel: null, returnToHublot: false }),
  folderState: () => ({ browsePath: "", showHidden: true, done: null, workspaceId: null, title: "" }),
  explorerState: () => ({ curPath: "", editPath: "", editContent: "" }),
  picker: ({ state }) => ({
    browse: (path) => browseFiles(fetch, path),
    update: updateFilePicker,
    updateTitle: (title) => updateModal({ title }),
    openModal,
    closeModal,
    showHublots: () => showHublots(),
    getShowHidden: () => get(filePicker).showHidden,
    getWorkdir: () => getWorkdir(),
    setPath: (path) => { state.picker.curDir = path; },
    resetState: ({ path, onPick, onCancel, returnToHublot }) => Object.assign(state.picker, { curDir: path, showHidden: true, onPick, onCancel, returnToHublot }),
    toast: addToast,
  }),
  folderBrowser: ({ state }) => ({
    async browse(path) {
      const q = path ? `?path=${encodeURIComponent(path)}` : "";
      const headers = state.folder.workspaceId ? { "x-oyster-workspace": state.folder.workspaceId } : {};
      const res = await fetch(`/browse${q}`, { headers });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "cannot open folder");
      return data;
    },
    async mkdir(path, name) {
      const headers = {
        "content-type": "application/json",
        ...(state.folder.workspaceId ? { "x-oyster-workspace": state.folder.workspaceId } : {}),
      };
      const res = await fetch(`/mkdir`, { method: "POST", headers, body: JSON.stringify({ path, name }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `mkdir failed (${res.status})`);
      return data;
    },
    update: updateFolderBrowser,
    updateTitle: (title) => updateModal({ title: state.folder.title || title }),
    getShowHidden: () => get(folderBrowser).showHidden,
    setPath: (path) => { state.folder.browsePath = path; },
    async openAndSwitchSession(...args) {
      const previousWorkspace = getActiveWorkspace(storage);
      if (state.folder.workspaceId) setActiveWorkspace(state.folder.workspaceId, storage);
      try {
        return await getSessionRuntime().openAndSwitchSession(...args);
      } catch (error) {
        if (previousWorkspace) setActiveWorkspace(previousWorkspace, storage);
        throw error;
      }
    },
    setWorkdir,
    toast: addToast,
  }),
  explorer: ({ state }) => ({
    browse: (path) => browseFiles(fetch, path),
    readFile: (path) => readFile(fetch, path),
    saveFile: (options) => saveFile(fetch, options),
    createFolder: (options) => createFolder(fetch, options),
    uploadChunk: (options) => uploadFileChunk(fetch, options),
    createUploadInput: dom.createFileInput,
    update: updateFileExplorer,
    updateTitle: (title) => updateModal({ title }),
    openModal,
    getWorkdir: () => getWorkdir(),
    getToken: () => token,
    setPath: (path) => { state.explorer.curPath = path; },
    setEditFile: (path, content) => Object.assign(state.explorer, { editPath: path, editContent: content }),
    resetState: (path) => Object.assign(state.explorer, { curPath: path, editPath: "", editContent: "" }),
    toast: addToast,
  }),
  },
  hublots: {
    isVisible: hublotVisible,
    getSessionId: () => resourceSessionId(),
    resetCarousel: () => layoutOperations.reset(),
    openModal,
    createHublot: (options) => createHublot(fetch, options),
    setDescription: (desc) => updateHublotManager({ desc }),
    setCreating: (creating) => updateHublotManager({ creating }),
    close: closeModal,
    toast: addToast,
    listHublots: () => listHublots(fetch),
    listSidebarHublots: (sessionId) => listPinnedWidgets(fetch, { sessionId }),
    isAuthenticated: () => Boolean(token),
    setSidebarLoading: pinnedWidgetsLoading.set,
    setSidebarError: pinnedWidgetsError.set,
    setSidebarTunnels: pinnedWidgets.set,
    setSidebarCollection: setPinnedWidgetCollection,
    deleteHublot: (id) => removeHublot(fetch, id),
    // Closing a live interface does not unpin its durable widget.
    removeSidebarHublot: () => {},
    removeManagerHublot: (id) => hublotManager.update((state) => ({ ...state, tunnels: state.tunnels.filter((tunnel) => tunnel.id !== id) })),
    updateManager: updateHublotManager,
    updateTitle: (scope) => updateModal({ title: scope ? "Live interface widgets — all sessions" : "Pin widget" }),
  },
  routines: {
    listRoutines: () => listRoutines(fetch),
    isVisible: (routine, scopeAll) => isRoutineVisible(routine, scopeAll, resourceSessionId()),
    getSessionId: resourceSessionId,
    setRoutines: routines.set,
    setTotal: routinesTotal.set,
    setScopeAll: routineScopeAll.set,
    setCurrentSessionId: routineCurrentSessionId.set,
    setLoading: routinesLoading.set,
    setError: routinesError.set,
    runRoutine: (options) => runRoutine(fetch, options),
    toast: addToast,
  },
});
const resourceOperations = resourceAssembly.operations;
const filesRuntime = resourceAssembly.files;
const filePickerController = filesRuntime.picker;
const folderBrowserController = filesRuntime.folderBrowser;
const fileExplorerController = filesRuntime.explorer;
const filePickerState = filesRuntime.state.picker;
const folderBrowserState = filesRuntime.state.folder;
const fileExplorerState = filesRuntime.state.explorer;
const loadFilePicker = filePickerController.load;
const loadFolderBrowser = folderBrowserController.load;
const loadFileExplorer = fileExplorerController.load;


/** Browse server files; onPick(path) gets the chosen file. Defaults to
 *  inserting the path into the composer. */
function showFilePicker(onPick = insertIntoComposer, onCancel = null, returnToHublot = false, path = getWorkdir()) {
  return filePickerController.show({ path, onPick, onCancel, returnToHublot });
}

const filePickerActions = {
  browse: loadFilePicker,
  pick: (path) => filePickerController.complete({ ...filePickerState, path }),
  useFolder: () => filePickerController.complete({ ...filePickerState, path: filePickerState.curDir }),
  cancel: () => filePickerController.complete({ ...filePickerState, cancel: true }),
};

const insertIntoComposer = composerOperations.insertText;

// ------------------------------------------------------------ folder browser


async function chooseNewSessionWorkspace() {
  if (!isHubRuntime()) return null;
  const selected = await chooseOnlineWorkspace({
    fetchImpl: fetch,
    choose(workspaces) {
      const labels = workspaces.map((workspace) => workspace.name && workspace.name !== workspace.id
        ? `${workspace.name} — ${workspace.id}`
        : workspace.id);
      return dialogService.openOption("Choose workspace", labels, { searchable: workspaces.length > 8 });
    },
  });
  return selected ?? false;
}

/** Open the folder browser on `startPath`; resolves to the chosen folder, or null when cancelled. */
async function chooseFolder({ title, submitLabel, startPath = "", workspace = null }) {
  // A browser that is still open belongs to an earlier request: settle it as cancelled.
  settleFolderBrowser(null);
  Object.assign(folderBrowserState, {
    browsePath: startPath,
    showHidden: true,
    done: null,
    workspaceId: workspace?.id ?? null,
    title,
  });
  const finished = new Promise((resolve) => { folderBrowserState.done = resolve; });
  updateFolderBrowser({
    path: "",
    home: "",
    parent: null,
    dirs: [],
    showHidden: true,
    loading: true,
    creating: false,
    createOpen: false,
    newName: "",
    submitLabel,
  });
  openModal({ title, content: "folderBrowser" });
  await loadFolderBrowser(startPath);
  return finished;
}

async function showFolderBrowser(requestedWorkspace = null, harness = null) {
  const workspace = requestedWorkspace || await chooseNewSessionWorkspace();
  if (workspace === false) return false;
  const chosen = await chooseFolder({
    title: workspace ? `New session in ${workspace.name || workspace.id}` : "New session in folder",
    submitLabel: "Start session here",
    startPath: workspace ? "" : getWorkdir(),
    workspace,
  });
  if (!chosen) return false;
  // Spawns a new runner in the selected workspace and folder; the current session keeps running.
  return folderBrowserController.createSessionInFolder(chosen, harness);
}

const createFolderBrowser = () => {
  const snapshot = storeSnapshot(folderBrowser);
  return folderBrowserController.createFolder(folderBrowserState.browsePath, snapshot.newName ?? "");
};

function settleFolderBrowser(path) {
  const done = folderBrowserState.done;
  folderBrowserState.done = null;
  done?.(path);
}

const folderBrowserActions = {
  browse: loadFolderBrowser,
  create: createFolderBrowser,
  cancel: () => { closeModal(); settleFolderBrowser(null); },
  submit: () => { closeModal(); settleFolderBrowser(folderBrowserState.browsePath); },
};

// ------------------------------------------------------------ tunnels

// ------------------------------------------------------------ file explorer
// Built-in "hublot": same modal style as the attach-file picker, but with
// per-file actions — download the file, or edit it right in the modal.


// Open in the current workdir unless a pinned artifact supplies a directory.
const showFileExplorer = (path = getWorkdir()) => resourceOperations.showFileExplorer(path);

const uploadExplorerFiles = () => fileExplorerController.chooseFiles(fileExplorerState.curPath);

const editExplorerFile = fileExplorerController.openEditor;

const saveExplorerFile = () => fileExplorerController.saveEditor(
  fileExplorerState.editPath,
  get(fileExplorer).editContent,
);

const fileExplorerActions = {
  browse: loadFileExplorer,
  edit: editExplorerFile,
  save: saveExplorerFile,
  upload: uploadExplorerFiles,
  createFolder: (name) => fileExplorerController.createFolder(fileExplorerState.curPath, name),
  pin: (path) => pinArtifactPath(path),
  back: () => loadFileExplorer(fileExplorerState.curPath),
};


const hublotRuntime = resourceAssembly.hublots;
const hublotController = hublotRuntime.controller;
const showHublots = resourceOperations.showHublots;
const createManagedHublot = resourceOperations.createHublot;
const toggleManagedHublotScope = resourceOperations.toggleScope;
const refreshHublotManager = hublotRuntime.refresh;
const tunnelVisible = hublotRuntime.isVisible;

// ------------------------------------------------------------ hublot sidebar

const hublotActions = {
  show: () => showHublots().catch((e) => addToast(e.message, "error")),
  create: createManagedHublot,
  toggleScope: toggleManagedHublotScope,
  remove: async (id) => { await hublotRuntime.removeHublot(id); await loadHublots(); },
  openCommandPalette: setupCommandPalette,
};

function loadHublots(sessionId) { return resourceOperations.loadHublots(sessionId); }

const pinnedWidgetRuntime = createPinnedWidgetRuntime({
  fetchImpl: runtimeFetch,
  getSessionId: resourceSessionId,
  getGroups: () => get(pinnedWidgetGroups),
  setCollection: setPinnedWidgetCollection,
  toast: addToast,
  dialogs: dialogService,
  openExternal: browserActions.openExternal,
  showFileExplorer,
  editFile: editExplorerFile,
  openModal,
  closeModal,
  closeLiveInterface: (id) => hublotRuntime.removeHublot(id),
  load: () => loadHublots(),
});
function pinArtifactPath(path) { return pinnedWidgetRuntime.pinPath(path); }
const pinnedWidgetActions = pinnedWidgetRuntime.actions;

const filesActions = {
  openExplorer: () => showFileExplorer().catch((e) => addToast(e.message, "error")),
};

// ------------------------------------------------------------ routines sidebar
//
// A routine is an executable script in ~/.pi/routines/ (global store).
// Starting one binds it to the current session (and that session's workdir,
// where run/teardown execute). Unbound routines are visible everywhere;
// bound ones only in their session (the hublot scope toggle also applies
// here). The server runs `<script> run` on start, kills its process group
// on stop, and runs `<script> teardown` to remove byproducts. Scripts report
// progression by printing `::progress <0-100> <message>` lines on stdout.

function routineVisible(routine) {
  return isRoutineVisible(routine, hublotRuntime.getScopeAll(), resourceSessionId());
}
const routineRuntime = resourceAssembly.routines;
const routineSidebarController = routineRuntime.sidebar;
const routineController = routineRuntime.controller;
const syncRoutinesStore = resourceOperations.syncRoutines;
function loadRoutines() { if (token) return resourceOperations.loadRoutines(); }
function resourceSessionId() {
  return getRunners().find((runner) => runner.id === getCurrentRunner())?.sessionId
    ?? getSessionState()?.sessionId
    ?? null;
}
function handleRunnersChanged(runners) {
  sessionOperations.notifyRunnersChanged(runners);
  threadsAssembly.operations.handleRunnersChanged(runners);
  // A brand-new runner has no session id at selection time. Refresh when its
  // authoritative runner metadata arrives instead of borrowing old state.
  void loadHublots();
}
function showRoutineGenerator() {
  resetRoutineManager();
  openModal({ title: "New routine", content: "routineManager" });
}
async function buildRoutineFromBrief(brief) {
  const text = String(brief ?? "").trim();
  if (!text) return;
  updateRoutineManager({ creating: true });
  try {
    await generateRoutine(fetch, { brief: text, sessionId: getSessionState()?.sessionId });
    closeModal();
    addToast("routine created");
    await loadRoutines();
  } catch (error) {
    addToast(`routine generation failed: ${error.message}`, "error");
  } finally {
    updateRoutineManager({ creating: false });
  }
}
resourceAssembly.configureActions({
  filePicker: filePickerActions,
  folderBrowser: folderBrowserActions,
  fileExplorer: fileExplorerActions,
  files: filesActions,
  hublots: hublotActions,
  pinnedWidgets: pinnedWidgetActions,
  routine: {
    run: routineController.run,
    showGenerator: showRoutineGenerator,
    generate: buildRoutineFromBrief,
  },
});

// ------------------------------------------------------------ session picker

/** Threads are reached from inside their session, so session lists never show them. */
function withoutThreads(sessions) {
  return (sessions ?? []).filter((session) => !session.thread);
}

const sessionPickerRuntime = sessionAssembly.configurePicker({
  uiActions,
  storeSnapshot,
  sessionPickerStore: sessionPicker,
  updateSessionPicker,
  async fetchSearch({ q, scope, path, includeTools }) {
    const params = new URLSearchParams({ token, q, scope });
    if (path) params.set(path.startsWith("ps1_") ? "key" : "path", path);
    if (includeTools) params.set("tools", "1");
    const res = await fetch(`/search?${params}`);
    return { ok: res.ok, status: res.status, data: await res.json() };
  },
  async fetchSessions(folder) {
    const dir = folder ?? getWorkdir();
    const query = dir ? `${folder ? "path" : "dir"}=${encodeURIComponent(dir)}` : "";
    const response = await fetch(`/sessions${query ? `?${query}` : ""}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `failed to list sessions (${response.status})`);
    return withoutThreads(data.sessions);
  },
  getRunners: () => getRunners(),
  toast: addToast,
  createSessionInCwd: ({ cwd, harness = null }) => getSessionRuntime().openAndSwitchSession({ dir: cwd, harness }),
  showFolderBrowser,
  stopRunner: (id) => getSessionRuntime().stopSession(id),
  async archiveSession(sessionKey, archived) {
    const response = await fetch("/session/archive", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionKey, archived }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `archive failed (${response.status})`);
    return data;
  },
  async removeEmptyRunner(id) {
    const response = await fetch(`/runner/empty?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `delete failed (${response.status})`);
    setRunnersNow(getRunners().filter((runner) => runner.id !== id));
  },
  async removeSession(sessionQuery) {
    const response = await fetch(`/session?${sessionQuery}`, { method: "DELETE" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `delete failed (${response.status})`);
    return data;
  },
  refreshHublots: loadHublots,
  refreshRoutines: loadRoutines,
  confirm,
  close: closeModal,
  openSessionAtSearchHit: (sessionPath, hit) => getSessionRuntime().openSessionAtSearchHit(sessionPath, hit),
  async loadInitialPickerData() {
    const dirQ = getWorkdir() ? `?dir=${encodeURIComponent(getWorkdir())}` : "";
    const [res, allRes] = await Promise.all([fetch(`/sessions${dirQ}`), fetch("/sessions?all=1")]);
    if (!res.ok) { addToast(`failed to list sessions (${res.status})`, "error"); return { sessions: [], allSessions: [], folders: [], currentFolder: null }; }
    const sessions = withoutThreads((await res.json()).sessions);
    const allSessions = allRes.ok ? withoutThreads((await allRes.json()).sessions ?? sessions) : sessions;
    const folderData = await (async () => {
      try {
        const response = await fetch(`/session-folders${dirQ}`);
        const data = await response.json();
        return response.ok ? { folders: data.folders, currentFolder: data.current } : { folders: [], currentFolder: null };
      } catch {
        return { folders: [], currentFolder: null };
      }
    })();
    return { sessions, allSessions, ...folderData };
  },
  getCurrentSessionId: (sessions) => {
    // Inside a thread, the listed session that is "current" is the one the thread belongs to.
    const currentInfo = getRunners().find((runner) => runner.id === getCurrentRunner());
    const currentIdentity = runnerRootSessionKey(currentInfo) ?? runnerSessionIdentity(currentInfo)
      ?? getSessionState()?.sessionFile;
    return sessions.find((session) => sameSession(session, currentIdentity))?.id ?? getSessionState()?.sessionId;
  },
  setRunnersUpdateHandler: sessionOperations.setRunnersUpdateHandler,
  getWorkdir: () => getWorkdir(),
  open: () => openModal({ title: "Sessions", content: "sessionPicker" }),
  async openChosenSession(fullChoice) {
    try {
      setActiveWorkspace(fullChoice.workspaceId, storage);
      await getSessionRuntime().openAndSwitchSession({ ...sessionOpenSelection(fullChoice), dir: fullChoice.cwd || getWorkdir() });
      await acknowledgeCurrentAttention();
      addToast(`switched to: ${fullChoice.name || fullChoice.preview || fullChoice.id.slice(0, 8)}`);
    } catch (e) {
      addToast(`switch failed: ${e.message}`, "error");
    }
  },
  getSessionId: () => getSessionState()?.sessionId,
  openSearchSession: ({ sessionKey, sessionPath, dir, workspaceId }) => {
    setActiveWorkspace(workspaceId, storage);
    return getSessionRuntime().openSession({ sessionKey, sessionPath, dir: dir || getWorkdir() });
  },
  getCurrentRunner: () => getCurrentRunner(),
  setWorkdir,
  reloadTranscript,
  focusSearchHit,
  setAfterTranscript: transcriptOperations.setAfterTranscript,
  switchRunner: (id) => getSessionRuntime().switchRunner(id),
});
const showSessionPicker = sessionPickerRuntime.show;
const searchHitSessionController = sessionPickerRuntime.searchHit;
const detachSessionPickerActions = sessionPickerRuntime.detachActions;

// ------------------------------------------------------------ session search
async function focusSearchHit(hit) {
  if (hit.entryId) {
    await focusEntryById(hit.entryId);
    return;
  }
  if (!focusMessageBySnippet(hit.snippet)) addToast("match not visible in transcript", "warning");
}

// ------------------------------------------------------------ message permalinks
//
// Every user/assistant message can be shared as /s/<sessionId>/m/<entryId>.
// Entry ids come from the session's .jsonl (via /session-entries, which
// returns the ACTIVE branch in order); the rendered transcript carries no
// ids, so elements and entries are zipped together by position, with a
// text-match fallback when the two sides disagree (e.g. mid-stream).

const transcriptRuntime = transcriptAssembly.configureFeature({
  fetchEntries: fetchSessionEntries,
  getSessionId: () => getSessionState()?.sessionId,
  getOrigin: () => location.origin,
  copy: copyTextToClipboard,
  prompt: extensionUiAdapters.input,
  escape: CSS.escape,
  scheduleDelayed: (...args) => delayedTasks.schedule(...args),
});
const transcriptFeature = transcriptRuntime.feature;
const annotateTranscriptEntries = transcriptOperations.annotateTranscriptEntries;

// ------------------------------------------------------------ threads
//
// A thread is a fork of the session, anchored to a passage quoted from a reply.
// It opens in place of the transcript and is reached from the reply it hangs
// from, the thread header, or the tree behind the composer's tree button.

const threadsAssembly = createThreadsAssembly({
  fetchImpl: runtimeFetch,
  uiActions,
  windowTarget: window,
  toast: addToast,
  confirm: extensionUiAdapters.confirm,
  openModal,
  closeModal,
  getCurrentRunnerInfo: () => getRunners().find((runner) => runner.id === getCurrentRunner()) ?? null,
  getSessionSettings: () => ({ model: getSessionState()?.model ?? null, thinkingLevel: getSessionState()?.thinkingLevel ?? null }),
  resolveEntryId: (element) => transcriptOperations.resolveEntryId(element),
  focusEntry: (entryId) => focusEntryById(entryId),
  setAfterTranscript: transcriptOperations.setAfterTranscript,
  // A runner the server just named is switched to directly. Otherwise the session is reopened by
  // key: the server uses the session's own folder, but the route still expects one to be named.
  openSession: async ({ sessionKey, runnerId = null }) => {
    if (runnerId) getSessionRuntime().switchRunner(runnerId);
    else await getSessionRuntime().openAndSwitchSession({ sessionKey, dir: getWorkdir() });
    // Opening a thread (or returning to its parent) is reading it: clear its unread result,
    // exactly as choosing a session from the list does.
    await acknowledgeCurrentAttention();
  },
  focusComposer: () => input.focus(),
  restoreComposerText: (text) => composerOperations.insertText(text),
  // The session list counts each session's bookmarks.
  bookmarksChanged: () => { void sessionPickerRuntime.refreshSidebar(); },
  getFamily: () => get(threadFamily),
  setFamily: setThreadFamily,
  isTreeOpen: () => { const modal = get(modalState); return modal.open && modal.content === "threadTree"; },
  getDraft: () => get(threadDraft),
  setDraft: threadDraft.set,
  setPending: threadPending.set,
});
const copyPermalink = transcriptOperations.copyPermalink;
const focusEntryById = transcriptOperations.focusEntryById;
const { focusMessageBySnippet, flash: flashEl } = transcriptRuntime;

/** Rendered user/assistant elements are shared by checkpoint and permalink adapters. */
/** Read the active session's persisted entries for checkpoint and permalink adapters. */
async function fetchSessionEntries() {
  const identity = runnerSessionIdentity(getRunners().find((runner) => runner.id === getCurrentRunner()))
    ?? getSessionState()?.sessionFile;
  if (!identity) throw new Error("session not saved yet");
  return fetchPersistedSessionEntries(fetch, identity);
}

// ------------------------------------------------------------ extension UI bridge

const layoutDom = createLayoutDomAdapters({ documentTarget: document, windowTarget: window, findElement: $ });
const settingsLayoutRuntime = createSettingsLayoutRuntime({
  uiActions,
  rpc,
  extensionUiAdapters,
  refreshState: () => getSessionRuntime().refreshState(),
  toast: addToast,
  getState: getSessionState,
  reloadTranscript,
  documentTarget: layoutDom.documentTarget,
  windowTarget: layoutDom.windowTarget,
  storage,
  setCarouselPage,
  loadScopedResources: () => { loadHublots(); loadRoutines(); },
  getRunners: () => getRunners(),
  getCurrentRunner: () => getCurrentRunner(),
  getWorkdir: () => getWorkdir(),
  switchRunner: (id) => getSessionRuntime().switchRunner(id),
  sessionsEl: layoutDom.sessions,
  hublotsEl: layoutDom.hublots,
  isDrawerToggleTarget: layoutDom.isDrawerToggleTarget,
  isOverlayOpen: dialogAdapters.modal.isOverlayOpen,
});
const handleExtensionUI = settingsLayoutRuntime.handleExtensionUI;
const layoutOperations = settingsLayoutRuntime.layout;
const settingsLayoutEvents = { attach: settingsLayoutRuntime.attach };

const commandRuntime = composerAssembly.configureCommands({
  uiActions,
  findElement: $,
  confirm: extensionUiAdapters.confirm,
  windowTarget: window,
  documentTarget: document,
  setPaletteState: setCommandPaletteState,
  closePaletteState: closeCommandPaletteState,
  showFilePicker,
  browseFiles: (path) => browseFiles(fetch, path),
  getWorkdir,
  isOverlayOpen: dialogAdapters.modal.isOverlayOpen,
  schedule: (...args) => delayedTasks.schedule(...args),
  session: {
    openNew: () => isHubRuntime() ? showFolderBrowser() : getSessionRuntime().openAndSwitchSession({ dir: getWorkdir() }),
  },
  transcript: {
    reload: reloadTranscript,
    renderMessage: renderFullMessage,
  },
  platform: {
    rpc,
    logout: () => {
      clearAuthToken({ storage, documentTarget: document });
      location.reload();
    },
  },
  dialogs: {
    showFolderBrowser,
    showSessionPicker,
    showSettings: showSettingsModal,
    showAnalytics: showAnalyticsModal,
    loadAnalytics,
  },
});
const commandPaletteKeyboardController = commandRuntime.keyboardController;

// ------------------------------------------------------------ toasts

// Carousel event registration and initial layout are deferred until the
// runtime starts, after Svelte has mounted.

// Test/debug scripts use these hooks to seed and inspect session state.
const runtimeAttachments = platformAssembly.configureAttachments({
  installAuthenticatedFetch: () => installAuthenticatedFetch(token, { windowTarget: window, storage }),
  installDebugHooks: () => installDebugHooks(window, {
    rpc,
    refreshState: () => getSessionRuntime().refreshState(),
    loadHublots,
    loadRoutines,
  }),
});

// ------------------------------------------------------------ go

/** URL-driven boot: /s/<sessionId> attaches to that session's runner before
 *  the first SSE connect, so a reload (or a shared link) always lands on the
 *  same session; /m/<entryId> then focuses the linked message. */
sessionAssembly.configureBoot({
  prepare: () => ensureActiveWorkspace({ storage, fetchImpl: fetch }),
  lookupSession: async (sessionId) => {
    const res = await fetch(`/session-by-id?id=${encodeURIComponent(sessionId)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `lookup failed (${res.status})`);
    return data.session;
  },
  openInitialSession: (options) => getSessionRuntime().openInitialSession(options),
  setAfterTranscript: transcriptOperations.setAfterTranscript,
  focusEntry: focusEntryById,
  connect,
  log: lifecycleLog,
  toast: addToast,
});
const boot = sessionOperations.boot;

const detachRuntimeEventAdapters = () => {
  settingsLayoutRuntime.teardown();
  detachComposerActions();
  detachCheckpointTreeActions();
  detachSessionPickerActions();
  transcriptAssembly.teardown();
  threadsAssembly.teardown();
  claudeTranscriptPoller.teardown();
  resourceAssembly.teardown();
  credentialsAssembly.teardown();
  tutorialAssembly.teardown();
  dialogAdapters.teardown();
};
const featureAssembly = createFeatureAssembly({
  platform: connectionCoordinator,
  sessions: sessionAssembly,
  transcript: transcriptFeature,
  features: { credentials: credentialsAssembly.operations },
});

void featureAssembly;
return createLifecycleAssembly({
  attachments: runtimeAttachments,
  eventAttachers: [commandPaletteKeyboardController, settingsLayoutEvents],
  applyLayout: () => layoutOperations.apply(),
  start: {
    hasToken: () => Boolean(token), validateToken, requireToken, boot,
    onAuthenticatedStart: () => {
      claudeTranscriptPoller.start();
      // Do not gate sidebar/resource discovery on the canonical transcript reload.
      void sessionPickerRuntime.refreshSidebar();
      void loadHublots();
      void loadRoutines();
      void credentialsAssembly.operations.initialize().then((setupOpened) => {
        if (!setupOpened) tutorialAssembly.operations.initialize();
      });
    },
  },
  cancelDelayedTasks: () => delayedTasks.cancelAll(),
  cleanup: {
    closeEventStream: () => connectionCoordinator.disconnect(),
    clearEventSource: () => {},
    disposeRpc: disposeRpcClient,
    stopWatchdog: teardownReconnectWatchdog,
    detachEventAdapters: detachRuntimeEventAdapters,
    detachAttachments: () => runtimeAttachments.detach(),
    loseConnection: () => managedConnection.state.lost(),
  },
});
}


