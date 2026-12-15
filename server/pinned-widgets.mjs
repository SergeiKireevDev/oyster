import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
const BYTES_PER_KIBIBYTE = 1024;
const CACHE_TEMPORARY_SUFFIX_BYTES = 4;
const CONVERTED_VIDEO_MAX_BUFFER_MIBIBYTES = 10;
const CRLF_TRIM_END_INDEX = -2;
const GROUP_NAME_MAX_CHARS = 80;
const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_CONFLICT = 409;
const HTTP_CREATED = 201;
const HTTP_INTERNAL_SERVER_ERROR = 500;
const HTTP_NOT_MODIFIED = 304;
const HTTP_OK = 200;
const HTTP_PARTIAL_CONTENT = 206;
const HTTP_RANGE_NOT_SATISFIABLE = 416;
const HTTP_SERVER_ERROR_MAX = 599;
const ID_RANDOM_BYTES = 9;
const LABEL_MAX_CHARS = 200;
const MAX_ERROR_DETAIL_CHARS = 1000;
const MAX_URL_CHARS = 8_192;
const MONITOR_CONTENT_LIMIT_MIBIBYTES = 5;
const MONITOR_CONTENT_TIMEOUT_MS = 30_000;
const MONITOR_CWD_METADATA_LIMIT_KIBIBYTES = 16;
const MONITOR_PREVIEW_LIMIT_KIBIBYTES = 64;
const MONITOR_PREVIEW_TIMEOUT_MS = 8_000;
const MONITOR_SCRIPT_LIMIT_KIBIBYTES = 256;
const PRIVATE_DIRECTORY_MODE = 0o700;
const SESSION_ID_MAX_CHARS = 100;
const TEXT_ARTIFACT_MAX_MIBIBYTES = 5;
const VIDEO_CONVERSION_ERROR_MAX_CHARS = 500;
const CONTENT_SCRIPT_FILE = "content.sh";
const DIFF_MIME_TYPE = "text/x-diff";
const NO_SUCH_PINNED_WIDGET_ERROR = "no such pinned widget";
const NO_SUCH_PINNED_WIDGET_GROUP_ERROR = "no such pinned widget group";
const PREVIEW_SCRIPT_FILE = "preview.sh";
const PRIVATE_NO_CACHE_HEADER = "private, no-cache";

const IMAGE_MIME = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"], [".avif", "image/avif"],
  [".svg", "image/svg+xml"],
]);
const AUDIO_MIME = new Map([
  [".wav", "audio/wav"], [".mp3", "audio/mpeg"], [".flac", "audio/flac"],
]);
const VIDEO_MIME = new Map([
  [".mp4", "video/mp4"], [".webm", "video/webm"], [".ogv", "video/ogg"],
  [".mov", "video/quicktime"], [".m4v", "video/x-m4v"],
  [".avi", "video/x-msvideo"], [".mkv", "video/x-matroska"],
]);
const BROWSER_VIDEO_MIME = new Set(["video/mp4", "video/webm", "video/ogg"]);
const execFileAsync = promisify(execFile);
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown", ".mdown", ".mkd"]);
const HTML_EXTENSIONS = new Set([".html", ".htm"]);
const PDF_EXTENSION = ".pdf";
const PDF_MIME = "application/pdf";
const GENERIC_FILE_MIME = "application/octet-stream";
const INLINE_KINDS = new Set(["image", "video", "audio"]);
const MONITOR_PREVIEW_LIMIT = MONITOR_PREVIEW_LIMIT_KIBIBYTES * BYTES_PER_KIBIBYTE;
const MONITOR_CONTENT_LIMIT = MONITOR_CONTENT_LIMIT_MIBIBYTES * BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE;
const MONITOR_PREVIEW_CHARACTERS = 20;
const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });

function id(prefix) {
  return `${prefix}-${randomBytes(ID_RANDOM_BYTES).toString("base64url")}`;
}

export function classifyPinnedPath(path, stat = statSync(path)) {
  if (stat.isDirectory()) return { kind: "directory", mimeType: null };
  const extension = extname(path).toLowerCase();
  if (IMAGE_MIME.has(extension)) return { kind: "image", mimeType: IMAGE_MIME.get(extension) };
  if (AUDIO_MIME.has(extension)) return { kind: "audio", mimeType: AUDIO_MIME.get(extension) };
  if (VIDEO_MIME.has(extension)) return { kind: "video", mimeType: VIDEO_MIME.get(extension) };
  if (MARKDOWN_EXTENSIONS.has(extension)) return { kind: "markdown", mimeType: "text/markdown; charset=utf-8" };
  if (HTML_EXTENSIONS.has(extension)) return { kind: "file", mimeType: "text/html; charset=utf-8" };
  if (extension === PDF_EXTENSION) return { kind: "file", mimeType: PDF_MIME };
  return { kind: "file", mimeType: GENERIC_FILE_MIME };
}

async function scopeIdentity(body, ensureSessionOwner) {
  const rawScope = body?.scope;
  if (rawScope !== undefined && rawScope !== "session" && rawScope !== "workspace") {
    throw Object.assign(new Error("pinned widget scope must be session or workspace"), { statusCode: 400 });
  }
  const requestedScope = rawScope ?? "session";
  if (requestedScope === "workspace") return { scope: "workspace", ownerId: null, sessionId: null };

  const sessionId = body?.sessionId == null ? "" : String(body.sessionId).trim();
  if (!sessionId) {
    if (rawScope === "session") {
      throw Object.assign(new Error("sessionId is required for session-scoped pinned widgets"), { statusCode: 400 });
    }
    // Preserve the legacy default for callers that omit both scope and sessionId.
    return { scope: "workspace", ownerId: null, sessionId: null };
  }
  if (sessionId.length > SESSION_ID_MAX_CHARS) throw Object.assign(new Error("sessionId is too long"), { statusCode: 400 });
  const owner = await ensureSessionOwner(sessionId);
  if (!owner) throw Object.assign(new Error("unknown session for pinned widget"), { statusCode: 404 });
  return { scope: "session", ownerId: owner.id, sessionId };
}

function rowVisible(row, sessionId, scope) {
  if (scope === "all") return true;
  if (scope === "workspace") return row.scope === "workspace";
  return row.scope === "workspace" || (!!sessionId && row.session_id === sessionId);
}

function monitoringState(row, resolveSafePath) {
  const target = row.target ? resolveSafePath(resolve(row.target)) : null;
  if (!target) return { availability: "missing" };
  try {
    const previewScriptPath = join(target, PREVIEW_SCRIPT_FILE);
    const contentScriptPath = join(target, CONTENT_SCRIPT_FILE);
    if (!statSync(target).isDirectory() || !statSync(previewScriptPath).isFile() || !statSync(contentScriptPath).isFile()) {
      return { availability: "missing" };
    }
    return {
      availability: "ready",
      format: row.mime_type === DIFF_MIME_TYPE ? "diff" : "text",
      scriptDirectory: target,
    };
  } catch {
    return { availability: "missing" };
  }
}

function pathState(row, resolveSafePath) {
  const target = row.target ? resolveSafePath(resolve(row.target)) : null;
  if (!target) return { availability: "missing", path: row.target };
  try {
    const stat = statSync(target);
    const expectedDirectory = row.kind === "directory";
    if (expectedDirectory !== stat.isDirectory()) return { availability: "missing", path: target };
    return { availability: "ready", path: target, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
  } catch {
    return { availability: "missing", path: target };
  }
}

function pinnedWidgetBase(row) {
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    scope: row.scope,
    sessionId: row.session_id ?? null,
    groupId: row.group_id ?? null,
    position: Number(row.position),
    mimeType: row.mime_type ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function liveInterfaceAvailability(tunnel, status) {
  if (tunnel?.url) return "ready";
  if (["opening", "recovering"].includes(status)) return "opening";
  return status === "failed" ? "error" : "closed";
}

async function liveInterfaceDto(state, row, base, activeTunnels) {
  const hublot = await state.appStore.repositories.hublots.find(row.hublot_id);
  const tunnel = activeTunnels?.find((item) => item.id === row.hublot_id) ?? null;
  const status = tunnel?.status ?? hublot?.status ?? "closed";
  return {
    ...base,
    hublotId: row.hublot_id,
    availability: liveInterfaceAvailability(tunnel, status),
    status,
    url: tunnel?.url ?? null,
    port: hublot?.port ?? null,
    error: hublot?.last_error ?? null,
  };
}

export async function pinnedWidgetDto(state, row, { resolveSafePath, activeTunnels = null } = {}) {
  const base = pinnedWidgetBase(row);
  if (row.kind === "live_interface") return liveInterfaceDto(state, row, base, activeTunnels);
  if (row.kind === "monitoring") return { ...base, ...monitoringState(row, resolveSafePath) };
  if (["image", "video", "audio", "markdown", "file", "directory"].includes(row.kind)) return { ...base, ...pathState(row, resolveSafePath) };
  if (row.kind === "builtin") return { ...base, availability: "ready", builtin: row.target };
  return { ...base, availability: "ready", url: row.target };
}

export async function listPinnedWidgets(state, { sessionId = null, scope = "session", resolveSafePath, listTunnels = () => [] } = {}) {
  const repository = state.appStore.repositories.pinnedWidgets;
  const activeTunnels = await listTunnels(state);
  const visibility = { scope, sessionId };
  return {
    widgets: await Promise.all((await repository.list({ visibility }))
      .filter((row) => rowVisible(row, sessionId, scope))
      .map((row) => pinnedWidgetDto(state, row, { resolveSafePath, activeTunnels }))),
    groups: (await repository.listGroups({ visibility }))
      .filter((row) => rowVisible(row, sessionId, scope))
      .map((row) => ({
        id: row.id, name: row.name, scope: row.scope, sessionId: row.session_id ?? null,
        position: Number(row.position), createdAt: row.created_at, updatedAt: row.updated_at,
      })),
  };
}

export async function ensurePinnedHublot(state, hublot) {
  if (!hublot) return null;
  const repository = state.appStore.repositories.pinnedWidgets;
  const existing = (await repository.list({ hublotId: hublot.id })).find((row) => row.hublot_id === hublot.id);
  const scope = hublot.owner_id == null ? "workspace" : "session";
  const now = new Date().toISOString();
  if (existing) {
    if (existing.owner_id !== (hublot.owner_id ?? null) || existing.scope !== scope) {
      const oldIdentity = { ownerId: existing.owner_id, scope: existing.scope };
      const nextIdentity = { ownerId: hublot.owner_id ?? null, scope };
      await state.appStore.transaction(async () => {
        await repository.update(existing.id, {
          owner_id: nextIdentity.ownerId,
          scope: nextIdentity.scope,
          group_id: null,
          position: await repository.nextPosition({ ...nextIdentity, groupId: null }),
          updated_at: now,
        });
        await normalizeContainer(repository, oldIdentity, existing.group_id ?? null);
      });
    }
    return await repository.find(existing.id);
  }
  return await repository.create({
    id: `hublot:${hublot.id}`,
    ownerId: hublot.owner_id ?? null,
    scope,
    kind: "live_interface",
    label: String(hublot.label || "Live interface").trim().slice(0, LABEL_MAX_CHARS),
    position: await repository.nextPosition({ ownerId: hublot.owner_id ?? null, scope }),
    hublotId: hublot.id,
    createdAt: hublot.created_at ?? now,
    updatedAt: now,
  });
}

function normalizeLabel(value, fallback) {
  const label = String(value ?? fallback ?? "").trim().slice(0, LABEL_MAX_CHARS);
  if (!label) throw Object.assign(new Error("widget label is required"), { statusCode: 400 });
  return label;
}

async function assertGroup(repository, groupId, identity) {
  if (!groupId) return null;
  const group = await repository.findGroup(groupId);
  if (!group) throw Object.assign(new Error(NO_SUCH_PINNED_WIDGET_GROUP_ERROR), { statusCode: 404 });
  if (group.scope !== identity.scope || group.owner_id !== identity.ownerId) {
    throw Object.assign(new Error("widget and group scopes do not match"), { statusCode: 409 });
  }
  return group;
}

async function normalizeContainer(repository, identity, groupId) {
  const items = (await repository.list({ scope: identity.scope, ownerId: identity.ownerId, groupId }))
    .filter((item) => item.scope === identity.scope && item.owner_id === identity.ownerId && item.group_id === groupId)
    .sort((a, b) => Number(a.position) - Number(b.position) || a.id.localeCompare(b.id));
  await Promise.all(items.map((item, position) => Number(item.position) !== position
    ? repository.update(item.id, { position })
    : null));
}

async function normalizeGroupContainer(repository, identity) {
  const groups = (await repository.listGroups({ scope: identity.scope, ownerId: identity.ownerId }))
    .filter((group) => group.scope === identity.scope && group.owner_id === identity.ownerId)
    .sort((a, b) => Number(a.position) - Number(b.position) || a.id.localeCompare(b.id));
  await Promise.all(groups.map((group, position) => Number(group.position) !== position
    ? repository.updateGroup(group.id, { position })
    : null));
}

async function reorderWidget(state, row, { groupId, beforeId, identity = null }, now) {
  const repository = state.appStore.repositories.pinnedWidgets;
  const oldIdentity = { scope: row.scope, ownerId: row.owner_id };
  const nextIdentity = identity ?? oldIdentity;
  const scopeChanged = nextIdentity.scope !== oldIdentity.scope || nextIdentity.ownerId !== oldIdentity.ownerId;
  const nextGroupId = groupId === undefined ? (scopeChanged ? null : row.group_id) : groupId || null;
  await assertGroup(repository, nextGroupId, nextIdentity);
  const oldGroupId = row.group_id ?? null;
  if (!scopeChanged && beforeId === row.id && nextGroupId === oldGroupId) return row;
  const siblings = (await repository.list({ scope: nextIdentity.scope, ownerId: nextIdentity.ownerId, groupId: nextGroupId }))
    .filter((item) => item.id !== row.id && item.scope === nextIdentity.scope && item.owner_id === nextIdentity.ownerId && item.group_id === nextGroupId)
    .sort((a, b) => Number(a.position) - Number(b.position) || a.id.localeCompare(b.id));
  let index = beforeId ? siblings.findIndex((item) => item.id === beforeId) : siblings.length;
  if (beforeId && index < 0) throw Object.assign(new Error("reorder target is not in the destination group"), { statusCode: 409 });
  siblings.splice(index, 0, row);
  await state.appStore.transaction(async () => {
    await Promise.all(siblings.map(async (item, position) => repository.update(item.id, {
      position,
      ...(item.id === row.id ? {
        owner_id: nextIdentity.ownerId,
        scope: nextIdentity.scope,
        group_id: nextGroupId,
        updated_at: now,
      } : {}),
    })));
    if (scopeChanged || oldGroupId !== nextGroupId) await normalizeContainer(repository, oldIdentity, oldGroupId);
  });
  return await repository.find(row.id);
}

function assertRequestBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw Object.assign(new Error("request body must be a JSON object"), { statusCode: 400 });
  }
  return body;
}

function sendError(json, res, error) {
  const explicitStatus = Number(error?.statusCode);
  const constraintViolation = String(error?.code ?? "").startsWith("SQLITE_CONSTRAINT");
  const status = Number.isInteger(explicitStatus) && explicitStatus >= HTTP_CLIENT_ERROR_MIN && explicitStatus <= HTTP_SERVER_ERROR_MAX
    ? explicitStatus
    : constraintViolation ? HTTP_CONFLICT : HTTP_INTERNAL_SERVER_ERROR;
  const message = status === HTTP_INTERNAL_SERVER_ERROR
    ? "internal server error"
    : constraintViolation && !Number.isInteger(explicitStatus)
      ? "request conflicts with existing pinned widget state"
      : String(error?.message || "request failed");
  json(res, status, { error: message });
}

function materializeMonitoringTarget(body, { state, resolveSafePath, monitorRoot, widgetId }) {
  const cwd = resolveSafePath(resolve(String(body.cwd || state.config.PI_DIR)));
  if (!cwd || !statSync(cwd).isDirectory()) throw Object.assign(new Error("monitoring cwd is outside the allowed roots or is not a directory"), { statusCode: 403 });
  if (body.format !== undefined && body.format !== "text" && body.format !== "diff") {
    throw Object.assign(new Error("monitoring format must be text or diff"), { statusCode: 400 });
  }
  const target = materializeMonitoringScripts({ id: widgetId, previewScript: body.previewScript, contentScript: body.contentScript, cwd, root: monitorRoot });
  return {
    kind: "monitoring", target,
    mimeType: body.format === "diff" ? DIFF_MIME_TYPE : "text/plain; charset=utf-8",
    size: null, mtimeMs: null, fallbackLabel: "Monitor", cleanupTarget: target,
  };
}

function materializePathTarget(body, resolveSafePath) {
  const target = resolveSafePath(resolve(String(body.path)));
  if (!target) throw Object.assign(new Error("path is outside the allowed workspace roots"), { statusCode: 403 });
  let stat;
  try { stat = statSync(target); }
  catch (error) { throw Object.assign(new Error("pinned path is unavailable"), { statusCode: 404, cause: error }); }
  if (!stat.isDirectory() && !stat.isFile()) throw Object.assign(new Error("pinned path must be a regular file or directory"), { statusCode: 415 });
  const { kind, mimeType } = classifyPinnedPath(target, stat);
  return { kind, target, mimeType, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs), fallbackLabel: basename(target) };
}

async function materializeHublotTarget(body, { state, ensurePinnedHublot }) {
  const hublot = await state.appStore.repositories.hublots.find(String(body.hublotId));
  if (!hublot) throw Object.assign(new Error("no such live interface"), { statusCode: 404 });
  return { pinnedWidget: await ensurePinnedHublot(state, hublot) };
}

function materializeUrlTarget(body) {
  let url;
  try { url = new URL(String(body.url)); }
  catch (error) { throw Object.assign(new Error("pinned link must be a valid URL"), { statusCode: 400, cause: error }); }
  if (url.protocol !== "https:") throw Object.assign(new Error("only https links can be pinned"), { statusCode: 400 });
  if (url.username || url.password) throw Object.assign(new Error("pinned links cannot contain credentials"), { statusCode: 400 });
  if (url.href.length > MAX_URL_CHARS) throw Object.assign(new Error("pinned link is too long"), { statusCode: 413 });
  return { kind: "link", target: url.href, mimeType: null, size: null, mtimeMs: null, fallbackLabel: url.hostname };
}

async function materializePinnedWidgetTarget(body, options) {
  if (body.previewScript !== undefined || body.contentScript !== undefined) return materializeMonitoringTarget(body, options);
  if (body.path) return materializePathTarget(body, options.resolveSafePath);
  if (body.hublotId) return materializeHublotTarget(body, options);
  if (body.url) return materializeUrlTarget(body);
  throw Object.assign(new Error("path, hublotId, https url, or monitoring scripts are required"), { statusCode: 400 });
}

async function findDuplicatePinnedWidget(repository, identity, materialized) {
  return (await repository.list({
    scope: identity.scope, ownerId: identity.ownerId, kind: materialized.kind, target: materialized.target,
  })).find((item) => item.scope === identity.scope && item.owner_id === identity.ownerId
    && item.kind === materialized.kind && item.target === materialized.target);
}

async function createPinnedWidgetRecord(repository, identity, materialized, body, widgetId) {
  const groupId = body.groupId ? String(body.groupId) : null;
  await assertGroup(repository, groupId, identity);
  const now = new Date().toISOString();
  return repository.create({
    id: widgetId, ...identity, groupId, kind: materialized.kind,
    label: normalizeLabel(body.label, materialized.fallbackLabel),
    position: await repository.nextPosition({ ...identity, groupId }), target: materialized.target,
    mimeType: materialized.mimeType, size: materialized.size, mtimeMs: materialized.mtimeMs,
    createdAt: now,
  });
}

function cleanupMaterializedTargetOnFailure(materialized, widgetCreated) {
  if (materialized?.cleanupTarget && !widgetCreated) rmSync(materialized.cleanupTarget, { recursive: true, force: true });
}

function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (!match[1] && !match[2])) throw new Error("invalid byte range");
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isInteger(suffix) || suffix <= 0) throw new Error("invalid byte range");
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= size) {
    throw new Error("range not satisfiable");
  }
  return { start, end: Math.min(end, size - 1) };
}

function statArtifact(target, unavailableMessage) {
  try {
    const stat = statSync(target);
    if (!stat.isFile()) throw Object.assign(new Error(unavailableMessage), { statusCode: 404 });
    return stat;
  } catch (error) {
    if (error?.statusCode) throw error;
    throw Object.assign(new Error(unavailableMessage), { statusCode: 404, cause: error });
  }
}

async function mediaTarget(state, widgetId, resolveSafePath, imageSource = null) {
  const row = await state.appStore.repositories.pinnedWidgets.find(widgetId);
  if (!row) throw Object.assign(new Error(NO_SUCH_PINNED_WIDGET_ERROR), { statusCode: 404 });
  if (imageSource !== null) return markdownImageTarget(row, imageSource, resolveSafePath);
  // A PDF pinned before PDFs had a preview is stored as a generic file; it is the same document.
  const pinnedMime = row.kind === "file" && row.mime_type === GENERIC_FILE_MIME && extname(String(row.target ?? "")).toLowerCase() === PDF_EXTENSION
    ? PDF_MIME
    : row.mime_type;
  // The viewer draws a PDF itself from its bytes, so it is read like a picture or a video.
  if (!INLINE_KINDS.has(row.kind) && pinnedMime !== PDF_MIME) throw Object.assign(new Error("widget is not safe inline media"), { statusCode: 415 });
  const target = row.target ? resolveSafePath(resolve(row.target)) : null;
  if (!target) throw Object.assign(new Error("pinned media is unavailable"), { statusCode: 404 });
  const stat = statArtifact(target, "pinned media is unavailable");
  const classification = classifyPinnedPath(target, stat);
  if (classification.kind !== row.kind || classification.mimeType !== pinnedMime) {
    throw Object.assign(new Error("pinned media type changed; re-pin it before display"), { statusCode: 415 });
  }
  return { row, target, stat, mimeType: classification.mimeType, displayName: basename(target) };
}

function markdownDocumentTarget(row, resolveSafePath) {
  if (row.kind !== "markdown") throw Object.assign(new Error("widget is not a Markdown artifact"), { statusCode: 415 });
  const document = row.target ? resolveSafePath(resolve(row.target)) : null;
  if (!document) throw Object.assign(new Error("pinned Markdown is unavailable"), { statusCode: 404 });
  const documentType = classifyPinnedPath(document, statArtifact(document, "pinned Markdown is unavailable"));
  if (documentType.kind !== "markdown" || documentType.mimeType !== row.mime_type) {
    throw Object.assign(new Error("pinned Markdown type changed; re-pin it before display"), { statusCode: 415 });
  }
  return document;
}

function markdownImagePath(source) {
  let path;
  try { path = decodeURIComponent(source.split(/[?#]/, 1)[0]); }
  catch { throw Object.assign(new Error("invalid image path"), { statusCode: 400 }); }
  if (!path || /[\x00-\x1f\x7f\\]/.test(path) || /^[a-z][a-z\d+.-]*:/i.test(path) || path.startsWith("//")) {
    throw Object.assign(new Error("invalid image path"), { statusCode: 400 });
  }
  return path;
}

function markdownImageTarget(row, source, resolveSafePath) {
  const document = markdownDocumentTarget(row, resolveSafePath);
  const target = resolveSafePath(resolve(dirname(document), markdownImagePath(source)));
  if (!target) throw Object.assign(new Error("image path outside the allowed roots"), { statusCode: 403 });
  const stat = statArtifact(target, "Markdown image is unavailable");
  const classification = classifyPinnedPath(target, stat);
  if (classification.kind !== "image") throw Object.assign(new Error("Markdown resource is not an image"), { statusCode: 415 });
  return { row, target, stat, mimeType: classification.mimeType, displayName: basename(target) };
}

async function htmlTarget(state, widgetId, resolveSafePath) {
  const row = await state.appStore.repositories.pinnedWidgets.find(widgetId);
  if (!row) throw Object.assign(new Error(NO_SUCH_PINNED_WIDGET_ERROR), { statusCode: 404 });
  const isHtml = row.kind === "file" && String(row.mime_type ?? "").startsWith("text/html");
  if (!isHtml) throw Object.assign(new Error("widget is not an HTML artifact"), { statusCode: 415 });
  const target = row.target ? resolveSafePath(resolve(row.target)) : null;
  if (!target) throw Object.assign(new Error("pinned HTML artifact is unavailable"), { statusCode: 404 });
  const stat = statArtifact(target, "pinned HTML artifact is unavailable");
  const classification = classifyPinnedPath(target, stat);
  if (classification.kind !== "file" || !String(classification.mimeType ?? "").startsWith("text/html")) {
    throw Object.assign(new Error("pinned HTML type changed; re-pin it before display"), { statusCode: 415 });
  }
  return { target, stat, mimeType: classification.mimeType };
}

export function materializeMonitoringScripts({ id: widgetId, previewScript, contentScript, cwd, root = join(homedir(), ".oyster", "monitoring-widgets") }) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(widgetId ?? ""))) {
    throw Object.assign(new Error("invalid monitoring widget id"), { statusCode: 400 });
  }
  for (const [name, script] of [["preview", previewScript], ["content", contentScript]]) {
    if (typeof script !== "string" || !script.startsWith("#!")) throw Object.assign(new Error(`${name} script must start with a shebang`), { statusCode: 400 });
    if (Buffer.byteLength(script) > MONITOR_SCRIPT_LIMIT_KIBIBYTES * BYTES_PER_KIBIBYTE) throw Object.assign(new Error(`${name} script is too large`), { statusCode: 413 });
  }
  const target = join(root, widgetId);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(target, { mode: 0o700 });
  try {
    for (const [name, script] of [[PREVIEW_SCRIPT_FILE, previewScript], [CONTENT_SCRIPT_FILE, contentScript]]) {
      const path = join(target, name);
      writeFileSync(path, script.endsWith("\n") ? script : `${script}\n`, { mode: 0o700, flag: "wx" });
      chmodSync(path, PRIVATE_DIRECTORY_MODE);
    }
    writeFileSync(join(target, "cwd"), String(cwd), { mode: 0o600, flag: "wx" });
    return target;
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
}

export function formatMonitoringPreview(value, limit = MONITOR_PREVIEW_CHARACTERS) {
  if (!Number.isInteger(limit) || limit <= 0) return "";
  const graphemes = [...GRAPHEME_SEGMENTER.segment(String(value ?? "").replace(/\r/g, ""))].map((part) => part.segment);
  if (graphemes.length <= limit) return graphemes.join("");
  return `${graphemes.slice(0, Math.max(0, limit - 1)).join("")}…`;
}

function monitoringTarget(row, resolveSafePath) {
  if (row?.kind !== "monitoring") throw Object.assign(new Error("widget is not a monitoring widget"), { statusCode: 415 });
  const target = row.target ? resolveSafePath(resolve(row.target)) : null;
  if (!target) throw Object.assign(new Error("monitoring scripts are unavailable"), { statusCode: 404 });
  return target;
}

function normalizeMonitoringCwd(value) {
  if (value.endsWith("\r\n")) return value.slice(0, CRLF_TRIM_END_INDEX);
  if (value.endsWith("\n")) return value.slice(0, -1);
  return value;
}

function readMonitoringCwd(target, resolveSafePath) {
  try {
    const cwdPath = join(target, "cwd");
    const cwdStat = statSync(cwdPath);
    if (!cwdStat.isFile() || cwdStat.size > MONITOR_CWD_METADATA_LIMIT_KIBIBYTES * BYTES_PER_KIBIBYTE) throw new Error("invalid monitoring cwd metadata");
    const cwdValue = normalizeMonitoringCwd(readFileSync(cwdPath, "utf8"));
    if (!cwdValue || /[\0\r\n]/.test(cwdValue)) throw new Error("invalid monitoring cwd metadata");
    const cwd = resolveSafePath(resolve(cwdValue));
    if (!cwd || !statSync(cwd).isDirectory()) throw new Error("invalid monitoring cwd");
    return cwd;
  } catch (error) {
    throw Object.assign(new Error("monitoring working directory is unavailable"), { statusCode: 404, cause: error });
  }
}

function monitoringExecOptions(mode, cwd) {
  return {
    cwd,
    timeout: mode === "content" ? MONITOR_CONTENT_TIMEOUT_MS : MONITOR_PREVIEW_TIMEOUT_MS,
    maxBuffer: mode === "content" ? MONITOR_CONTENT_LIMIT : MONITOR_PREVIEW_LIMIT,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", TERM: "dumb" },
  };
}

export async function runMonitoringScript(row, mode, { resolveSafePath, execFileImpl = execFileAsync } = {}) {
  if (mode !== "preview" && mode !== "content") throw Object.assign(new Error("monitoring mode must be preview or content"), { statusCode: 400 });
  const target = monitoringTarget(row, resolveSafePath);
  const script = join(target, mode === "content" ? CONTENT_SCRIPT_FILE : PREVIEW_SCRIPT_FILE);
  const cwd = readMonitoringCwd(target, resolveSafePath);
  try {
    const result = await execFileImpl(script, [], monitoringExecOptions(mode, cwd));
    return String(result?.stdout ?? "").replace(/\s+$/, "");
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).trim().slice(0, MAX_ERROR_DETAIL_CHARS);
    const detailSuffix = detail ? `: ${detail}` : "";
    throw Object.assign(new Error(`monitoring script failed${detailSuffix}`), { statusCode: 422 });
  }
}

/** Convert browser-incompatible video containers once, then serve the cached MP4 with range support. */
export async function preparePinnedVideo(state, media, {
  ffmpegBin = process.env.FFMPEG_BIN || "ffmpeg",
  cacheRoot = join(tmpdir(), `oyster-pinned-widget-media-${process.getuid?.() ?? "user"}`),
  execFileImpl = execFileAsync,
} = {}) {
  if (media.row.kind !== "video" || BROWSER_VIDEO_MIME.has(media.mimeType)) return media;
  const fingerprint = createHash("sha256")
    .update(`${media.target}\0${media.stat.size}\0${Math.trunc(media.stat.mtimeMs)}`)
    .digest("hex");
  mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const cacheStat = lstatSync(cacheRoot);
  if (!cacheStat.isDirectory()) {
    throw Object.assign(new Error("video conversion cache is unavailable"), { statusCode: 500 });
  }
  chmodSync(cacheRoot, PRIVATE_DIRECTORY_MODE);
  const target = join(cacheRoot, `${fingerprint}.mp4`);
  const cached = () => {
    try {
      const stat = lstatSync(target);
      return stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  };
  if (!cached()) {
    const transcodes = (state.pinnedWidgetTranscodes ??= new Map());
    const pending = transcodes.get(fingerprint);
    if (pending) await pending;
    else {
      const temporary = `${target}.${process.pid}.${randomBytes(CACHE_TEMPORARY_SUFFIX_BYTES).toString("hex")}.part`;
      const task = (async () => {
        try {
          await execFileImpl(ffmpegBin, [
            "-hide_banner", "-loglevel", "error", "-y", "-i", media.target,
            "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast",
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", "-f", "mp4", temporary,
          ], { timeout: 120_000, maxBuffer: CONVERTED_VIDEO_MAX_BUFFER_MIBIBYTES * BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE });
          if (!existsSync(temporary) || statSync(temporary).size === 0) throw new Error("video conversion produced no playable output");
          renameSync(temporary, target);
        } catch (error) {
          rmSync(temporary, { force: true });
          const unavailable = error?.code === "ENOENT"
            ? new Error("this video needs FFmpeg for browser playback, but FFmpeg is not installed")
            : new Error(`video conversion failed: ${String(error?.stderr || error?.message || error).trim().slice(0, VIDEO_CONVERSION_ERROR_MAX_CHARS)}`);
          unavailable.statusCode = 415;
          throw unavailable;
        }
      })();
      transcodes.set(fingerprint, task);
      try { await task; } finally { transcodes.delete(fingerprint); }
    }
  }
  if (!cached()) throw Object.assign(new Error("converted video is unavailable"), { statusCode: 415 });
  return {
    ...media,
    target,
    stat: statSync(target),
    mimeType: "video/mp4",
    displayName: `${basename(media.target, extname(media.target))}.mp4`,
  };
}

export function createPinnedWidgetRoutes({
  state, requestContext, ensureSessionOwner, listTunnels = () => [], prepareVideo = preparePinnedVideo,
  executeMonitor = runMonitoringScript,
  monitorRoot = join(homedir(), ".oyster", "monitoring-widgets"),
}) {
  const { json, readJsonBody, resolveSafePath } = requestContext;
  const repository = state.appStore.repositories.pinnedWidgets;
  const emit = (type, value) => state.serverEvent?.({ type, ...value });
  const currentCollection = (body = {}) => listPinnedWidgets(state, {
    sessionId: body.sessionId ? String(body.sessionId) : null,
    scope: body.scope === "all" ? "all" : body.scope === "workspace" ? "workspace" : "session",
    resolveSafePath,
    listTunnels,
  });

  async function patchPinnedWidget(body) {
    const row = await repository.find(String(body.id ?? ""));
    if (!row) throw Object.assign(new Error(NO_SUCH_PINNED_WIDGET_ERROR), { statusCode: 404 });
    const now = new Date().toISOString();
    const nextLabel = body.label === undefined ? null : normalizeLabel(body.label);
    let updated = row;
    if (body.groupId !== undefined || body.beforeId !== undefined || body.scope !== undefined) {
      if (row.kind === "builtin" && body.scope !== undefined && body.scope !== row.scope) throw Object.assign(new Error("built-in widgets cannot change scope"), { statusCode: 409 });
      const identity = body.scope === undefined ? null : await scopeIdentity(body, ensureSessionOwner);
      updated = await reorderWidget(state, row, {
        groupId: body.groupId === undefined ? undefined : body.groupId ? String(body.groupId) : null,
        beforeId: body.beforeId ? String(body.beforeId) : null,
        identity,
      }, now);
    }
    if (nextLabel === null) return updated;
    await repository.update(row.id, { label: nextLabel, updated_at: now });
    return repository.find(row.id);
  }

  return {
    "GET /pinned-widgets": async (_req, res, url) => {
      json(res, HTTP_OK, await listPinnedWidgets(state, {
        sessionId: url.searchParams.get("sessionId"),
        scope: ["all", "workspace"].includes(url.searchParams.get("scope")) ? url.searchParams.get("scope") : "session",
        resolveSafePath,
        listTunnels,
      }));
    },

    "POST /pinned-widgets": async (req, res) => {
      const parsedBody = await readJsonBody(req, res);
      if (parsedBody === undefined) return;
      let materialized = null;
      let widgetCreated = false;
      try {
        const body = assertRequestBody(parsedBody);
        const identity = await scopeIdentity(body, ensureSessionOwner);
        const widgetId = id("widget");
        materialized = await materializePinnedWidgetTarget(body, {
          state,
          resolveSafePath,
          ensurePinnedHublot,
          monitorRoot,
          widgetId,
        });
        if (materialized.pinnedWidget) {
          json(res, HTTP_OK, {
            widget: await pinnedWidgetDto(state, materialized.pinnedWidget, { resolveSafePath, activeTunnels: await listTunnels(state) }),
            ...await currentCollection(body),
          });
          return;
        }
        const duplicate = await findDuplicatePinnedWidget(repository, identity, materialized);
        if (duplicate) {
          json(res, HTTP_OK, { widget: await pinnedWidgetDto(state, duplicate, { resolveSafePath, activeTunnels: await listTunnels(state) }), ...await currentCollection(body) });
          return;
        }
        const widget = await createPinnedWidgetRecord(repository, identity, materialized, body, widgetId);
        widgetCreated = true;
        const dto = await pinnedWidgetDto(state, widget, { resolveSafePath, activeTunnels: await listTunnels(state) });
        emit("pinned_widget_created", { widget: dto });
        json(res, HTTP_CREATED, { widget: dto, ...await currentCollection(body) });
      } catch (error) {
        cleanupMaterializedTargetOnFailure(materialized, widgetCreated);
        sendError(json, res, error);
      }
    },

    "PATCH /pinned-widgets": async (req, res) => {
      const parsedBody = await readJsonBody(req, res);
      if (parsedBody === undefined) return;
      try {
        const body = assertRequestBody(parsedBody);
        const updated = await patchPinnedWidget(body);
        const dto = await pinnedWidgetDto(state, updated, { resolveSafePath, activeTunnels: await listTunnels(state) });
        emit("pinned_widget_updated", { widget: dto });
        json(res, HTTP_OK, { widget: dto, ...await currentCollection(body) });
      } catch (error) { sendError(json, res, error); }
    },

    "DELETE /pinned-widgets": async (req, res, url) => {
      try {
        const widgetId = String(url.searchParams.get("id") ?? "");
        const row = await repository.find(widgetId);
        if (!row) throw Object.assign(new Error(NO_SUCH_PINNED_WIDGET_ERROR), { statusCode: 404 });
        if (row.kind === "builtin") throw Object.assign(new Error("built-in widgets cannot be unpinned"), { statusCode: 409 });
        await state.appStore.transaction(async () => {
          await repository.delete(widgetId);
          await normalizeContainer(repository, { scope: row.scope, ownerId: row.owner_id }, row.group_id);
        });
        emit("pinned_widget_deleted", { widgetId });
        json(res, HTTP_OK, { unpinned: widgetId });
      } catch (error) { sendError(json, res, error); }
    },

    "POST /pinned-widget-groups": async (req, res) => {
      const parsedBody = await readJsonBody(req, res);
      if (parsedBody === undefined) return;
      try {
        const body = assertRequestBody(parsedBody);
        const identity = await scopeIdentity(body, ensureSessionOwner);
        const now = new Date().toISOString();
        const group = await repository.createGroup({
          id: id("group"), ...identity, name: normalizeLabel(body.name).slice(0, GROUP_NAME_MAX_CHARS),
          position: await repository.nextGroupPosition(identity), createdAt: now,
        });
        emit("pinned_widget_updated", { group });
        json(res, HTTP_CREATED, { group, ...await currentCollection(body) });
      } catch (error) { sendError(json, res, error); }
    },

    "PATCH /pinned-widget-groups": async (req, res) => {
      const parsedBody = await readJsonBody(req, res);
      if (parsedBody === undefined) return;
      try {
        const body = assertRequestBody(parsedBody);
        const group = await repository.findGroup(String(body.id ?? ""));
        if (!group) throw Object.assign(new Error(NO_SUCH_PINNED_WIDGET_GROUP_ERROR), { statusCode: 404 });
        const now = new Date().toISOString();
        const oldIdentity = { scope: group.scope, ownerId: group.owner_id };
        const nextIdentity = body.scope === undefined ? oldIdentity : await scopeIdentity(body, ensureSessionOwner);
        const scopeChanged = nextIdentity.scope !== oldIdentity.scope || nextIdentity.ownerId !== oldIdentity.ownerId;
        await state.appStore.transaction(async () => {
          if (scopeChanged) {
            await repository.updateGroup(group.id, {
              owner_id: nextIdentity.ownerId,
              scope: nextIdentity.scope,
              position: await repository.nextGroupPosition(nextIdentity),
              updated_at: now,
            });
            await Promise.all((await repository.list({ groupId: group.id }))
              .filter((widget) => widget.group_id === group.id)
              .map((widget) => repository.update(widget.id, {
                owner_id: nextIdentity.ownerId,
                scope: nextIdentity.scope,
                updated_at: now,
              })));
            await normalizeGroupContainer(repository, oldIdentity);
          }
          if (body.name !== undefined) await repository.updateGroup(group.id, { name: normalizeLabel(body.name).slice(0, GROUP_NAME_MAX_CHARS), updated_at: now });
        });
        const updated = await repository.findGroup(group.id);
        emit("pinned_widget_updated", { group: updated });
        json(res, HTTP_OK, { group: updated, ...await currentCollection(body) });
      } catch (error) { sendError(json, res, error); }
    },

    "DELETE /pinned-widget-groups": async (req, res, url) => {
      try {
        const groupId = String(url.searchParams.get("id") ?? "");
        const group = await repository.findGroup(groupId);
        if (!group) throw Object.assign(new Error(NO_SUCH_PINNED_WIDGET_GROUP_ERROR), { statusCode: 404 });
        const children = (await repository.list({ groupId })).filter((item) => item.group_id === groupId);
        const ungroup = url.searchParams.get("ungroup") === "1";
        const deleteWidgets = url.searchParams.get("deleteWidgets") === "1";
        if (deleteWidgets && children.some((item) => item.kind === "builtin")) {
          throw Object.assign(new Error("built-in widgets cannot be unpinned"), { statusCode: 409 });
        }
        if (children.length && !ungroup && !deleteWidgets) {
          throw Object.assign(new Error("group is not empty; request ungroup=1 to keep its widgets or deleteWidgets=1 to remove them"), { statusCode: 409 });
        }
        await state.appStore.transaction(async () => {
          await Promise.all(children.map((item) => deleteWidgets
            ? repository.delete(item.id)
            : repository.update(item.id, { group_id: null, updated_at: new Date().toISOString() })));
          await repository.deleteGroup(groupId);
          await normalizeContainer(repository, { scope: group.scope, ownerId: group.owner_id }, null);
        });
        emit("pinned_widget_updated", { groupId, deleted: true, deletedWidgetIds: deleteWidgets ? children.map((item) => item.id) : [] });
        json(res, HTTP_OK, { deleted: groupId, deletedWidgets: deleteWidgets ? children.map((item) => item.id) : [] });
      } catch (error) { sendError(json, res, error); }
    },

    "GET /pinned-widget-monitor-preview": async (_req, res, url) => {
      try {
        const row = await repository.find(String(url.searchParams.get("id") ?? ""));
        if (!row) throw Object.assign(new Error(NO_SUCH_PINNED_WIDGET_ERROR), { statusCode: 404 });
        const preview = formatMonitoringPreview(await executeMonitor(row, "preview", { resolveSafePath }));
        json(res, HTTP_OK, { id: row.id, preview });
      } catch (error) { sendError(json, res, error); }
    },

    "GET /pinned-widget-monitor-content": async (_req, res, url) => {
      try {
        const row = await repository.find(String(url.searchParams.get("id") ?? ""));
        if (!row) throw Object.assign(new Error(NO_SUCH_PINNED_WIDGET_ERROR), { statusCode: 404 });
        const content = await executeMonitor(row, "content", { resolveSafePath });
        json(res, HTTP_OK, { id: row.id, content, format: row.mime_type === DIFF_MIME_TYPE ? "diff" : "text" });
      } catch (error) { sendError(json, res, error); }
    },

    "GET /pinned-widget-content": async (_req, res, url) => {
      try {
        const row = await repository.find(String(url.searchParams.get("id") ?? ""));
        if (!row) throw Object.assign(new Error(NO_SUCH_PINNED_WIDGET_ERROR), { statusCode: 404 });
        if (row.kind !== "markdown") throw Object.assign(new Error("widget is not a readable text artifact"), { statusCode: 415 });
        const target = row.target ? resolveSafePath(resolve(row.target)) : null;
        if (!target) throw Object.assign(new Error("pinned text artifact is unavailable"), { statusCode: 404 });
        const stat = statArtifact(target, "pinned text artifact is unavailable");
        const classification = classifyPinnedPath(target, stat);
        if (classification.kind !== "markdown" || classification.mimeType !== row.mime_type) {
          throw Object.assign(new Error("pinned text type changed; re-pin it before display"), { statusCode: 415 });
        }
        if (stat.size > TEXT_ARTIFACT_MAX_MIBIBYTES * BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE) throw Object.assign(new Error("text artifact is too large to display"), { statusCode: 413 });
        json(res, HTTP_OK, { id: row.id, path: target, content: readFileSync(target, "utf8") });
      } catch (error) { sendError(json, res, error); }
    },

    "GET /pinned-widget-html": async (req, res, url) => {
      try {
        const { target, stat, mimeType } = await htmlTarget(state, String(url.searchParams.get("id") ?? ""), resolveSafePath);
        res.writeHead(HTTP_OK, {
          "content-type": mimeType,
          "content-length": stat.size,
          "cache-control": PRIVATE_NO_CACHE_HEADER,
          "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        });
        if (stat.size === 0) { res.end(); return; }
        const stream = createReadStream(target);
        const destroy = () => stream.destroy();
        req.once("aborted", destroy);
        res.once("close", destroy);
        stream.once("error", () => { if (!res.writableEnded) res.destroy(); });
        stream.pipe(res);
      } catch (error) { sendError(json, res, error); }
    },

    "HEAD /pinned-widget-media": async (req, res, url) => {
      try {
        const { stat, mimeType } = await prepareVideo(state, await mediaTarget(state, String(url.searchParams.get("id") ?? ""), resolveSafePath, url.searchParams.get("src")));
        res.writeHead(HTTP_OK, {
          "content-type": mimeType, "content-length": stat.size, "accept-ranges": "bytes",
          "cache-control": PRIVATE_NO_CACHE_HEADER, "x-content-type-options": "nosniff",
        });
        res.end();
      } catch (error) {
        const status = Number(error?.statusCode);
        res.writeHead(Number.isInteger(status) && status >= HTTP_CLIENT_ERROR_MIN && status <= HTTP_SERVER_ERROR_MAX ? status : HTTP_INTERNAL_SERVER_ERROR);
        res.end();
      }
    },

    "GET /pinned-widget-media": async (req, res, url) => {
      try {
        const { target, stat, mimeType, displayName } = await prepareVideo(state, await mediaTarget(state, String(url.searchParams.get("id") ?? ""), resolveSafePath, url.searchParams.get("src")));
        const etag = `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;
        if (!req.headers.range && req.headers["if-none-match"] === etag) {
          res.writeHead(HTTP_NOT_MODIFIED, { etag, "cache-control": PRIVATE_NO_CACHE_HEADER });
          res.end();
          return;
        }
        let range = null;
        try { range = parseRange(req.headers.range, stat.size); }
        catch {
          res.writeHead(HTTP_RANGE_NOT_SATISFIABLE, { "content-range": `bytes */${stat.size}`, "accept-ranges": "bytes" });
          res.end();
          return;
        }
        const start = range?.start ?? 0;
        const end = range?.end ?? Math.max(0, stat.size - 1);
        const headers = {
          "content-type": mimeType,
          "content-length": stat.size === 0 ? 0 : end - start + 1,
          "accept-ranges": "bytes",
          "cache-control": PRIVATE_NO_CACHE_HEADER,
          "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(displayName)}`,
          "content-security-policy": mimeType === "image/svg+xml"
            ? "default-src 'none'; sandbox; style-src 'unsafe-inline'"
            : "default-src 'none'; sandbox",
          "x-content-type-options": "nosniff",
          etag,
        };
        if (range) headers["content-range"] = `bytes ${start}-${end}/${stat.size}`;
        res.writeHead(range ? HTTP_PARTIAL_CONTENT : HTTP_OK, headers);
        if (stat.size === 0) { res.end(); return; }
        const stream = createReadStream(target, { start, end });
        const destroy = () => stream.destroy();
        req.once("aborted", destroy);
        res.once("close", destroy);
        stream.once("error", () => { if (!res.writableEnded) res.destroy(); });
        stream.pipe(res);
      } catch (error) { sendError(json, res, error); }
    },
  };
}
