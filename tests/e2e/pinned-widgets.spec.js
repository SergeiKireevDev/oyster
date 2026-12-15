// Pinned Widgets — built-in artifacts, managed live interfaces, and mobile drawer continuity.
//
// Drives the real Docker UI. A managed live-interface widget still uses the
// compatibility /tunnels lifecycle, while its user-facing representation is a
// compact Pinned Widget tile and never an eager iframe.

import { test, expect } from "@playwright/test";
import { login, api, dexec, waitFor, currentSessionId, MOBILE_VIEWPORT, swipe } from "./lib/harness.js";
import { ensureContainer, teardownContainer } from "./lib/reset.js";

test.beforeEach(async () => { await ensureContainer(); });
test.afterEach(() => { teardownContainer(); });

function workspaceMarkerName() {
  return `e2e-pinned-widget-${Date.now()}.txt`;
}

async function explorerFileNames(page) {
  return page.locator("#mBody .m-option.file").evaluateAll((elements) =>
    elements.map((element) => (element.getAttribute("title") || element.textContent || "").split(/[\\/]/).pop().trim()).filter(Boolean)
  );
}

async function expectFileExplorerPopulated(page, markerName) {
  await expect(page.locator("#overlay")).toHaveClass(/open/, { timeout: 10000 });
  await expect(page.locator("#mTitle")).toHaveText("File explorer", { timeout: 10000 });
  await expect.poll(
    async () => page.locator("#mBody").textContent().catch(() => ""),
    { timeout: 15000, message: "file explorer body to list the workspace marker" }
  ).toContain(markerName);
  const names = await explorerFileNames(page);
  expect(names).toContain(markerName);
  return names;
}

async function expectWidgetSidebarOpen(page, mobile) {
  if (mobile) await expect(page.locator("#hublots")).toHaveClass(/open/);
}

async function touchDragTo(page, source, target) {
  const sourceBox = await source.boundingBox();
  const targetBox = await target.boundingBox();
  if (!sourceBox || !targetBox) throw new Error("touch drag source or target is not visible");
  const from = { x: sourceBox.x + sourceBox.width / 2, y: sourceBox.y + sourceBox.height / 2 };
  const to = { x: targetBox.x + targetBox.width / 2, y: targetBox.y + targetBox.height / 2 };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...from, id: 1 }] });
  await page.waitForTimeout(350);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...to, id: 1 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

async function body(page, { mobile = false } = {}) {
  const marker = `e2e-widget-${Date.now()}`;
  const brief = marker;

  await login(page);
  const sessionId = await waitFor(() => currentSessionId(page), {
    timeout: 30000, label: "a session id",
  });

  const markerName = workspaceMarkerName();
  const saved = await api("POST", "/file-save", {
    path: `/workspace/${markerName}`,
    content: "pinned widget e2e marker\n",
  });
  expect(saved.status).toBe(200);

  if (mobile) {
    await swipe(page, "left");
    await page.waitForFunction(() => document.getElementById("hublots")?.classList.contains("open"));
  }

  // The built-in Files widget opens the native explorer. Closing an operation
  // must return to the still-open widget drawer on mobile.
  const filesWidget = page.locator("#hublots .pinned-widget-cell", { hasText: "Files" }).first();
  await expect(filesWidget).toBeVisible();
  await filesWidget.locator(".pinned-widget-tile").click();
  const sidebarFiles = await expectFileExplorerPopulated(page, markerName);

  // Exercise the browser's real file chooser and raw upload request rather
  // than seeding every explorer file through the JSON save API.
  const uploadName = `e2e-upload-${Date.now()}.json`;
  const uploadContent = Buffer.alloc(9 * 1024 * 1024 + 17, 0x78);
  const uploadResponses = [];
  const collectUploadResponse = (response) => {
    const url = new URL(response.url());
    if (response.request().method() === "POST"
      && url.pathname === "/file-upload"
      && url.searchParams.get("name") === uploadName) uploadResponses.push(response);
  };
  page.on("response", collectUploadResponse);
  const chooser = page.waitForEvent("filechooser");
  await page.locator('#mActions button[title^="upload local files"]').click();
  await (await chooser).setFiles({
    name: uploadName,
    // This MIME type previously made Hub buffer an 8 MiB chunk as JSON and
    // reject it against the smaller JSON request limit with HTTP 413.
    mimeType: "application/json",
    buffer: uploadContent,
  });
  await expect(page.locator(".toast", { hasText: `uploaded 1 file to /workspace` })).toBeVisible();
  await expect.poll(() => uploadResponses.length).toBe(2);
  page.off("response", collectUploadResponse);
  expect(uploadResponses).toHaveLength(2);
  expect(uploadResponses.every((response) => response.status() === 200)).toBe(true);
  await expect(page.locator("#mBody")).toContainText(uploadName);
  expect(Number(dexec(`stat -c %s /workspace/${uploadName}`))).toBe(uploadContent.length);

  await page.locator("#mActions .chip", { hasText: "Close" }).click();
  await expectWidgetSidebarOpen(page, mobile);

  // The custom prompt stays focused on creating a new live interface.
  await page.click("#hublotAdd");
  await expect(page.locator("#overlay")).toHaveClass(/open/);
  await expect(page.locator("#mTitle")).toHaveText("New live interface widget");
  await expect(page.getByText("New live interface widget", { exact: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: /File explorer/ })).toHaveCount(0);
  await expectWidgetSidebarOpen(page, mobile);

  // Provision the service separately, then expose its port through the form.
  dexec(`nohup node -e 'require("http").createServer((_,res)=>res.end("<button>Click me</button>")).listen(46100,"127.0.0.1")' >/tmp/pinned-preview.log 2>&1 &`);
  await expect(page.getByRole("button", { name: "Create live interface widget", exact: true })).toBeDisabled();
  await page.locator("#hublotPort").fill("46100");
  await page.locator("#hublotDescription").fill(brief);
  const opening = page.waitForResponse((res) => res.url().endsWith("/tunnels") && res.request().method() === "POST");
  await page.getByRole("button", { name: "Create live interface widget", exact: true }).click();
  const opened = await opening;
  expect(opened.status()).toBe(201);
  expect(opened.request().postDataJSON()).toEqual({ port: 46100, label: brief, sessionId });
  const tunnel = (await opened.json()).tunnel;
  expect(tunnel.sessionId).toEqual(sessionId);
  expect(tunnel.url).toMatch(/^https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
  expect(tunnel.port).toBe(46100);
  await expect(page.locator("#overlay")).not.toHaveClass(/open/);
  await expectWidgetSidebarOpen(page, mobile);

  const liveWidget = page.locator("#hublots .pinned-widget-cell", { hasText: marker }).first();
  await expect(liveWidget).toBeVisible({ timeout: 30000 });
  await expect(liveWidget.locator(".pinned-widget-icon.kind-live_interface")).toBeVisible();
  await expect(liveWidget.locator("iframe")).toHaveCount(0);

  const served = await waitFor(
    () => {
      const html = dexec(`curl -s --max-time 3 http://127.0.0.1:${tunnel.port}/ || true`, { allowFail: true });
      return /<button/i.test(html) && /click me/i.test(html) ? html : null;
    },
    { timeout: 4 * 60 * 1000, interval: 3000, label: "the live-interface widget to serve the button page" }
  );
  expect(served).toMatch(/<button/i);
  expect(served).toMatch(/click me/i);

  const groupName = `${mobile ? "Mobile" : "Dragged"} group ${Date.now()}`;
  const createdGroup = await api("POST", "/pinned-widget-groups", { name: groupName, sessionId, scope: "session" });
  expect(createdGroup.status).toBe(201);

  const group = page.locator("#hublots .pinned-widget-group-cell", { hasText: groupName });
  await expect(group).toBeVisible();
  await expect(group.locator(".pinned-widget-count")).toHaveText("0");

  if (mobile) {
    // Long-press the widget icon and drag it onto the group using real browser
    // touch input; mobile browsers do not synthesize native HTML drop events.
    await touchDragTo(page, liveWidget.locator(".pinned-widget-icon"), group);
    await expectWidgetSidebarOpen(page, true);
  } else {
    // Exercise the desktop HTML drag-and-drop path rather than moving through
    // the management menu. The drop must persist before the group is opened.
    await liveWidget.dragTo(group);
  }

  await expect(group.locator(".pinned-widget-count")).toHaveText("1");
  await group.locator(".pinned-widget-tile").click();
  await expect(page.locator("#hublots .pinned-widget-folder-title")).toHaveText(groupName);
  await expect(liveWidget).toBeVisible();

  // Manage the widget through its three-dot menu. Closing the live interface
  // is separate from unpinning and must not dismiss the mobile widget drawer.
  await liveWidget.locator(".pinned-widget-menu").click();
  await expect(page.locator("#mTitle")).toContainText("Manage");
  await page.locator("#mBody .m-option", { hasText: "Close live interface" }).click();
  await expectWidgetSidebarOpen(page, mobile);
  await waitFor(
    async () => {
      const { json } = await api("GET", "/tunnels");
      return !(json.tunnels ?? []).some((item) => item.id === tunnel.id);
    },
    { timeout: 30000, interval: 1000, label: "live interface to close" }
  );
  await expect(liveWidget).toHaveClass(/unavailable/);
  expect(dexec(`curl -s --max-time 3 http://127.0.0.1:${tunnel.port}/`)).toContain("<button>Click me</button>");
}

test("pinned Markdown loads relative, absolute, and remote images privately", async ({ page, browser }) => {
  await login(page);
  const sessionId = await waitFor(() => currentSessionId(page), { timeout: 30000, label: "a session id" });
  const directory = `/workspace/markdown-images-${Date.now()}`;
  dexec(`mkdir -p '${directory}/docs' '${directory}/images'`);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="red"/></svg>';
  expect((await api("POST", "/file-save", { path: `${directory}/images/a #1.svg`, content: svg })).status).toBe(200);
  const remoteUrl = "https://markdown-images.example.test/photo.svg";
  await page.route(remoteUrl, (route) => route.fulfill({ contentType: "image/svg+xml", body: svg }));
  const markdown = [
    "# Images",
    '![Relative](../images/a%20%231.svg "Relative image")',
    `![Absolute](${directory}/images/a%20%231.svg)`,
    `![Remote](${remoteUrl})`,
    "`![Code](../images/a%20%231.svg)`",
    "![Unsafe](javascript:alert(1))",
  ].join("\n\n");
  expect((await api("POST", "/file-save", { path: `${directory}/docs/report.md`, content: markdown })).status).toBe(200);
  const created = await api("POST", "/pinned-widgets", { path: `${directory}/docs/report.md`, sessionId });
  expect(created.status).toBe(201);
  const widget = page.locator("#hublots .pinned-widget-cell", { hasText: "report.md" }).first();
  await widget.locator(".pinned-widget-tile").click();
  const reader = page.locator(".pinned-markdown-viewer");
  await expect(reader.locator("img")).toHaveCount(3);
  for (const alt of ["Relative", "Absolute", "Remote"]) {
    const image = reader.getByRole("img", { name: alt, exact: true });
    await image.scrollIntoViewIfNeeded();
    await expect.poll(() => image.evaluate((node) => node.complete && node.naturalWidth > 0)).toBe(true);
    await expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
  }
  const localSource = await reader.getByRole("img", { name: "Relative", exact: true }).getAttribute("src");
  expect(localSource).toContain("/pinned-widget-media?");
  expect(localSource).not.toContain("token=");
  const anonymous = await browser.newContext();
  try {
    const denied = await anonymous.request.get(new URL(localSource, page.url()).href);
    expect(denied.status()).toBe(401);
  } finally { await anonymous.close(); }
  await expect(reader.locator("code")).toHaveText("![Code](../images/a%20%231.svg)");
  await page.locator(".pinned-widget-viewer-actions .chip", { hasText: "Close" }).click();
  await widget.locator(".pinned-widget-tile").click();
  await expect(reader.locator("img")).toHaveCount(3);
});

test("pinned audio opens in a native player without autoplay", async ({ page }) => {
  await login(page);
  const sessionId = await waitFor(() => currentSessionId(page), { timeout: 30000, label: "a session id" });
  for (const extension of ["wav", "mp3", "flac"]) {
    const name = `tone.${extension}`;
    const path = `/workspace/${name}`;
    dexec(`ffmpeg -v error -y -f lavfi -i sine=duration=2 ${path}`);
    expect((await api("POST", "/pinned-widgets", { path, sessionId })).status).toBe(201);
    await page.locator("#hublots .pinned-widget-tile", { hasText: name }).click();
    const audio = page.locator(".pinned-widget-viewer audio");
    await expect(audio).toHaveAttribute("aria-label", name);
    await expect.poll(() => audio.evaluate((el) => el.duration)).toBeGreaterThan(1);
    expect(await audio.evaluate((el) => el.controls && el.paused)).toBe(true);
    await audio.evaluate((el) => el.play());
    await expect.poll(() => audio.evaluate((el) => el.currentTime)).toBeGreaterThan(0);
    await page.locator(".pinned-widget-viewer-actions .chip", { hasText: "Close" }).click();
  }
});

test("a pinned image opens at full size and zooms about the pointer", async ({ page }) => {
  await login(page);
  const sessionId = await waitFor(() => currentSessionId(page), { timeout: 30000, label: "a session id" });
  // A 2400×1600 picture: larger than the window, so its own size is a real zoom.
  const path = `/workspace/zoom-${Date.now()}.png`;
  dexec(`node -e '
    const zlib = require("zlib"), fs = require("fs");
    const width = 2400, height = 1600;
    const chunk = (type, data) => {
      const body = Buffer.concat([Buffer.from(type), data]);
      const out = Buffer.alloc(body.length + 8);
      out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), body.length + 4);
      return out;
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8);
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) row.set([x % 256, 96, 200 - (x % 200)], 1 + x * 3);
    const pixels = zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
    fs.writeFileSync(process.argv[1], Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]));
  ' '${path}'`);
  expect((await api("POST", "/pinned-widgets", { path, sessionId })).status).toBe(201);
  await page.locator("#hublots .pinned-widget-cell", { hasText: "zoom-" }).first().locator(".pinned-widget-tile").click();

  // The preview takes the whole window, and the picture is fitted inside its stage.
  const viewport = page.viewportSize();
  const dialog = await page.locator("#modal").boundingBox();
  expect(dialog.width).toBeGreaterThan(viewport.width - 40);
  expect(dialog.height).toBeGreaterThan(viewport.height - 40);
  const stage = page.locator(".pinned-image-frame");
  const image = stage.locator("img");
  await expect.poll(() => image.evaluate((node) => node.complete && node.naturalWidth)).toBe(2400);
  const box = () => image.boundingBox();
  const stageBox = await stage.boundingBox();
  const fitted = await box();
  expect(fitted.x).toBeGreaterThanOrEqual(stageBox.x);
  expect(fitted.y + fitted.height).toBeLessThanOrEqual(stageBox.y + stageBox.height + 1);
  expect(Math.max(fitted.width / stageBox.width, fitted.height / stageBox.height)).toBeGreaterThan(0.9);
  /** Which point of the picture is under a point of the screen, as fractions of the picture. */
  const under = (rect, point) => ({ x: (point.x - rect.x) / rect.width, y: (point.y - rect.y) / rect.height });
  const corner = { x: fitted.x + fitted.width * 0.9, y: fitted.y + fitted.height * 0.85 };

  // The wheel zooms about the cursor: the bottom-right corner stays under it, not the top-left.
  await page.mouse.move(corner.x, corner.y);
  await page.mouse.wheel(0, -400);
  await expect.poll(async () => (await box()).width).toBeGreaterThan(fitted.width * 2);
  let held = under(await box(), corner);
  expect(held.x).toBeCloseTo(0.9, 2);
  expect(held.y).toBeCloseTo(0.85, 2);
  await expect(page.locator(".pinned-media-zoom-level")).toHaveText("272%");

  // A drag pans the zoomed picture; Fit puts it back.
  const before = await box();
  await page.mouse.down();
  await page.mouse.move(corner.x - 120, corner.y - 60, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await box()).x - before.x)).toBe(-120);
  expect(Math.round((await box()).y - before.y)).toBe(-60);
  await page.getByRole("button", { name: "Fit", exact: true }).click();
  await expect.poll(async () => Math.round((await box()).width)).toBe(Math.round(fitted.width));
  expect(Math.round((await box()).x)).toBe(Math.round(fitted.x));

  // A click zooms to the picture's own size about the point clicked, and a second click fits it again.
  await page.mouse.click(corner.x, corner.y);
  await expect.poll(async () => Math.round((await box()).width)).toBe(2400);
  held = under(await box(), corner);
  expect(held.x).toBeCloseTo(0.9, 2);
  expect(held.y).toBeCloseTo(0.85, 2);
  await page.mouse.click(corner.x, corner.y);
  await expect.poll(async () => Math.round((await box()).width)).toBe(Math.round(fitted.width));
});

/** Write a two-page PDF into the container: 300×200 point pages, the first filled red and the second blue. */
function writePdf(path) {
  const stream = (colour) => `${colour} rg 20 20 260 160 re f`;
  const page = (contents) => `<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents ${contents} 0 R/Resources<<>>>>`;
  const content = (text) => `<</Length ${text.length}>>\nstream\n${text}\nendstream`;
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R 5 0 R]/Count 2>>",
    page(4), content(stream("1 0 0")),
    page(6), content(stream("0 0 1")),
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const start = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${start}\n%%EOF\n`;
  // A NUL byte after the end marks the file as binary, as real PDFs are.
  const bytes = Buffer.concat([Buffer.from(body, "latin1"), Buffer.alloc(1)]);
  dexec(`sh -c 'echo ${bytes.toString("base64")} | base64 -d > "${path}"'`);
}

/** The colour at the middle of a drawn PDF page. */
const pageColour = (canvas) => canvas.evaluate((node) => {
  const [red, green, blue] = node.getContext("2d").getImageData(Math.floor(node.width / 2), Math.floor(node.height / 2), 1, 1).data;
  return [red, green, blue];
});

test("a pinned PDF is drawn page by page at full size", async ({ page }) => {
  await login(page);
  const sessionId = await waitFor(() => currentSessionId(page), { timeout: 30000, label: "a session id" });
  const path = `/workspace/report-${Date.now()}.pdf`;
  writePdf(path);
  const created = await api("POST", "/pinned-widgets", { path, sessionId });
  expect([created.status, created.json.widget.mimeType]).toEqual([201, "application/pdf"]);
  await page.locator("#hublots .pinned-widget-cell", { hasText: "report-" }).first().locator(".pinned-widget-tile").click();

  const viewer = page.getByRole("region", { name: /^PDF viewer: report-/ });
  await expect(viewer.locator(".pinned-media-toolbar > span")).toHaveText("PDF · 2 pages");
  const pages = viewer.locator("canvas.pinned-pdf-page");
  await expect(pages).toHaveCount(2);
  await expect.poll(() => pageColour(pages.nth(0))).toEqual([255, 0, 0]);
  await expect.poll(() => pageColour(pages.nth(1))).toEqual([0, 0, 255]);

  // The preview takes the whole window and a page spans the width of the viewer.
  const viewport = page.viewportSize();
  const dialog = await page.locator("#modal").boundingBox();
  expect(dialog.width).toBeGreaterThan(viewport.width - 40);
  expect(dialog.height).toBeGreaterThan(viewport.height - 40);
  const fitted = await pages.first().boundingBox();
  expect(fitted.width).toBeGreaterThan(dialog.width - 80);
  expect(fitted.height / fitted.width).toBeCloseTo(200 / 300, 2);

  // Zooming redraws the page larger; Fit width returns to it.
  await viewer.getByRole("button", { name: "Zoom in" }).click();
  await expect(viewer.locator(".pinned-media-zoom-level")).toHaveText("125%");
  await expect.poll(async () => Math.round((await pages.first().boundingBox()).width / fitted.width * 100)).toBeGreaterThan(120);
  await viewer.getByRole("button", { name: "Fit width" }).click();
  await expect.poll(async () => Math.round((await pages.first().boundingBox()).width)).toBe(Math.round(fitted.width));
});

test("the file explorer edits text at full size and previews PDFs and pictures", async ({ page }) => {
  await login(page);
  const stamp = Date.now();
  const notes = `aaa-notes-${stamp}.txt`;
  const report = `aab-report-${stamp}.pdf`;
  expect((await api("POST", "/file-save", { path: `/workspace/${notes}`, content: "first line\n" })).status).toBe(200);
  expect((await api("POST", "/file-save", { path: `/workspace/.hidden-${stamp}`, content: "dot file\n" })).status).toBe(200);
  writePdf(`/workspace/${report}`);
  await page.locator("#hublots .pinned-widget-cell", { hasText: "Files" }).first().locator(".pinned-widget-tile").click();
  await expect(page.locator("#mTitle")).toHaveText("File explorer");

  // Hidden files are always listed; there is no button to hide them.
  await expect(page.locator("#mBody")).toContainText(`.hidden-${stamp}`);
  await expect(page.locator("#mActions").getByRole("button", { name: /hidden files/i })).toHaveCount(0);

  // The editor takes the whole window and shows the file in the code font.
  await page.getByRole("button", { name: `Edit ${notes}` }).click();
  const editor = page.locator("textarea.file-editor");
  await expect(editor).toHaveValue("first line\n");
  const viewport = page.viewportSize();
  const editing = await editor.boundingBox();
  expect(editing.width).toBeGreaterThan(viewport.width - 100);
  expect(editing.height).toBeGreaterThan(viewport.height - 280);
  expect(await editor.evaluate((node) => getComputedStyle(node).fontFamily)).toMatch(/mono/i);
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("second line");
  await page.keyboard.press("Control+s");
  await expect.poll(() => dexec(`cat /workspace/${notes}`)).toBe("first line\nsecond line");
  await page.getByRole("button", { name: "← Back" }).click();

  // A PDF is drawn in place of the editor instead of being refused as a binary file.
  await page.getByRole("button", { name: `Edit ${report}` }).click();
  await expect(page.locator("#mTitle")).toHaveText(report);
  const viewer = page.getByRole("region", { name: `PDF viewer: ${report}` });
  await expect(viewer.locator(".pinned-media-toolbar > span")).toHaveText("PDF · 2 pages");
  await expect.poll(() => pageColour(viewer.locator("canvas.pinned-pdf-page").first())).toEqual([255, 0, 0]);
  await expect(page.locator("#mActions").getByRole("link", { name: "Download" })).toHaveAttribute("download", report);
  await page.getByRole("button", { name: "← Back" }).click();
  await expect(page.locator("#mTitle")).toHaveText("File explorer");
  await expect(page.getByRole("button", { name: `Edit ${notes}` })).toBeVisible();
});

test("pinned Markdown renders Mermaid diagrams", async ({ page }) => {
  await login(page);
  const sessionId = await waitFor(() => currentSessionId(page), {
    timeout: 30000, label: "a session id",
  });
  const fileName = `mermaid-diagram-${Date.now()}.md`;
  const markdown = [
    "# Delivery flow",
    "",
    "```mermaid",
    "flowchart LR",
    "  Request --> Review",
    "  Review --> Ship",
    "```",
  ].join("\n");
  const saved = await api("POST", "/file-save", { path: `/workspace/${fileName}`, content: markdown });
  expect(saved.status).toBe(200);
  const created = await api("POST", "/pinned-widgets", {
    path: `/workspace/${fileName}`,
    sessionId,
    scope: "session",
  });
  expect(created.status).toBe(201);
  expect(created.json.widget.kind).toBe("markdown");

  const widget = page.locator("#hublots .pinned-widget-cell", { hasText: fileName }).first();
  await expect(widget).toBeVisible();
  await widget.locator(".pinned-widget-tile").click();
  await expect(page.locator(".pinned-markdown-viewer .mermaid-diagram svg")).toBeVisible();
  await expect(page.locator(".pinned-markdown-viewer .mermaid-diagram-error")).toHaveCount(0);
  await expect(page.locator(".pinned-markdown-viewer")).toContainText("Delivery flow");

  await page.getByRole("button", { name: "Explore Mermaid diagram 1" }).click();
  await expect(page.getByText("Diagram explorer", { exact: true })).toBeVisible();
  await expect(page.locator(".pinned-markdown-toolbar")).toBeHidden();
  await expect(page.locator(".pinned-widget-viewer-actions")).toBeHidden();
  const zoom = page.locator(".mermaid-explorer-zoom");
  const viewport = page.locator(".mermaid-explorer-viewport");
  const canvas = page.locator(".mermaid-explorer-canvas");
  const modalBounds = await page.locator("#modal").boundingBox();
  const viewportBounds = await viewport.boundingBox();
  const screen = page.viewportSize();
  expect(modalBounds.width).toBeGreaterThan(screen.width * 0.98);
  expect(modalBounds.height).toBeGreaterThan(screen.height * 0.98);
  expect(viewportBounds.width).toBeGreaterThan(modalBounds.width * 0.98);
  expect(viewportBounds.height).toBeGreaterThan(modalBounds.height * 0.85);
  const explorerSvg = page.locator(".mermaid-explorer-render .mermaid-diagram svg");
  await expect(zoom).toHaveText("100%");
  await expect(explorerSvg).toBeVisible();
  const initialSvgWidth = (await explorerSvg.boundingBox()).width;
  await page.getByRole("button", { name: "Zoom in" }).click();
  await expect(zoom).toHaveText("125%");
  await expect(canvas).toHaveAttribute("style", /--mermaid-render-size: 125%/);
  await expect.poll(async () => (await explorerSvg.boundingBox())?.width ?? 0).toBeGreaterThan(initialSvgWidth * 1.2);
  await page.getByRole("button", { name: "Zoom out" }).click();
  await expect(zoom).toHaveText("100%");

  // Touch equivalents: two fingers expand the canvas, one finger pans it,
  // and a double tap restores both scale and position.
  const bounds = await viewport.boundingBox();
  const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ ...center, x: center.x - 30, id: 1 }, { ...center, x: center.x + 30, id: 2 }],
  });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ ...center, x: center.x - 60, id: 1 }, { ...center, x: center.x + 60, id: 2 }],
  });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(zoom).toHaveText("200%");
  await expect.poll(async () => (await explorerSvg.boundingBox())?.width ?? 0).toBeGreaterThan(initialSvgWidth * 1.9);

  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...center, id: 3 }] });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: center.x + 35, y: center.y + 20, id: 3 }],
  });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(() => canvas.evaluate((element) => getComputedStyle(element).transform)).not.toBe("matrix(1, 0, 0, 1, 0, 0)");

  for (let tap = 0; tap < 2; tap++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...center, id: 4 + tap }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  await cdp.detach();
  await expect(zoom).toHaveText("100%");
  await expect.poll(() => canvas.evaluate((element) => getComputedStyle(element).transform)).toBe("matrix(1, 0, 0, 1, 0, 0)");

  // Desktop equivalents: drag pans, Control-wheel zooms, and double-click centers.
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.move(center.x + 45, center.y + 25);
  await page.mouse.up();
  await expect.poll(() => canvas.evaluate((element) => getComputedStyle(element).transform)).not.toBe("matrix(1, 0, 0, 1, 0, 0)");
  await viewport.hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await expect.poll(async () => Number.parseInt(await zoom.textContent(), 10)).toBeGreaterThan(100);
  await viewport.dblclick({ position: { x: bounds.width / 2, y: bounds.height / 2 } });
  await expect(zoom).toHaveText("100%");
  await expect.poll(() => canvas.evaluate((element) => getComputedStyle(element).transform)).toBe("matrix(1, 0, 0, 1, 0, 0)");

  await page.getByRole("button", { name: "Back to reader" }).click();
  await expect(page.locator(".pinned-markdown-viewer")).toContainText("Delivery flow");
});

test("git status monitor refreshes without cropping mobile viewer text", async ({ page }) => {
  await page.setViewportSize(MOBILE_VIEWPORT);
  dexec(`
    cd /workspace
    rm -rf .git
    git init -q
    git config user.name "Oyster E2E"
    git config user.email "oyster-e2e@example.test"
    printf 'baseline\\n' > tracked.txt
    git add -A
    git commit -qm baseline
  `);

  await login(page);
  const sessionId = await waitFor(() => currentSessionId(page), {
    timeout: 30000, label: "a session id",
  });
  await swipe(page, "left");
  await page.waitForFunction(() => document.getElementById("hublots")?.classList.contains("open"));

  const created = await api("POST", "/pinned-widgets", {
    label: "Git status",
    previewScript: `#!/bin/sh
set -eu
git status --porcelain=v1 --untracked-files=all | awk '
BEGIN { staged=0; unstaged=0; untracked=0 }
substr($0,1,2) == "??" { untracked++; next }
substr($0,1,1) != " " { staged++ }
substr($0,2,1) != " " { unstaged++ }
END { printf "●%d ±%d ?%d\\n", staged, unstaged, untracked }
'
`,
    contentScript: `#!/bin/sh
set -eu
git --no-pager status --branch --untracked-files=all
`,
    cwd: "/workspace",
    format: "text",
    sessionId,
    scope: "session",
  });
  expect(created.status).toBe(201);
  expect(created.json.widget.kind).toBe("monitoring");

  const widget = page.locator("#hublots .pinned-widget-cell", { hasText: "Git status" }).first();
  const preview = widget.locator(".pinned-widget-monitor-preview");
  await expect(widget).toBeVisible();
  await expect(preview).toHaveText("●0 ±0 ?0", { timeout: 10000 });
  await expect(preview).toHaveText(/^.{1,20}$/u);

  await widget.locator(".pinned-widget-tile").click();
  await expect(page.locator("#mTitle")).toHaveText("Git status");
  await expect(page.locator(".pinned-monitor-output")).toContainText("nothing to commit, working tree clean");
  await page.locator(".pinned-widget-viewer-actions .chip", { hasText: "Close" }).click();

  const localFile = "local-change-with-a-very-long-name-that-scrolls-inside-the-monitor-viewer.txt";
  dexec(`touch /workspace/${localFile}`);
  await expect(preview).toHaveText("●0 ±0 ?1", { timeout: 10000 });

  await widget.locator(".pinned-widget-tile").click();
  const output = page.locator(".pinned-monitor-output");
  await expect(output).toContainText("Untracked files:");
  await expect(output).toContainText(localFile);
  const geometry = await page.locator(".pinned-widget-viewer-stage.monitoring-stage").evaluate((stage) => {
    const stageBounds = stage.getBoundingClientRect();
    const outputBounds = stage.querySelector(".pinned-monitor-output").getBoundingClientRect();
    return { stageLeft: stageBounds.left, stageRight: stageBounds.right, outputLeft: outputBounds.left, viewportWidth: innerWidth };
  });
  expect(geometry.stageLeft).toBeGreaterThanOrEqual(0);
  expect(geometry.stageRight).toBeLessThanOrEqual(geometry.viewportWidth + 1);
  expect(geometry.outputLeft).toBeGreaterThanOrEqual(geometry.stageLeft - 1);
});

test.describe("desktop", () => {
  test("drag a live-interface widget into a group", async ({ page }) => {
    await body(page);
  });
});

test.describe("mobile", () => {
  test.use({ viewport: MOBILE_VIEWPORT });
  test("touch-drag a widget into a group while keeping the sidebar open", async ({ page }) => {
    await body(page, { mobile: true });
  });
});
