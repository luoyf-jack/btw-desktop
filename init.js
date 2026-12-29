// BTW Side Sessions: temporary side conversations forked from the current chat.
//
// Commands (the desktop already owns /btw for one-shot questions, so these use /side*):
//   /side [question]   full fork into an archived temporary side session
//   /side-fast [q]     no full fork: create a child with a compact recent-text context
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

  // Side-session TPS tracker: the TPS statistics badge only renders the routed
  // session's header, so the forked/child session is tracked here for the BTW panel.
  const TPS_WINDOW_MS = 2000;
  const TPS_MAX_WINDOW_MS = 5000;
  const TPS_MIN_SPAN_MS = 350;
  const TPS_MIN_AVG_SPAN_MS = 500;
  const TPS_MIN_AVG_DELTAS = 3;
  const TPS_LONG_WAIT_MS = 10000;
  const TPS_MIN_FALLBACK_MS = 250;
  const TPS_DEFAULT_RATIO = 4;
  const TPS_RATIO_MIN = 0.5;
  const TPS_RATIO_MAX = 12;
  const tpsStates = new Map();
  let tpsTick = null;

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
    sending = true;
    changed.Fire();
    try {
      const state = stateByChild(childID);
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
        if (Layout) Layout.OpenPanel("main");
        if (explicitQuote) addQuote(explicitQuote);
        if (question) await sendToChild(existing.childID, question);
        else scheduleLoad(existing.childID);
        return true;
      }
      if (cache.childID === existing.childID) {
        tpsForget(existing.childID);
        tpsCancelTick();
        cache = emptyCache();
      }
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
        if (Layout) Layout.OpenPanel("main");
        if (explicitQuote) addQuote(explicitQuote);
        if (question) await sendToChild(existing.childID, question);
        else scheduleLoad(existing.childID);
        return true;
      }
      if (cache.childID === existing.childID) {
        tpsForget(existing.childID);
        tpsCancelTick();
        cache = emptyCache();
      }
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
      const info = await api("POST", "/api/session", {
        parentID: sessionID,
        title: question ? titleFrom(question) : "BTW 快速侧会话",
        ...(model ? { model } : {}),
      });
      childID = info && (info.id || info.sessionID || (info.data && info.data.id));
      if (!childID) throw new Error("创建快速侧会话没有返回会话 ID");

      putState(sessionID, {
        childID,
        forkedAt: Date.now(),
        fast: true,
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
    tpsForget(state.childID);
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
    tpsForget(cache.childID);
    tpsCancelTick();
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

  function tpsClamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function tpsFormatRate(value) {
    if (!Number.isFinite(value) || value <= 0) return "0";
    if (value >= 9.95) return String(Math.round(value));
    return value.toFixed(1);
  }

  function tpsFormatTokens(value) {
    if (!Number.isFinite(value) || value <= 0) return "0";
    const rounded = Math.round(value);
    if (rounded >= 1000000000) return `${Math.round(rounded / 1000000000)}B`;
    if (rounded >= 1000000) return `${Math.round(rounded / 1000000)}M`;
    if (rounded >= 10000) return `${Math.round(rounded / 1000)}k`;
    return String(rounded);
  }

  function tpsFormatSeconds(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return "0s";
    const rounded = Math.round(ms);
    if (rounded < 1000) return `${rounded}ms`;
    if (rounded < 9950) return `${(rounded / 1000).toFixed(1)}s`;
    return `${Math.round(rounded / 1000)}s`;
  }

  function tpsNewLive(ratio, stepID) {
    return {
      stepID: stepID || "",
      startedAt: 0,
      firstOutputAt: 0,
      firstTextAt: 0,
      firstCountedAt: 0,
      lastDeltaAt: 0,
      lastActivityAt: 0,
      streamedAt: 0,
      sawReasoningOutput: false,
      countedDeltas: 0,
      stepChars: 0,
      toolChars: 0,
      samples: [],
      ratio: ratio || TPS_DEFAULT_RATIO,
    };
  }

  function tpsNewState() {
    return {
      ratio: TPS_DEFAULT_RATIO,
      live: tpsNewLive(TPS_DEFAULT_RATIO),
      last: null,
      stepsByMessage: {},
      totals: { steps: 0, tokens: 0, genMs: 0, ttftMs: 0, ttftCount: 0 },
      running: false,
    };
  }

  function tpsStateFor(childID) {
    let state = tpsStates.get(childID);
    if (!state) {
      state = tpsNewState();
      tpsStates.set(childID, state);
    }
    return state;
  }

  function tpsForget(childID) {
    if (!childID) return;
    tpsStates.delete(childID);
  }

  function tpsCancelTick() {
    if (tpsTick) {
      cancelDeferred(tpsTick);
      tpsTick = null;
    }
  }

  function tpsScheduleTick() {
    if (tpsTick || disposed) return;
    const run = () => {
      tpsTick = null;
      if (disposed) return;
      const childID = cache.childID;
      const state = childID ? tpsStates.get(childID) : null;
      if (state && state.running) {
        changed.Fire();
        tpsScheduleTick();
      }
    };
    tpsTick = defer(run, 250);
  }

  function tpsEventTime(event) {
    return event && Number(event.created) > 0 ? Number(event.created) : Date.now();
  }

  function tpsBegin(childID, data, event) {
    const state = tpsStateFor(childID);
    const started = data && Number(data.started) > 0 ? Number(data.started) : tpsEventTime(event);
    state.live = tpsNewLive(state.ratio, data && data.assistantMessageID ? String(data.assistantMessageID) : "");
    state.live.startedAt = started;
    state.running = true;
    tpsScheduleTick();
  }

  function tpsMarkFirstOutput(live, time) {
    if (!live.firstOutputAt) live.firstOutputAt = time;
  }

  function tpsPush(childID, data, event, kind) {
    const delta = data && typeof data.delta === "string" ? data.delta : "";
    if (!delta) return;
    const state = tpsStateFor(childID);
    const live = state.live;
    const time = tpsEventTime(event);
    if (!live.startedAt) live.startedAt = time;
    tpsMarkFirstOutput(live, time);
    if (!live.firstTextAt) live.firstTextAt = time;
    if (!live.firstCountedAt) live.firstCountedAt = time;
    live.lastDeltaAt = time;
    live.lastActivityAt = Math.max(live.lastActivityAt, time);
    live.countedDeltas += 1;
    live.stepChars += delta.length;
    if (kind === "reasoning") live.sawReasoningOutput = true;
    live.samples.push({ at: time, chars: delta.length, kind });
    const cutoff = time - TPS_MAX_WINDOW_MS;
    while (live.samples.length > 0 && live.samples[0].at < cutoff) live.samples.shift();
    state.running = true;
    tpsScheduleTick();
  }

  function tpsToolInputStart(childID, data, event) {
    const state = tpsStateFor(childID);
    const live = state.live;
    const time = tpsEventTime(event);
    if (!live.startedAt) live.startedAt = time;
    tpsMarkFirstOutput(live, time);
    if (!live.firstCountedAt) live.firstCountedAt = time;
    live.lastActivityAt = Math.max(live.lastActivityAt, time);
    state.running = true;
  }

  function tpsToolInputEnd(childID, data, event) {
    const state = tpsStateFor(childID);
    const live = state.live;
    const time = tpsEventTime(event);
    if (!live.startedAt) live.startedAt = time;
    tpsMarkFirstOutput(live, time);
    if (!live.firstCountedAt) live.firstCountedAt = time;
    live.lastActivityAt = Math.max(live.lastActivityAt, time);
    live.toolChars += data && typeof data.text === "string" ? data.text.length : 0;
  }

  function tpsStreamed(childID, event) {
    const state = tpsStates.get(childID);
    if (!state) return;
    state.live.streamedAt = tpsEventTime(event);
  }

  function tpsFinish(childID, data, event) {
    const state = tpsStateFor(childID);
    const live = state.live;
    const tokens = data && data.tokens && typeof data.tokens === "object" ? data.tokens : null;
    const outputTokens = tokens && Number.isFinite(tokens.output) ? Math.max(0, tokens.output) : 0;
    const reasoningTokens = tokens && Number.isFinite(tokens.reasoning) ? Math.max(0, tokens.reasoning) : 0;
    const produced = outputTokens + reasoningTokens;
    const end = tpsEventTime(event);
    const streamedEnd = live.streamedAt >= live.startedAt ? live.streamedAt : 0;
    const stepEnd = streamedEnd > 0 ? Math.min(end, streamedEnd) : end;
    const stepID = data && data.assistantMessageID ? String(data.assistantMessageID) : "";
    const valid = live.startedAt > 0 && live.startedAt <= end && (!live.stepID || !stepID || live.stepID === stepID);
    let ratio = live.ratio;

    if (valid && produced > 0) {
      const hiddenReasoning = reasoningTokens > 0 && !live.sawReasoningOutput;
      const ignoredReasoning = hiddenReasoning;
      const timingStart = live.firstCountedAt > 0 ? live.firstCountedAt : live.firstOutputAt;
      const observedEnd = streamedEnd > 0 ? Math.max(streamedEnd, live.lastDeltaAt) : Math.max(live.lastActivityAt, live.lastDeltaAt);
      const observedSpan = timingStart > 0 && observedEnd >= timingStart ? observedEnd - timingStart : 0;
      const reliable = !ignoredReasoning && live.countedDeltas >= TPS_MIN_AVG_DELTAS && observedSpan >= TPS_MIN_AVG_SPAN_MS;
      const invisible = live.startedAt > 0 && live.firstOutputAt === 0;
      const waitMs = invisible
        ? Math.max(0, (streamedEnd > 0 ? streamedEnd : end) - live.startedAt)
        : live.firstOutputAt > 0 ? Math.max(0, live.firstOutputAt - live.startedAt) : 0;
      const longWait = waitMs > TPS_LONG_WAIT_MS;
      let genMs;
      if (reliable) {
        genMs = Math.max(1, observedEnd - Math.max(live.startedAt, timingStart));
      } else {
        const from = timingStart > 0 ? timingStart : live.firstOutputAt > 0 ? live.firstOutputAt : live.startedAt;
        const span = observedEnd > from ? observedEnd - from : 0;
        genMs = !invisible && from > 0
          ? Math.max(TPS_MIN_FALLBACK_MS, span)
          : Math.max(1, (streamedEnd > 0 ? streamedEnd : end) - live.startedAt);
      }
      const rate = produced / (Math.max(1, genMs) / 1000);
      const ttftMs = live.firstTextAt > 0 ? Math.max(0, live.firstTextAt - live.startedAt) : undefined;
      const step = {
        id: stepID || live.stepID,
        tokens: produced,
        outputTokens,
        reasoningTokens,
        rate,
        genMs,
        waitMs,
        ttftMs,
        approx: !reliable || invisible || longWait,
        longWait,
        at: stepEnd,
      };
      state.last = step;
      if (step.id) state.stepsByMessage[step.id] = step;
      state.totals.steps += 1;
      state.totals.tokens += produced;
      state.totals.genMs += genMs;
      if (ttftMs !== undefined) {
        state.totals.ttftMs += ttftMs;
        state.totals.ttftCount += 1;
      }
      const chars = live.stepChars + live.toolChars;
      if (chars >= 32 && !ignoredReasoning && produced > 0) {
        const sample = tpsClamp(chars / produced, TPS_RATIO_MIN, TPS_RATIO_MAX);
        ratio = tpsClamp(live.ratio * 0.5 + sample * 0.5, TPS_RATIO_MIN, TPS_RATIO_MAX);
      }
    }

    state.ratio = ratio;
    state.live = tpsNewLive(ratio);
    state.running = false;
  }

  function tpsResetLive(childID) {
    const state = tpsStates.get(childID);
    if (!state) return;
    state.live = tpsNewLive(state.ratio);
    state.running = false;
  }

  function handleTpsEvent(event) {
    if (!event || typeof event.type !== "string" || event.type.indexOf("session.") !== 0) return;
    const sessionID = eventSessionID(event);
    if (!sessionID || !cache.childID || sessionID !== cache.childID) return;
    const data = event.data && typeof event.data === "object" ? event.data : {};
    switch (event.type) {
      case "session.step.started":
        tpsBegin(sessionID, data, event);
        break;
      case "session.text.delta":
        tpsPush(sessionID, data, event, "text");
        break;
      case "session.reasoning.delta":
        tpsPush(sessionID, data, event, "reasoning");
        break;
      case "session.tool.input.started":
        tpsToolInputStart(sessionID, data, event);
        break;
      case "session.tool.input.ended":
        tpsToolInputEnd(sessionID, data, event);
        break;
      case "session.step.streamed":
        tpsStreamed(sessionID, event);
        break;
      case "session.step.ended":
        tpsFinish(sessionID, data, event);
        break;
      case "session.step.failed":
      case "session.retry.scheduled":
      case "session.idle":
        tpsResetLive(sessionID);
        break;
      case "session.deleted":
        tpsForget(sessionID);
        break;
      default:
        break;
    }
  }

  function tpsLiveRate(live, now) {
    if (!live.firstCountedAt) return undefined;
    const from = Math.max(live.firstCountedAt, now - TPS_WINDOW_MS);
    let chars = 0;
    let count = 0;
    for (const sample of live.samples) {
      if (sample.at >= from) {
        chars += sample.chars;
        count += 1;
      }
    }
    if (count === 0) return undefined;
    const span = Math.max(TPS_MIN_SPAN_MS, now - from) / 1000;
    return chars / (live.ratio || TPS_DEFAULT_RATIO) / span;
  }

  function tpsSnapshot(childID) {
    const state = childID ? tpsStates.get(childID) : null;
    if (!state) return null;
    const running = state.running;
    const liveRate = running ? tpsLiveRate(state.live, Math.max(Date.now(), state.live.lastDeltaAt || 0)) : undefined;
    const liveTokens = running ? (state.live.stepChars + state.live.toolChars) / (state.live.ratio || TPS_DEFAULT_RATIO) : 0;
    const totals = state.totals;
    const avg = totals.steps > 0 && totals.genMs > 0 ? totals.tokens / (totals.genMs / 1000) : undefined;
    if (!state.last && !running && avg === undefined) return null;
    return { running, liveRate, liveTokens, last: state.last, totals, avg };
  }

  function tpsNode(childID, busy) {
    const snap = tpsSnapshot(childID);
    if (!snap) return null;
    const parts = [];
    if (snap.liveRate !== undefined) {
      parts.push(ui.text(`~${tpsFormatRate(snap.liveRate)} tok/s`, {
        key: "btw-tps-live",
        size: 11,
        weight: "semibold",
        color: "status-success",
        tabular: true,
        noWrap: true,
        help: "侧会话实时 TPS：按文本/推理 delta 的 2 秒滑动窗口估算",
      }));
      if (snap.liveTokens > 0) {
        parts.push(ui.text(`已输出 ~${tpsFormatTokens(snap.liveTokens)} tok`, {
          key: "btw-tps-live-tokens",
          size: 11,
          color: "text-weak",
          tabular: true,
          noWrap: true,
        }));
      }
    } else if (busy || snap.running) {
      parts.push(ui.text("等待输出…", { key: "btw-tps-wait", size: 11, color: "text-weak", noWrap: true }));
    }
    if (snap.last) {
      parts.push(ui.text(`${snap.last.approx ? "~" : ""}${tpsFormatRate(snap.last.rate)} avg`, {
        key: "btw-tps-last",
        size: 11,
        color: "text-weak",
        tabular: true,
        noWrap: true,
        help: `上一轮输出 ${tpsFormatTokens(snap.last.tokens)} tok，生成 ${tpsFormatSeconds(snap.last.genMs)}，首 token ${snap.last.ttftMs !== undefined ? tpsFormatSeconds(snap.last.ttftMs) : "未知"}`,
      }));
    }
    if (snap.avg !== undefined) {
      parts.push(ui.text(`会话 ${snap.avg >= 9.95 ? tpsFormatRate(snap.avg) : `~${tpsFormatRate(snap.avg)}`} avg`, {
        key: "btw-tps-avg",
        size: 11,
        color: "text-weak",
        tabular: true,
        noWrap: true,
        help: "侧会话所有已完成步骤的平均 TPS（按生成时间加权）",
      }));
    }
    if (!parts.length) return null;
    const children = [ui.text("TPS", { key: "btw-tps-label", size: 11, weight: "semibold", color: "accent" })];
    parts.forEach((part, index) => {
      if (index > 0) children.push(ui.text("·", { key: `btw-tps-sep-${index}`, size: 11, color: "text-weaker" }));
      children.push(part);
    });
    return ui.row({ key: "btw-tps", w: "full", gap: 4, align: "center", wrap: true, px: 12, py: 0 }, children);
  }

  function messageNode(message, index) {
    const user = roleOf(message) === "user";
    const text = textOf(message).trim();
    const id = idOf(message);
    const tpsState = cache.childID ? tpsStates.get(cache.childID) : null;
    const step = id && tpsState ? tpsState.stepsByMessage[id] : null;
    const label = ui.row({ gap: 6, align: "center", wrap: true }, [
      ui.text(user ? "你" : "助手", { size: 11, weight: "semibold", color: user ? "accent" : "text-weak" }),
      step ? ui.text(`${step.approx ? "~" : ""}${tpsFormatRate(step.rate)} tok/s`, {
        key: `btw-msg-tps-${id}`,
        size: 10,
        color: "text-weak",
        tabular: true,
        help: `本轮输出 ${tpsFormatTokens(step.tokens)} tok，生成 ${tpsFormatSeconds(step.genMs)}，首 token ${step.ttftMs !== undefined ? tpsFormatSeconds(step.ttftMs) : "未知"}`,
      }) : null,
    ]);
    return ui.col({ key: id || `msg-${index}`, w: "full", gap: 4, px: 10, py: 8, radius: 8, fill: user ? "surface-hover" : undefined }, [
      label,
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

  function sideBusy(childID) {
    let busy = busyChildren.has(childID);
    try { busy = busy || !!(Sessions && Sessions.Get && Sessions.Get(childID) && Sessions.Get(childID).busy); } catch (e) { }
    return busy;
  }

  function composerNode(sessionID, state) {
    const busy = sideBusy(state.childID);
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
      tpsNode(state.childID, sideBusy(state.childID)),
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
    tpsForget(state.childID);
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
          handleTpsEvent(event);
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
      tpsCancelTick();
      if (selectionTimer) {
        cancelDeferred(selectionTimer);
        selectionTimer = null;
      }
      detachSelectionListeners();
      closeSelectionPopover();
    });
  }
});
