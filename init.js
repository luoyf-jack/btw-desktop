// BTW Side Sessions: temporary side conversations forked from the current chat.
//
// Commands (the desktop already owns /btw for one-shot questions, so these use /side*):
//   /side [question]   full fork into an archived temporary side session
//   /side-fast [q]     no full fork: create an independent root with a compact recent-text context
//   /side-merge        merge plain-text side Q&A into the parent as a synthetic message, then delete it
//   /side-copy         copy the same merge text into the parent composer, without deleting the side session
//   /side-stop         interrupt the side session's running agent
//   /side-end          discard and delete the current temporary side session
//   /side-status       show whether a temporary side session exists
//
// The side session keeps inherited history as context, but the panel only shows
// user/assistant text written after the boundary. Nothing goes back automatically.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const BOUNDARY_TEXT = [
  "You are in a temporary BTW side conversation forked from the main conversation.",
  "The inherited history above is reference context only. Answer the user's side questions;",
  "do not resume the main task. Do not modify files, run commands, or start subagents unless",
  "the user explicitly asks for that here. Nothing said here is sent back to the main conversation automatically.",
].join(" ");

const BOUNDARY_MARK = "btw-desktop-boundary";
const DEFAULT_TITLE = "BTW 临时侧会话";
const SELECTION_POPOVER_ID = "selection-quote";
const QUOTE_MAX_CHARS = 6000;

module.exports = plugin.defineWindow((ctx) => {
  const svc = (name) => {
    try { return ctx.GetService(name); } catch (e) { return null; }
  };

  const Server = svc("Server");
  const Store = svc("Store");
  const Layout = svc("Layout");
  const Toast = svc("Toast");
  const Dialog = svc("Dialog");
  const Sessions = svc("Sessions");
  const Timeline = svc("Timeline");
  const Composer = svc("Composer");
  const Popover = svc("Popover");
  const System = svc("System");

  const changed = ctx.CreateSignal();
  const composer = ctx.CreateEditor("");
  const store = Store ? Store.Value("sessions", {}) : null;

  let cache = emptyCache();
  let sending = false;
  let loading = false;
  let loadSeq = 0;
  let refreshHandle = null;
  let quotes = [];
  const busyChildren = new Set();

  // The panel currently rendered in the side region; Enter sends here, never to a stale global route.
  let activePanelSessionID = null;
  let lastRenderedSessionID = null;
  let sideQuoteBusy = false;
  let disposed = false;

  // Selection popover (only active when the host exposes DOM selection APIs; message menu is the fallback).
  let selectionListenersAttached = false;
  let selectionTimer = null;
  let selectionSuppressedUntil = 0;
  let dismissedSelectionKey = "";
  let dismissedSelectionAt = 0;
  let lastPointer = null;
  let openPopoverKey = "";
  let popoverOpenByUs = false;

  function emptyCache() {
    return { childID: null, parentID: null, messages: [], status: "empty", error: null, loadedAt: 0 };
  }

  function errText(error) {
    return error && error.message ? error.message : String(error);
  }

  function toastSuccess(text) {
    try { if (Toast) Toast.Success(text); } catch (e) { }
  }

  function toastError(text) {
    try { if (Toast) Toast.Error(text); } catch (e) { }
  }

  function readState() {
    try { return (store && store.Get()) || {}; } catch (e) { return {}; }
  }

  function stateFor(parentID) {
    if (!parentID) return null;
    return readState()[parentID] || null;
  }

  function putState(parentID, value) {
    if (!parentID) return;
    const all = Object.assign({}, readState());
    if (value) all[parentID] = value;
    else delete all[parentID];
    try { if (store) store.Set(all); } catch (e) { }
    changed.Fire();
  }

  function stateByChild(childID) {
    const all = readState();
    for (const parentID of Object.keys(all)) {
      const value = all[parentID];
      if (value && value.childID === childID) return Object.assign({ parentID }, value);
    }
    return null;
  }

  // 0.3.0 and earlier created fast side sessions with parentID = main session. Rune treats
  // those as subagent children and can show their summaries in the main timeline. Such
  // sessions cannot be detached through the API, so they must be ended and recreated.
  function isLegacyFast(state) {
    return !!(state && state.fast && state.independent !== true);
  }

  function legacyFastMessage() {
    return "当前快速侧会话是旧版子会话，可能显示在主对话；请先点「结束」后重新开启";
  }

  function routedID(props) {
    if (props && props.sessionId) return String(props.sessionId);
    try {
      const routed = Sessions && Sessions.Routed ? Sessions.Routed() : null;
      return routed && routed.id ? String(routed.id) : null;
    } catch (e) { return null; }
  }

  async function api(method, path, body) {
    if (!Server) throw new Error("OpenCode server unavailable");
    const response = await Server.RequestAsync(method, path, body);
    if (!response.ok) {
      const error = new Error(response.error || response.text || `HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json;
  }

  // Newest first, so a long inherited history never pushes the side chat's own messages out of the page.
  function messagesPath(childID, cursor) {
    const path = `/api/session/${Server.EncodeUri(childID)}/message?limit=200&order=desc`;
    return cursor ? `${path}&cursor=${Server.EncodeUri(cursor)}` : path;
  }

  async function loadMessages(childID) {
    const pages = [];
    let cursor;
    for (let page = 0; page < 20; page++) {
      const json = await api("GET", messagesPath(childID, cursor));
      const payload = json && json.data ? json.data : json;
      const list = Array.isArray(payload) ? payload : Object.values(payload || {});
      pages.push(...list);
      if (list.some(isBoundary)) break;
      const next = json && json.cursor && typeof json.cursor.next === "string" ? json.cursor.next : "";
      if (!next) break;
      cursor = next;
    }
    return pages.reverse();
  }

  function idOf(message) {
    return String((message && (message.id || (message.info && message.info.id))) || "");
  }

  function roleOf(message) {
    return String((message && (message.type || message.role || (message.info && message.info.role))) || "");
  }

  function timeOf(message) {
    return message && message.time && typeof message.time.created === "number" ? message.time.created : 0;
  }

  function textOf(message) {
    if (!message) return "";
    if (message.metadata && typeof message.metadata.displayText === "string") return message.metadata.displayText;
    if (typeof message.text === "string" && message.text) return message.text;
    const chunks = [];
    const content = Array.isArray(message.content) ? message.content : [];
    for (const part of content) {
      if (part && part.type === "text" && typeof part.text === "string") chunks.push(part.text);
    }
    return chunks.join("\n\n");
  }

  function isBoundary(message) {
    if (message && message.metadata && message.metadata[BOUNDARY_MARK] === true) return true;
    const text = textOf(message).trim();
    return text === BOUNDARY_TEXT || text.startsWith("You are in a temporary BTW side conversation");
  }

  // Only messages written after the boundary: a fork copies the parent's history with its
  // original timestamps, so anything before the boundary is inherited context, not side chat.
  function ownMessages(all, state) {
    const list = all || [];
    const forkedAt = state ? state.forkedAt : 0;
    const boundaryIndex = list.findIndex(isBoundary);
    const own = boundaryIndex >= 0
      ? list.slice(boundaryIndex + 1)
      : list.filter((message) => timeOf(message) >= forkedAt);
    return own.filter((message) => {
      const role = roleOf(message);
      if (role !== "user" && role !== "assistant") return false;
      if (isBoundary(message)) return false;
      return textOf(message).trim() !== "";
    });
  }

  function titleFrom(text) {
    const line = String(text || "")
      .split("\n")
      .map((part) => part.trim())
      .find((part) => part.length > 0) || DEFAULT_TITLE;
    const flat = line.replace(/\s+/g, " ");
    return flat.length <= 42 ? flat : `${flat.slice(0, 41).trimEnd()}…`;
  }

  function scheduleLoad(childID, force) {
    if (!childID || (loading && !force)) return;
    const seq = ++loadSeq;
    loading = true;
    cache.status = "loading";
    cache.error = null;
    (async () => {
      try {
        const messages = await loadMessages(childID);
        if (seq !== loadSeq) return;
        const state = stateByChild(childID);
        cache = {
          childID,
          parentID: state ? state.parentID : cache.parentID,
          messages: ownMessages(messages, state),
          status: "ready",
          error: null,
          loadedAt: Date.now(),
        };
      } catch (error) {
        if (seq !== loadSeq) return;
        cache.status = error && error.status === 404 ? "missing" : "error";
        cache.error = errText(error);
      } finally {
        if (seq === loadSeq) {
          loading = false;
          changed.Fire();
        }
      }
    })();
  }

  function scheduleRefresh(childID) {
    if (!childID || refreshHandle) return;
    const run = () => {
      refreshHandle = null;
      scheduleLoad(childID, true);
    };
    try {
      if (typeof task !== "undefined" && task.delay) {
        refreshHandle = task.delay(0.35, run);
        return;
      }
    } catch (e) { }
    run();
  }

  function parentHasMessages(sessionID) {
    try {
      if (Timeline && typeof Timeline.Turns === "function") return Timeline.Turns(sessionID).length > 0;
    } catch (e) { }
    return true;
  }

  function turnsCount(sessionID) {
    try {
      if (Timeline && typeof Timeline.Turns === "function") return Timeline.Turns(sessionID).length;
    } catch (e) { }
    return -1;
  }

  async function childExists(childID) {
    try {
      await api("GET", `/api/session/${Server.EncodeUri(childID)}`);
      return true;
    } catch (error) {
      if (error && error.status === 404) return false;
      throw error;
    }
  }

  function eventSessionID(event) {
    const data = event && event.data;
    if (!data || typeof data !== "object") return null;
    const candidates = [
      data.sessionID,
      data.sessionId,
      data.info && data.info.sessionID,
      data.message && data.message.sessionID,
      data.properties && data.properties.sessionID,
    ];
    for (const value of candidates) {
      if (typeof value === "string" && value) return value;
    }
    return null;
  }

  function parentModel(parentID) {
    try {
      const session = Sessions && Sessions.Get ? Sessions.Get(parentID) : null;
      if (session && session.providerId && session.modelId) {
        return { id: session.modelId, providerID: session.providerId, variant: session.variant };
      }
    } catch (e) { }
    return null;
  }

  // A root side session does not inherit its workspace from a parent, so pass the main
  // session's directory explicitly when creating it.
  function parentDirectory(parentID) {
    try {
      const session = Sessions && Sessions.Get ? Sessions.Get(parentID) : null;
      if (session && typeof session.directory === "string" && session.directory) return session.directory;
    } catch (e) { }
    try {
      const directory = Composer && typeof Composer.Directory === "function" ? Composer.Directory() : "";
      if (typeof directory === "string" && directory) return directory;
    } catch (e) { }
    return "";
  }

  // Follow the main chat's model, before the first prompt and before every later one.
  async function followModel(parentID, childID) {
    const main = parentModel(parentID);
    if (!main) return;
    let side = null;
    try { side = Sessions && Sessions.Get ? Sessions.Get(childID) : null; } catch (e) { }
    if (side && side.providerId === main.providerID && side.modelId === main.id && String(side.variant || "") === String(main.variant || "")) return;
    try { await api("POST", `/api/session/${Server.EncodeUri(childID)}/model`, { model: main }); } catch (e) { }
  }

  function hostWindow() {
    try {
      if (typeof window !== "undefined") return window;
      if (typeof globalThis !== "undefined") return globalThis;
    } catch (e) { }
    return null;
  }

  function hostDocument() {
    try {
      if (typeof document !== "undefined") return document;
      const host = hostWindow();
      if (host && host.document) return host.document;
    } catch (e) { }
    return null;
  }

  function defer(fn, ms) {
    try {
      if (typeof task !== "undefined" && task && typeof task.delay === "function") {
        const handle = task.delay(Math.max(0, Number(ms) || 0) / 1000, fn);
        return { cancel: () => { try { if (typeof task.cancel === "function") task.cancel(handle); } catch (e) { } } };
      }
    } catch (e) { }
    try {
      if (typeof setTimeout === "function") {
        const id = setTimeout(fn, Math.max(0, Number(ms) || 0));
        return { cancel: () => { try { if (typeof clearTimeout === "function") clearTimeout(id); } catch (e) { } } };
      }
    } catch (e) { }
    return null;
  }

  function cancelDeferred(handle) {
    try { if (handle && typeof handle.cancel === "function") handle.cancel(); } catch (e) { }
  }

  function clipQuoteText(text) {
    const value = String(text || "").trim();
    if (!value) return "";
    return value.length > QUOTE_MAX_CHARS ? `${value.slice(0, QUOTE_MAX_CHARS)}…` : value;
  }

  function selectionInfo() {
    try {
      const host = hostWindow();
      if (!host || typeof host.getSelection !== "function") return null;
      const selection = host.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
      const node = selection.anchorNode;
      const element = node && (typeof Element !== "undefined" && node instanceof Element ? node : node.parentElement);
      if (element && element.closest && element.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only'], [role='textbox']")) return null;
      const text = clipQuoteText(selection.toString());
      if (!text) return null;

      let x = null;
      let y = null;
      try {
        const range = typeof selection.getRangeAt === "function" ? selection.getRangeAt(0) : null;
        const rect = range && typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
        if (rect && Number.isFinite(rect.left) && Number.isFinite(rect.top)) {
          const width = Number.isFinite(rect.width) ? Math.max(0, rect.width) : 0;
          const bottom = Number.isFinite(rect.bottom) ? rect.bottom : rect.top;
          x = rect.left + Math.min(width / 2, 120);
          y = bottom + 6;
        }
      } catch (e) { }

      if ((!Number.isFinite(x) || !Number.isFinite(y)) && lastPointer && Number.isFinite(lastPointer.x) && Number.isFinite(lastPointer.y)) {
        x = lastPointer.x;
        y = lastPointer.y + 6;
      }
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        x = 24;
        y = 96;
      }
      return { text, x, y };
    } catch (e) { return null; }
  }

  function selectedText() {
    const info = selectionInfo();
    return info ? info.text : "";
  }

  function selectionKeyFor(text, parentID) {
    return `${parentID || ""}\n${text || ""}`;
  }

  function isSelectionPopoverOpen() {
    try {
      if (Popover && typeof Popover.IsOpen === "function") return !!Popover.IsOpen(SELECTION_POPOVER_ID);
    } catch (e) { }
    return popoverOpenByUs;
  }

  function closeSelectionPopover() {
    openPopoverKey = "";
    const wasOpen = popoverOpenByUs || isSelectionPopoverOpen();
    popoverOpenByUs = false;
    if (!wasOpen) return;
    try { if (Popover && typeof Popover.Close === "function") Popover.Close(); } catch (e) { }
  }

  function suppressSelection(durationMs) {
    selectionSuppressedUntil = Date.now() + (typeof durationMs === "number" ? durationMs : 800);
  }

  function suppressCurrentSelection(text, parentID) {
    suppressSelection(800);
    dismissedSelectionKey = selectionKeyFor(text, parentID);
    dismissedSelectionAt = Date.now();
  }

  function openSelectionPopover(info, parentID) {
    if (!info || !info.text || !parentID || disposed) return false;
    if (!Popover || typeof Popover.Open !== "function") return false;
    const key = selectionKeyFor(info.text, parentID);
    if (isSelectionPopoverOpen() && openPopoverKey === key) return true;

    let x = Number(info.x);
    let y = Number(info.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      x = 24;
      y = 96;
    }
    const host = hostWindow();
    const viewportW = host && Number.isFinite(host.innerWidth) ? host.innerWidth : 0;
    const viewportH = host && Number.isFinite(host.innerHeight) ? host.innerHeight : 0;
    if (viewportW > 0) x = Math.max(8, Math.min(x, viewportW - 220));
    if (viewportH > 0) y = Math.max(8, Math.min(y, viewportH - 96));
    try {
      Popover.Open({ id: SELECTION_POPOVER_ID, x, y, data: { text: info.text, parentID } });
      openPopoverKey = key;
      popoverOpenByUs = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  function verifySelectionForPopover() {
    if (disposed) return;
    if (Date.now() < selectionSuppressedUntil) return;
    const parentID = routedID();
    const info = selectionInfo();
    if (!info || !parentID) {
      dismissedSelectionKey = "";
      closeSelectionPopover();
      return;
    }
    const key = selectionKeyFor(info.text, parentID);
    if (key === dismissedSelectionKey && Date.now() - dismissedSelectionAt < 1500) return;
    dismissedSelectionKey = "";
    openSelectionPopover(info, parentID);
  }

  function scheduleSelectionCheck(delayMs) {
    if (disposed || !selectionListenersAttached) return;
    if (selectionTimer) {
      cancelDeferred(selectionTimer);
      selectionTimer = null;
    }
    selectionTimer = defer(() => {
      selectionTimer = null;
      verifySelectionForPopover();
    }, typeof delayMs === "number" ? delayMs : 140);
  }

  function onSelectionChange() {
    scheduleSelectionCheck(140);
  }

  function onDocumentMouseUp(event) {
    try {
      if (event && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
        lastPointer = { x: event.clientX, y: event.clientY };
      }
    } catch (e) { }
    scheduleSelectionCheck(30);
  }

  function onDocumentKeyUp(event) {
    if (event && event.key === "Escape") return;
    scheduleSelectionCheck(120);
  }

  function onDocumentKeyDown(event) {
    if (event && event.key === "Escape") {
      suppressSelection(300);
      closeSelectionPopover();
    }
  }

  function attachSelectionListeners() {
    if (selectionListenersAttached || disposed) return;
    const doc = hostDocument();
    const host = hostWindow();
    if (!doc || typeof doc.addEventListener !== "function") return;
    if (!host || typeof host.getSelection !== "function") return;
    try {
      selectionListenersAttached = true;
      doc.addEventListener("selectionchange", onSelectionChange, true);
      doc.addEventListener("mouseup", onDocumentMouseUp, true);
      doc.addEventListener("keyup", onDocumentKeyUp, true);
      doc.addEventListener("keydown", onDocumentKeyDown, true);
    } catch (e) {
      detachSelectionListeners();
    }
  }

  function detachSelectionListeners() {
    if (!selectionListenersAttached) return;
    selectionListenersAttached = false;
    const doc = hostDocument();
    if (!doc || typeof doc.removeEventListener !== "function") return;
    try {
      doc.removeEventListener("selectionchange", onSelectionChange, true);
      doc.removeEventListener("mouseup", onDocumentMouseUp, true);
      doc.removeEventListener("keyup", onDocumentKeyUp, true);
      doc.removeEventListener("keydown", onDocumentKeyDown, true);
    } catch (e) { }
  }

  function addQuote(text) {
    const value = clipQuoteText(text);
    if (!value) return false;
    quotes = [...quotes, { id: `q-${Date.now()}-${quotes.length}`, text: value }];
    changed.Fire();
    return true;
  }

  function removeQuote(id) {
    quotes = quotes.filter((quote) => quote.id !== id);
    changed.Fire();
  }

  function quoteBlock(quote) {
    return quote.text.split("\n").map((line) => `> ${line}`).join("\n");
  }

  function promptOf(text, quoteList) {
    const blocks = [];
    const typed = String(text || "").trim();
    if (typed) blocks.push(typed);
    for (const quote of quoteList || []) {
      blocks.push(`The user quoted the following from the main conversation:\n${quoteBlock(quote)}`);
    }
    return blocks.join("\n\n");
  }

  async function recentMessages(sessionID, limit) {
    const json = await api("GET", `/api/session/${Server.EncodeUri(sessionID)}/message?limit=${limit || 80}&order=desc`);
    const payload = json && json.data ? json.data : json;
    const list = Array.isArray(payload) ? payload : Object.values(payload || {});
    return list.reverse();
  }

  // A bounded plain-text excerpt for /side-fast: no full fork, only recent user/assistant text.
  async function compactContext(parentID) {
    const messages = await recentMessages(parentID, 80);
    const blocks = [];
    let total = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const role = roleOf(messages[i]);
      if (role !== "user" && role !== "assistant") continue;
      const text = textOf(messages[i]).trim();
      if (!text) continue;
      const clipped = text.length > 1200 ? `${text.slice(0, 1200)}…` : text;
      const block = `**${role === "user" ? "User" : "Assistant"}:**\n\n${clipped}`;
      if (total + block.length > 16000) break;
      blocks.unshift(block);
      total += block.length;
    }
    return blocks.join("\n\n");
  }

  function fastBoundary(context) {
    return [
      "You are in a temporary BTW fast side conversation.",
      "This is not a full fork: only the compact excerpt below is provided as reference.",
      "Answer the user's side questions; do not resume the main task. Do not modify files, run commands, or start subagents unless the user explicitly asks here.",
      "",
      "<session-context>",
      context || "(no readable recent messages)",
      "</session-context>",
      "",
      "Nothing said here is sent back to the main conversation automatically.",
    ].join("\n");
  }

  async function sendToChild(childID, text) {
    const value = String(text || "").trim();
    if (!value) return false;
    if (sending) {
      toastError("侧会话正在发送，请稍后再试");
      return false;
    }
    const state = stateByChild(childID);
    if (state && isLegacyFast(state)) {
      toastError(legacyFastMessage());
      return false;
    }
    sending = true;
    changed.Fire();
    try {
      if (state) await followModel(state.parentID, childID);
      await api("POST", `/api/session/${Server.EncodeUri(childID)}/prompt`, {
        text: promptOf(value, quotes),
        metadata: { displayText: value.slice(0, 200), source: "btw-desktop" },
      });
      quotes = [];
      busyChildren.add(childID);
      scheduleLoad(childID, true);
      return true;
    } catch (error) {
      toastError(`侧会话发送失败：${errText(error)}`);
      return false;
    } finally {
      sending = false;
      changed.Fire();
    }
  }

  function sendFromComposer(sessionID, raw) {
    const state = stateFor(sessionID);
    if (!state) return false;
    if (sending) {
      toastError("侧会话正在发送，请稍后再试");
      return false;
    }
    const value = String(raw === undefined ? composer.Text() : raw).trim();
    if (!value) return false;
    composer.SetText("");
    sendToChild(state.childID, value).then((ok) => {
      if (!ok) {
        composer.SetText(value);
        return;
      }
      const current = stateFor(sessionID);
      if (current && (!current.title || current.title === DEFAULT_TITLE)) {
        putState(sessionID, Object.assign({}, current, { title: titleFrom(value) }));
      }
    });
    return true;
  }

  function sendFromPanelComposer() {
    const sessionID = activePanelSessionID;
    if (!sessionID) return false;
    if (typeof composer.Composing === "function") {
      try { if (composer.Composing()) return false; } catch (e) { }
    }
    return sendFromComposer(sessionID);
  }

  async function start(sessionID, question, initialQuote) {
    if (!sessionID) {
      toastError("先打开一个主会话，再开启临时侧会话");
      return false;
    }
    const hasInitialQuote = initialQuote !== undefined && initialQuote !== null;
    const explicitQuote = hasInitialQuote ? clipQuoteText(initialQuote) : "";

    const existing = stateFor(sessionID);
    if (existing) {
      let alive = true;
      try {
        alive = await childExists(existing.childID);
      } catch (error) {
        toastError(`无法检查已有侧会话：${errText(error)}`);
        return false;
      }
      if (alive) {
        if (isLegacyFast(existing)) {
          try { if (Layout) Layout.OpenPanel("main"); } catch (e) { }
          scheduleLoad(existing.childID);
          toastError(legacyFastMessage());
          return false;
        }
        if (Layout) Layout.OpenPanel("main");
        if (explicitQuote) addQuote(explicitQuote);
        if (question) await sendToChild(existing.childID, question);
        else scheduleLoad(existing.childID);
        return true;
      }
      if (cache.childID === existing.childID) cache = emptyCache();
      putState(sessionID, null);
    }

    if (!parentHasMessages(sessionID)) {
      toastError("先在主会话里发一条消息，再开启临时侧会话");
      return false;
    }

    let childID = null;
    try {
      const info = await api("POST", `/api/session/${Server.EncodeUri(sessionID)}/fork`, {});
      childID = info && (info.id || info.sessionID || (info.data && info.data.id));
      if (!childID) throw new Error("fork 没有返回临时会话 ID");

      putState(sessionID, {
        childID,
        forkedAt: Date.now(),
        fast: false,
        independent: true,
        parentTurnsAtFork: turnsCount(sessionID),
        title: question ? titleFrom(question) : DEFAULT_TITLE,
      });

      try { await api("PATCH", `/api/session/${Server.EncodeUri(childID)}`, { archived: true }); } catch (e) { }
      try {
        await api("POST", `/api/session/${Server.EncodeUri(childID)}/synthetic`, {
          text: BOUNDARY_TEXT,
          description: "BTW side session boundary",
          metadata: { [BOUNDARY_MARK]: true },
          resume: false,
        });
      } catch (e) { }

      await followModel(sessionID, childID);

      cache = { childID, parentID: sessionID, messages: [], status: "loading", error: null, loadedAt: 0 };
      try { if (Layout) Layout.OpenPanel("main"); } catch (e) { }
      scheduleLoad(childID, true);

      // Add the quote only after the side session exists, so a failed creation never leaves a stray quote.
      const quoteText = hasInitialQuote ? explicitQuote : selectedText();
      if (quoteText) addQuote(quoteText);
      changed.Fire();

      if (question) await sendToChild(childID, question);
      return true;
    } catch (error) {
      if (childID) {
        try { await api("DELETE", `/api/session/${Server.EncodeUri(childID)}`); } catch (e) { }
      }
      putState(sessionID, null);
      cache = emptyCache();
      changed.Fire();
      toastError(`创建临时侧会话失败：${errText(error)}`);
      return false;
    }
  }

  async function startFast(sessionID, question, initialQuote) {
    if (!sessionID) {
      toastError("先打开一个主会话，再开启快速侧会话");
      return false;
    }
    const hasInitialQuote = initialQuote !== undefined && initialQuote !== null;
    const explicitQuote = hasInitialQuote ? clipQuoteText(initialQuote) : "";

    const existing = stateFor(sessionID);
    if (existing) {
      let alive = true;
      try {
        alive = await childExists(existing.childID);
      } catch (error) {
        toastError(`无法检查已有侧会话：${errText(error)}`);
        return false;
      }
      if (alive) {
        if (isLegacyFast(existing)) {
          try { if (Layout) Layout.OpenPanel("main"); } catch (e) { }
          scheduleLoad(existing.childID);
          toastError(legacyFastMessage());
          return false;
        }
        if (Layout) Layout.OpenPanel("main");
        if (explicitQuote) addQuote(explicitQuote);
        if (question) await sendToChild(existing.childID, question);
        else scheduleLoad(existing.childID);
        return true;
      }
      if (cache.childID === existing.childID) cache = emptyCache();
      putState(sessionID, null);
    }

    if (!parentHasMessages(sessionID)) {
      toastError("先在主会话里发一条消息，再开启快速侧会话");
      return false;
    }

    let childID = null;
    try {
      const context = await compactContext(sessionID);
      const model = parentModel(sessionID);
      const directory = parentDirectory(sessionID);
      // No parentID: a fast side session is an independent archived root, so Rune never
      // renders it (or its answer) as a subagent card in the main conversation.
      const info = await api("POST", "/api/session", {
        title: question ? titleFrom(question) : "BTW 快速侧会话",
        ...(model ? { model } : {}),
        ...(directory ? { location: { directory } } : {}),
      });
      childID = info && (info.id || info.sessionID || (info.data && info.data.id));
      if (!childID) throw new Error("创建快速侧会话没有返回会话 ID");

      putState(sessionID, {
        childID,
        forkedAt: Date.now(),
        fast: true,
        independent: true,
        parentTurnsAtFork: turnsCount(sessionID),
        title: question ? titleFrom(question) : "BTW 快速侧会话",
      });

      try { await api("PATCH", `/api/session/${Server.EncodeUri(childID)}`, { archived: true }); } catch (e) { }
      try {
        await api("POST", `/api/session/${Server.EncodeUri(childID)}/synthetic`, {
          text: fastBoundary(context),
          description: "BTW fast side session boundary",
          metadata: { [BOUNDARY_MARK]: true },
          resume: false,
        });
      } catch (e) { }

      await followModel(sessionID, childID);

      cache = { childID, parentID: sessionID, messages: [], status: "loading", error: null, loadedAt: 0 };
      try { if (Layout) Layout.OpenPanel("main"); } catch (e) { }
      scheduleLoad(childID, true);

      // Add the quote only after the fast session exists, so a failed creation never leaves a stray quote.
      const quoteText = hasInitialQuote ? explicitQuote : selectedText();
      if (quoteText) addQuote(quoteText);
      changed.Fire();

      if (question) await sendToChild(childID, question);
      return true;
    } catch (error) {
      if (childID) {
        try { await api("DELETE", `/api/session/${Server.EncodeUri(childID)}`); } catch (e) { }
      }
      putState(sessionID, null);
      cache = emptyCache();
      changed.Fire();
      toastError(`创建快速侧会话失败：${errText(error)}`);
      return false;
    }
  }

  async function mergeTextFor(state) {
    const messages = ownMessages(await loadMessages(state.childID), state);
    const blocks = messages.map((message) => {
      const role = roleOf(message) === "user" ? "User" : "Assistant";
      return `**${role}:**\n\n${textOf(message).trim()}`;
    });
    if (!blocks.length) return "";
    const text = [
      "The user explored a temporary BTW side conversation. The following plain-text Q&A is merged as reference:",
      "",
      ...blocks,
      "",
      "(End of BTW side conversation.)",
    ].join("\n\n");
    return text.length > 30000 ? `${text.slice(0, 30000)}\n\n…(merged content truncated)…` : text;
  }

  async function merge(sessionID, toComposer) {
    const state = stateFor(sessionID);
    if (!state) {
      toastError("当前主会话没有可合并的侧会话");
      return;
    }

    const text = await mergeTextFor(state);
    if (!text) {
      toastError("侧会话还没有可合并的纯文本内容");
      return;
    }

    const atFork = typeof state.parentTurnsAtFork === "number" ? state.parentTurnsAtFork : -1;
    const current = turnsCount(sessionID);
    if (atFork >= 0 && current > atFork && Dialog && Dialog.ConfirmAsync) {
      const confirmed = await Dialog.ConfirmAsync({
        title: "主会话已有新进展",
        body: "侧会话开启后，主会话又产生了新消息。仍要把侧会话内容合并回主会话吗？",
        confirmLabel: "继续合并",
        cancelLabel: "取消",
      });
      if (!confirmed) return;
    }

    if (toComposer) {
      if (Composer && Composer.Active()) {
        const draft = Composer.Text ? Composer.Text() : "";
        Composer.InsertText(`${draft && draft.trim() ? "\n\n" : ""}${text}`);
        if (Composer.Focus) Composer.Focus();
        toastSuccess("已放入主会话输入框，未合并、未删除侧会话");
      } else if (System && System.CopyText) {
        System.CopyText(text);
        toastSuccess("已复制到剪贴板，未合并、未删除侧会话");
      } else {
        toastError("当前没有可用的主会话输入框");
      }
      return;
    }

    try {
      await api("POST", `/api/session/${Server.EncodeUri(sessionID)}/synthetic`, {
        text,
        description: "Merged BTW side conversation",
        metadata: { "btw-desktop-merge": true },
        resume: false,
      });
    } catch (error) {
      toastError(`合并失败：${errText(error)}`);
      return;
    }

    try { await api("DELETE", `/api/session/${Server.EncodeUri(state.childID)}`); } catch (e) { }
    busyChildren.delete(state.childID);
    quotes = [];
    if (cache.childID === state.childID) cache = emptyCache();
    putState(sessionID, null);
    if (Layout) Layout.ClosePanel("main");
    changed.Fire();
    toastSuccess("已合并到主会话，并删除临时侧会话");
  }

  async function stop(sessionID) {
    const state = stateFor(sessionID);
    if (!state) {
      toastError("当前主会话没有临时侧会话");
      return;
    }
    try {
      await api("POST", `/api/session/${Server.EncodeUri(state.childID)}/interrupt`);
      busyChildren.delete(state.childID);
      changed.Fire();
      scheduleLoad(state.childID, true);
    } catch (error) {
      toastError(`停止失败：${errText(error)}`);
    }
  }

  function focusSideComposer(parentID) {
    const run = () => {
      if (disposed) return;
      if (parentID && activePanelSessionID && String(activePanelSessionID) !== String(parentID)) return;
      try { if (composer && typeof composer.Focus === "function") composer.Focus(); } catch (e) { }
    };
    const handle = defer(run, 60);
    if (!handle) run();
  }

  function sessionStillRouted(parentID) {
    if (!parentID) return false;
    let current = null;
    try { current = routedID(); } catch (e) { }
    return !current || String(current) === String(parentID);
  }

  function quoteMainSelection(parentID, text) {
    const value = clipQuoteText(text);
    const sessionID = parentID ? String(parentID) : "";
    suppressCurrentSelection(value, sessionID);
    closeSelectionPopover();
    if (!sessionID || !value) {
      toastError("请先在主会话中选中一段文本");
      return false;
    }
    if (!sessionStillRouted(sessionID)) {
      toastError("主会话已切换，请重新选择文本");
      return false;
    }

    let attached = false;
    try {
      if (Composer && typeof Composer.Active === "function" && Composer.Active()
        && typeof Composer.Quotable === "function" && Composer.Quotable()
        && typeof Composer.AttachQuote === "function") {
        Composer.AttachQuote({ text: value, label: "主对话引用", source: "BTW", focus: true });
        attached = true;
      }
    } catch (e) { }

    if (attached) {
      toastSuccess("已添加主对话引用，未发送");
      return true;
    }

    try {
      if (Composer && typeof Composer.InsertText === "function") {
        const draft = typeof Composer.Text === "function" ? String(Composer.Text() || "") : "";
        const block = quoteBlock({ text: value });
        Composer.InsertText(`${draft.trim() ? "\n\n" : ""}${block}`);
        if (typeof Composer.Focus === "function") Composer.Focus();
        toastSuccess("已添加到主对话输入框，未发送");
        return true;
      }
    } catch (error) {
      toastError(`添加主对话引用失败：${errText(error)}`);
      return false;
    }
    toastError("当前没有可用的主对话输入框");
    return false;
  }

  async function quoteSideSelection(parentID, text) {
    const value = clipQuoteText(text);
    const sessionID = parentID ? String(parentID) : "";
    suppressCurrentSelection(value, sessionID);
    closeSelectionPopover();
    if (!sessionID || !value) {
      toastError("请先在主会话中选中一段文本");
      return false;
    }
    if (!sessionStillRouted(sessionID)) {
      toastError("主会话已切换，请重新选择文本");
      return false;
    }
    if (sideQuoteBusy) return false;
    sideQuoteBusy = true;
    try {
      const existing = stateFor(sessionID);
      if (existing) {
        let alive = true;
        try {
          alive = await childExists(existing.childID);
        } catch (error) {
          toastError(`无法检查已有侧会话：${errText(error)}`);
          return false;
        }
        if (alive) {
          try { if (Layout) Layout.OpenPanel("main"); } catch (e) { }
          if (isLegacyFast(existing)) {
            scheduleLoad(existing.childID);
            changed.Fire();
            toastError(legacyFastMessage());
            return false;
          }
          addQuote(value);
          scheduleLoad(existing.childID);
          focusSideComposer(sessionID);
          changed.Fire();
          return true;
        }
        if (cache.childID === existing.childID) cache = emptyCache();
        putState(sessionID, null);
      }

      // No side session, or the old one is gone: create a fast side session with the saved quote.
      const ok = await startFast(sessionID, "", value);
      if (ok) focusSideComposer(sessionID);
      return !!ok;
    } catch (error) {
      toastError(`临时对话引用失败：${errText(error)}`);
      return false;
    } finally {
      sideQuoteBusy = false;
    }
  }

  function quoteSelection() {
    const text = selectedText();
    if (!text) {
      toastError("请先在主会话中选中一段文本");
      return;
    }
    addQuote(text);
  }

  function lastQuestion() {
    for (let i = cache.messages.length - 1; i >= 0; i--) {
      if (roleOf(cache.messages[i]) === "user") {
        const text = textOf(cache.messages[i]).trim();
        if (text) return text;
      }
    }
    return "";
  }

  function retryLast(sessionID) {
    const state = stateFor(sessionID);
    if (!state) return;
    const question = lastQuestion();
    if (!question) {
      toastError("没有可重发的问题");
      return;
    }
    sendToChild(state.childID, question);
  }

  function clearStale(sessionID) {
    cache = emptyCache();
    putState(sessionID, null);
    changed.Fire();
  }

  function status(sessionID) {
    const state = stateFor(sessionID);
    const body = state
      ? [
          `主会话：${sessionID}`,
          `临时会话：${state.childID}`,
          `模式：${state.fast ? "fast（紧凑上下文）" : "fork（完整继承）"}`,
          `创建于：${new Date(state.forkedAt).toLocaleString()}`,
          `侧栏已加载消息：${cache.childID === state.childID ? cache.messages.length : "未打开"}`,
          "合并用 /side-merge，复制用 /side-copy，停止用 /side-stop，删除用 /side-end。",
        ].join("\n")
      : "当前主会话没有临时侧会话。输入 /side 或 /side-fast 开启。";
    if (Dialog && Dialog.AlertAsync) Dialog.AlertAsync({ title: "BTW 侧会话状态", body });
    else toastSuccess(body);
  }

  function messageNode(message, index) {
    const user = roleOf(message) === "user";
    const text = textOf(message).trim();
    return ui.col({ key: idOf(message) || `msg-${index}`, w: "full", gap: 4, px: 10, py: 8, radius: 8, fill: user ? "surface-hover" : undefined }, [
      ui.text(user ? "你" : "助手", { size: 11, weight: "semibold", color: user ? "accent" : "text-weak" }),
      text
        ? ui.markdown({ source: text, w: "full", selectable: true })
        : ui.text("（这条消息没有可显示的文本内容）", { size: 12, color: "text-weaker" }),
    ]);
  }

  function messagesNode(sessionID, state) {
    if (cache.status === "loading" && cache.messages.length === 0) {
      return ui.col({ w: "full", grow: 1, center: true, gap: 8 }, [
        ui.loader(),
        ui.text("正在加载侧会话…", { size: 12, color: "text-weak" }),
      ]);
    }

    if (cache.status === "missing") {
      return ui.col({ w: "full", grow: 1, center: true, gap: 10, pad: 16 }, [
        ui.text("临时会话已不存在", { size: 14, weight: "semibold" }),
        ui.text("它可能已被删除，或主会话已变化。移除本地记录后可以重新 /side。", { size: 12, color: "text-weak", wrap: true }),
        ui.button({ text: "移除本地记录", variant: "primary", onPress: () => clearStale(sessionID) }),
      ]);
    }

    if (cache.status === "error") {
      return ui.col({ w: "full", grow: 1, center: true, gap: 10, pad: 16 }, [
        ui.text("侧会话加载失败", { size: 14, weight: "semibold", color: "status-danger" }),
        ui.text(cache.error || "未知错误", { size: 12, color: "text-weak", wrap: true }),
        ui.button({ text: "重试", variant: "primary", onPress: () => scheduleLoad(state.childID, true) }),
      ]);
    }

    if (cache.messages.length === 0) {
      return ui.col({ w: "full", grow: 1, center: true, gap: 8, pad: 16 }, [
        ui.text("侧会话已准备好", { size: 14, weight: "semibold" }),
        ui.text("在下方输入问题。这里继承主会话的上下文，但不会写回主会话。", { size: 12, color: "text-weak", wrap: true }),
      ]);
    }

    return ui.col({ key: "btw-messages", w: "full", grow: 1, scrollY: true, stickBottom: true, px: 12, py: 10, gap: 10 },
      cache.messages.map((message, index) => messageNode(message, index)),
    );
  }

  function quoteNodes() {
    if (!quotes.length) return null;
    return ui.col({ w: "full", gap: 4 }, quotes.map((quote) =>
      ui.row({ key: quote.id, w: "full", align: "center", justify: "between", px: 8, py: 6, radius: 6, fill: "surface-hover" }, [
        ui.col({ gap: 2, shrink: true }, [
          ui.text("引用主会话", { size: 11, weight: "semibold", color: "accent" }),
          ui.text(quote.text.replace(/\s+/g, " ").slice(0, 90), { size: 11, color: "text-weak", truncate: true }),
        ]),
        ui.button({ text: "移除", variant: "ghost", onPress: () => removeQuote(quote.id) }),
      ]),
    ));
  }

  function composerNode(sessionID, state) {
    let busy = busyChildren.has(state.childID);
    try { busy = busy || !!(Sessions && Sessions.Get && Sessions.Get(state.childID) && Sessions.Get(state.childID).busy); } catch (e) { }
    return ui.col({ w: "full", gap: 8, px: 12, py: 10 }, [
      quoteNodes(),
      ui.field({
        key: "btw-composer",
        editor: composer,
        w: "full",
        multiline: true,
        keys: ["Enter"],
        minH: 64,
        placeholder: "在侧会话里提问…（Enter 发送，Shift+Enter 换行）",
        onSubmit: (event) => sendFromComposer(sessionID, event && event.text),
      }),
      ui.row({ w: "full", justify: "between", align: "center", wrap: true, gap: 6 }, [
        ui.row({ gap: 6, align: "center" }, [
          ui.button({ text: "引用选区", variant: "ghost", onPress: () => quoteSelection() }),
          lastQuestion() ? ui.button({ text: "重发", variant: "ghost", onPress: () => retryLast(sessionID) }) : null,
        ]),
        ui.row({ gap: 6 }, [
          ui.button({ text: "清空", variant: "ghost", onPress: () => composer.SetText("") }),
          busy ? ui.button({ text: "停止", variant: "danger", onPress: () => stop(sessionID) }) : null,
          ui.button({ text: "发送", variant: "primary", loading: sending || undefined, onPress: () => sendFromComposer(sessionID) }),
        ]),
      ]),
      ui.text(sending ? "正在发送…" : (busy ? "侧会话运行中；可点停止中断" : "仅保留在侧会话中，可用 /side-merge 合并"), { size: 11, color: "text-weaker" }),
    ]);
  }

  function legacyFastNotice(sessionID, state) {
    if (!isLegacyFast(state)) return null;
    return ui.col({ key: "btw-legacy-fast", w: "full", gap: 6, px: 12, py: 8, fill: "surface-hover" }, [
      ui.text("旧版快速侧会话可能作为子会话显示在主对话中；请结束旧会话后重新开启。", { size: 11, color: "status-warning", wrap: true }),
      ui.row({ gap: 6 }, [
        ui.button({ text: "结束旧会话", variant: "danger", onPress: () => end(sessionID) }),
      ]),
    ]);
  }

  function renderPanel(view, props) {
    changed.Version();
    const sessionID = routedID(props);
    if (sessionID !== lastRenderedSessionID) {
      const previousSessionID = lastRenderedSessionID;
      lastRenderedSessionID = sessionID;
      dismissedSelectionKey = "";
      closeSelectionPopover();
      if (previousSessionID !== null) {
        const staleSelection = selectionInfo();
        suppressSelection(600);
        if (staleSelection) {
          dismissedSelectionKey = selectionKeyFor(staleSelection.text, sessionID);
          dismissedSelectionAt = Date.now();
        }
      }
    }
    activePanelSessionID = sessionID;
    const state = stateFor(sessionID);

    if (!state) {
      return ui.col({ w: "full", h: "full", pad: 16, gap: 10 }, [
        ui.text("BTW 临时侧会话", { size: 16, weight: "semibold" }),
        ui.text("当前主会话还没有临时侧会话。", { color: "text-weak", wrap: true }),
        ui.text("它会 fork 当前对话作为上下文；这里的问答不会写回主对话。", { size: 12, color: "text-weaker", wrap: true }),
        ui.row({ gap: 8, wrap: true }, [
          ui.button({ text: "完整 fork 开启", variant: "primary", onPress: () => start(sessionID) }),
          ui.button({ text: "快速开启", variant: "ghost", onPress: () => startFast(sessionID) }),
          ui.button({ text: "查看状态", variant: "ghost", onPress: () => status(sessionID) }),
        ]),
        ui.text("命令：/side、/side-fast、/side-merge、/side-copy、/side-stop、/side-end、/side-status；快捷键 Ctrl+Alt+B。", { size: 11, color: "text-weaker", wrap: true }),
      ]);
    }

    if (cache.childID !== state.childID) {
      cache = { childID: state.childID, parentID: sessionID, messages: [], status: "loading", error: null, loadedAt: 0 };
      scheduleLoad(state.childID, true);
    }

    return ui.col({ w: "full", h: "full" }, [
      ui.row({ w: "full", align: "center", justify: "between", px: 12, py: 10, wrap: true, gap: 6 }, [
        ui.col({ gap: 2, shrink: true }, [
          ui.text("BTW 临时侧会话", { size: 14, weight: "semibold" }),
          ui.text(`${state.fast ? "快速模式" : "fork 模式"} · ${state.title || "不写回主会话"}`, { size: 11, color: "text-weak", truncate: true }),
        ]),
        ui.row({ gap: 6, wrap: true }, [
          ui.button({ text: "刷新", variant: "ghost", onPress: () => scheduleLoad(state.childID, true) }),
          ui.button({ text: "合并", variant: "primary", onPress: () => merge(sessionID, false) }),
          ui.button({ text: "复制", variant: "ghost", onPress: () => merge(sessionID, true) }),
          ui.button({ text: "结束", variant: "danger", onPress: () => end(sessionID) }),
        ]),
      ]),
      legacyFastNotice(sessionID, state),
      ui.divider(),
      messagesNode(sessionID, state),
      ui.divider(),
      composerNode(sessionID, state),
    ]);
  }

  async function end(sessionID) {
    const state = stateFor(sessionID);
    if (!state) {
      toastError("当前主会话没有临时侧会话");
      return;
    }

    if (Dialog && Dialog.ConfirmAsync) {
      const confirmed = await Dialog.ConfirmAsync({
        title: "结束临时侧会话？",
        body: "将删除这个临时会话及其对话内容；主会话不受影响，且不会合并任何内容回去。",
        confirmLabel: "结束并删除",
        cancelLabel: "取消",
        destructive: true,
      });
      if (!confirmed) return;
    }

    try {
      await api("DELETE", `/api/session/${Server.EncodeUri(state.childID)}`);
    } catch (error) {
      if (!error || error.status !== 404) {
        toastError(`删除临时会话失败：${errText(error)}`);
        return;
      }
    }
    busyChildren.delete(state.childID);
    quotes = [];
    if (cache.childID === state.childID) cache = emptyCache();
    putState(sessionID, null);
    if (Layout) Layout.ClosePanel("main");
    changed.Fire();
    toastSuccess("已结束临时侧会话");
  }

  ctx.AddPanel({
    id: "main",
    title: "BTW",
    description: "从当前对话 fork 出的临时侧会话",
    icon: "comment",
    order: 45,
    width: 460,
    render: renderPanel,
  });

  if (typeof ctx.AddPopover === "function") {
    ctx.AddPopover({
      id: SELECTION_POPOVER_ID,
      title: "引用选区",
      width: 200,
      render: (view, props) => {
        const data = props && props.data ? props.data : {};
        const text = typeof data.text === "string" ? data.text : "";
        const parentID = data.parentID ? String(data.parentID) : "";
        return ui.col({ key: "btw-selection-quote", w: "full", gap: 2, pad: 4, radius: 10, fill: "bg-base", shadow: "floating" }, [
          ui.button({
            key: "btw-selection-quote-main",
            text: "主对话引用",
            variant: "ghost",
            w: "full",
            onPress: () => quoteMainSelection(parentID, text),
          }),
          ui.button({
            key: "btw-selection-quote-side",
            text: "临时对话引用",
            variant: "ghost",
            w: "full",
            onPress: () => quoteSideSelection(parentID, text),
          }),
        ]);
      },
    });
  }

  // Fallback and secondary entry: timeline message action / context menu rows.
  if (typeof ctx.AddSlot === "function") {
    ctx.AddSlot({
      id: "message-quote-actions",
      at: "session.message.menu",
      order: 50,
      render: (view, props) => {
        const text = clipQuoteText(props && props.text);
        const parentID = props && props.sessionId ? String(props.sessionId) : "";
        if (!text || !parentID) return null;
        return ui.col({ key: "btw-message-quote-actions", w: "full", gap: 2 }, [
          ui.button({
            key: "btw-message-quote-main",
            text: "主对话引用",
            variant: "ghost",
            onPress: () => quoteMainSelection(parentID, text),
          }),
          ui.button({
            key: "btw-message-quote-side",
            text: "临时对话引用",
            variant: "ghost",
            onPress: () => quoteSideSelection(parentID, text),
          }),
        ]);
      },
    });
  }

  ctx.AddCommand({
    id: "open",
    title: "BTW：开启临时侧会话",
    description: "fork 当前对话，在侧栏追问，不写回主会话",
    keywords: "btw side chat fork temporary",
    section: "session",
    bind: "mod+alt+b",
    slash: { name: "side", arguments: true },
    requiresSession: true,
    run: (input) => start(routedID(), String(input || "").trim()),
  });

  ctx.AddCommand({
    id: "fast",
    title: "BTW：快速开启侧会话",
    description: "不做全量 fork，只注入最近的纯文本上下文",
    keywords: "btw side fast compact context",
    section: "session",
    slash: { name: "side-fast", arguments: true },
    requiresSession: true,
    run: (input) => startFast(routedID(), String(input || "").trim()),
  });

  ctx.AddCommand({
    id: "merge",
    title: "BTW：合并侧会话回主会话",
    description: "把侧会话纯文本问答写回主会话（不自动运行），然后删除临时会话",
    keywords: "btw side merge context",
    section: "session",
    slash: { name: "side-merge" },
    requiresSession: true,
    run: () => merge(routedID(), false),
  });

  ctx.AddCommand({
    id: "copy",
    title: "BTW：复制侧会话到输入框",
    description: "把侧会话纯文本问答放入主会话输入框，不删除临时会话",
    keywords: "btw side copy composer",
    section: "session",
    slash: { name: "side-copy" },
    requiresSession: true,
    run: () => merge(routedID(), true),
  });

  ctx.AddCommand({
    id: "stop",
    title: "BTW：停止侧会话生成",
    description: "中断当前临时侧会话的 Agent",
    keywords: "btw side stop interrupt",
    section: "session",
    slash: { name: "side-stop" },
    requiresSession: true,
    run: () => stop(routedID()),
  });

  ctx.AddCommand({
    id: "end",
    title: "BTW：结束临时侧会话",
    description: "删除当前临时侧会话，不带回任何内容",
    keywords: "btw side end discard close",
    section: "session",
    slash: { name: "side-end" },
    requiresSession: true,
    run: () => end(routedID()),
  });

  ctx.AddCommand({
    id: "status",
    title: "BTW：查看侧会话状态",
    description: "显示当前临时侧会话与主会话的关联状态",
    keywords: "btw side status",
    section: "session",
    slash: { name: "side-status" },
    requiresSession: true,
    run: () => status(routedID()),
  });

  ctx.AddCommand({
    id: "quote",
    title: "BTW：引用主会话选区",
    description: "把主会话当前选中的文本带入侧会话输入区",
    keywords: "btw side quote selection",
    section: "session",
    slash: { name: "side-quote" },
    requiresSession: true,
    run: () => quoteSelection(),
  });

  // Connected once per plugin setup (never inside render): plain Enter sends, Shift+Enter stays a newline.
  if (composer.KeyPressed && typeof composer.KeyPressed.Connect === "function") {
    composer.KeyPressed.Connect((key) => {
      if (key !== "Enter") return;
      sendFromPanelComposer();
    });
  }

  if (store && store.Changed) store.Changed.Connect(() => changed.Fire());
  if (Sessions && Sessions.Changed) {
    Sessions.Changed.Connect(() => {
      if (isSelectionPopoverOpen()) {
        const info = selectionInfo();
        const current = routedID();
        if (!info || !current || selectionKeyFor(info.text, current) !== openPopoverKey) {
          closeSelectionPopover();
        }
      }
      changed.Fire();
    });
  }
  if (Server && Server.OnEvent) {
    for (const prefix of ["message.", "session."]) {
      try {
        Server.OnEvent(prefix).Connect((event) => {
          if (!cache.childID) return;
          const sessionID = eventSessionID(event);
          if (sessionID === cache.childID && event && typeof event.type === "string") {
            if (event.type === "session.execution.started") busyChildren.add(sessionID);
            if (["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.idle"].includes(event.type)) {
              busyChildren.delete(sessionID);
            }
            changed.Fire();
          }
          if (!sessionID || sessionID === cache.childID) scheduleRefresh(cache.childID);
        });
      } catch (e) { }
    }
  }

  attachSelectionListeners();

  if (ctx.Disposing && typeof ctx.Disposing.Connect === "function") {
    ctx.Disposing.Connect(() => {
      disposed = true;
      if (selectionTimer) {
        cancelDeferred(selectionTimer);
        selectionTimer = null;
      }
      detachSelectionListeners();
      closeSelectionPopover();
    });
  }
});
