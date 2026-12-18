/**
 * Virtual log list — chronological (oldest top, newest bottom), Debug Console–style scroll.
 */

const ROW_HEIGHT = 28;
const OVERSCAN = 8;
const MAX_UNFILTERED = 3000;
const MAX_PENDING_STREAM = 2000;
const PAGE_SIZE_HISTORY = 200;
const MAX_OLDER_PAGES_PER_SCROLL = 50;
const SSE_RECONNECT_MS = 2000;
const SEARCH_DEBOUNCE_MS = 450;
const FILTER_DEBOUNCE_MS = 120;
const MIN_SEARCH_LEN = 2;
const MAX_EXPANDED_HEIGHT = 480;

const viewport = document.getElementById("viewport");
const spacer = document.getElementById("spacer");
const rowsEl = document.getElementById("rows");
const levelFilter = document.getElementById("levelFilter");
const sourceInput = document.getElementById("sourceInput");
const sourceOptions = document.getElementById("sourceOptions");
const searchInput = document.getElementById("searchInput");
const searchModeGroup = document.getElementById("searchModeGroup");
const searchModeRadios = searchModeGroup.querySelectorAll('input[name="searchMode"]');
const dateFrom = document.getElementById("dateFrom");
const dateTo = document.getElementById("dateTo");
const tailMode = document.getElementById("tailMode");
const refreshBtn = document.getElementById("refreshBtn");
const clearFiltersBtn = document.getElementById("clearFiltersBtn");
const downloadSourceBtn = document.getElementById("downloadSourceBtn");
const statsBar = document.getElementById("statsBar");
const statusText = document.getElementById("statusText");
const visibleRange = document.getElementById("visibleRange");
const logDetailDialog = document.getElementById("logDetailDialog");
const logDetailMeta = document.getElementById("logDetailMeta");
const logDetailBody = document.getElementById("logDetailBody");
const logDetailCloseBtn = document.getElementById("logDetailCloseBtn");
const logDetailCopyBtn = document.getElementById("logDetailCopyBtn");
const logDetailCopyHint = document.getElementById("logDetailCopyHint");

let logDetailEntry = null;
let logDetailCopyHintTimer = 0;

function findLogEntryById(idKey) {
  return logs.find((item) => String(item.id) === idKey);
}

function showLogDetailDialog() {
  if (!logDetailDialog) {
    statusText.textContent = "详情弹窗未加载，请硬刷新 (Ctrl+F5) 并重启 LogServer";
    return;
  }
  if (logDetailDialog.open) return;
  try {
    if (typeof logDetailDialog.showModal === "function") {
      logDetailDialog.showModal();
    } else {
      logDetailDialog.setAttribute("open", "");
    }
  } catch {
    logDetailDialog.setAttribute("open", "");
  }
}

let logs = [];
let rowOffsets = [0];
let loading = false;
let sseSource = null;
let sseConnected = false;
let sseReconnectTimer = null;
let oldestLoadedId = null;
let hasMoreOlder = false;
let fetchGeneration = 0;
let suppressTailUncheck = false;
let abortController = null;
const expandedIds = new Set();
const pendingStream = [];
let streamFlushRaf = 0;
let stickRaf = 0;

const rowPool = [];

function effectiveSearch() {
  const s = searchInput.value.trim();
  return s.length >= MIN_SEARCH_LEN ? s : "";
}

function isSearchActive() {
  return effectiveSearch() !== "";
}

function getSearchMode() {
  const checked = searchModeGroup.querySelector('input[name="searchMode"]:checked');
  return checked?.value === "history" ? "history" : "live";
}

function isHistorySearch() {
  return isSearchActive() && getSearchMode() === "history";
}

function isLiveSearch() {
  return isSearchActive() && getSearchMode() === "live";
}

function hasDateRange() {
  return dateFrom.value !== "" || dateTo.value !== "";
}

/** Load history from API only when a date range is selected. */
function shouldFetchFromApi() {
  return hasDateRange();
}

function effectiveSource() {
  return sourceInput.value.trim();
}

function hasNonSearchFilters() {
  return levelFilter.value !== "" || effectiveSource() !== "";
}

function hasActiveFilters() {
  return hasDateRange() || hasNonSearchFilters() || isSearchActive();
}

function queryLimit() {
  if (isHistorySearch()) return PAGE_SIZE_HISTORY;
  return MAX_UNFILTERED;
}

function canLoadOlder() {
  if (loading) return false;
  if (isHistorySearch() && !hasDateRange()) return false;
  if (!oldestLoadedId || !hasMoreOlder) return false;
  return true;
}

/** DB may contain rows older than the in-memory buffer (SSE / trim). */
function markOlderAvailable() {
  if (isHistorySearch() && !hasDateRange()) {
    hasMoreOlder = false;
    return;
  }
  hasMoreOlder = logs.length > 0;
}

function updateSearchModeVisibility() {
  searchModeGroup.classList.toggle("hidden", !isSearchActive());
}

function updateDownloadButtonVisibility() {
  downloadSourceBtn.hidden = effectiveSource() === "";
}

function downloadSelectedSourceLogs() {
  const source = effectiveSource();
  if (!source) return;
  const url = `/api/logs/export?source=${encodeURIComponent(source)}`;
  const a = document.createElement("a");
  a.href = url;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function startOfDayMs(dateStr) {
  if (!dateStr) return null;
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
}

function endOfDayMs(dateStr) {
  if (!dateStr) return null;
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
}

function queryParams() {
  const p = new URLSearchParams();
  p.set("limit", String(queryLimit()));
  const level = levelFilter.value;
  const source = effectiveSource();
  const search = effectiveSearch();
  if (level) p.set("level", level);
  if (source) p.set("source", source);
  if (search) p.set("search", search);
  const fromMs = startOfDayMs(dateFrom.value);
  const toMs = endOfDayMs(dateTo.value);
  if (fromMs != null) p.set("from", String(fromMs));
  if (toMs != null) p.set("to", String(toMs));
  return p;
}

function shouldUseSse() {
  return !hasDateRange() && !isHistorySearch();
}

function statusSuffix() {
  const liveTag = sseConnected ? " · SSE" : "";
  const more = hasMoreOlder ? "，向上滚动加载更早" : "";
  if (hasDateRange() && isHistorySearch()) {
    return `历史搜索 · ${logs.length.toLocaleString()} 条${more}`;
  }
  if (hasDateRange()) {
    return `日期范围 · ${logs.length.toLocaleString()} 条${more}${liveTag}`;
  }
  if (isLiveSearch()) {
    return `实时过滤 · ${logs.length.toLocaleString()} 条${more}${liveTag}`;
  }
  return `实时 · ${logs.length.toLocaleString()} 条${more}${liveTag}`;
}

function entryMatchesLiveFilters(entry) {
  const level = levelFilter.value;
  if (level && entry.level !== level) return false;

  const source = effectiveSource();
  if (source && entry.source !== source) return false;

  const search = effectiveSearch();
  if (search) {
    const hay = `${entry.message} ${entry.tags || ""}`.toLowerCase();
    if (!hay.includes(search.toLowerCase())) return false;
  }

  const fromMs = startOfDayMs(dateFrom.value);
  const toMs = endOfDayMs(dateTo.value);
  if (fromMs != null && entry.timestampMs < fromMs) return false;
  if (toMs != null && entry.timestampMs > toMs) return false;

  return true;
}

function applyLogsFromApi(items) {
  logs = decorateEntries(items || []);
  sortLogsById();
}

function measureExpandedHeight(message) {
  const msg = message || "";
  const wrapCols = 96;
  const lines = msg.split("\n").reduce((sum, line) => {
    return sum + Math.max(1, Math.ceil(line.length / wrapCols));
  }, 0);
  return Math.min(Math.max(ROW_HEIGHT, 10 + lines * 18), MAX_EXPANDED_HEIGHT);
}

function getRowHeight(entry) {
  if (!expandedIds.has(entry.id)) return ROW_HEIGHT;
  if (!entry._expandedHeight) {
    entry._expandedHeight = measureExpandedHeight(entry.message);
  }
  return entry._expandedHeight;
}

function computeLayout() {
  rowOffsets = new Array(logs.length + 1);
  rowOffsets[0] = 0;
  for (let i = 0; i < logs.length; i++) {
    rowOffsets[i + 1] = rowOffsets[i] + getRowHeight(logs[i]);
  }
}

function contentHeight() {
  return logs.length ? rowOffsets[logs.length] : 0;
}

function maxScrollTop() {
  const fromSpacer = Math.max(0, contentHeight() - viewport.clientHeight);
  const fromDom = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  return Math.max(fromSpacer, fromDom);
}

function isAtBottom() {
  return viewport.scrollTop >= maxScrollTop() - ROW_HEIGHT * 2;
}

function setScrollTopProgrammatic(top) {
  suppressTailUncheck = true;
  viewport.scrollTop = top;
  requestAnimationFrame(() => {
    suppressTailUncheck = false;
  });
}

function scrollToBottom() {
  setScrollTopProgrammatic(maxScrollTop());
}

/** Run scroll + render after layout (spacer height) is committed. */
function stickToBottom() {
  suppressTailUncheck = true;
  cancelAnimationFrame(stickRaf);
  stickRaf = requestAnimationFrame(() => {
    updateSpacer();
    viewport.scrollTop = maxScrollTop();
    renderVisible();
    requestAnimationFrame(() => {
      suppressTailUncheck = false;
    });
  });
}

function findStartIndex(scrollTop) {
  if (!logs.length) return 0;
  const target = Math.max(0, scrollTop - OVERSCAN * ROW_HEIGHT);
  let lo = 0;
  let hi = logs.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rowOffsets[mid] <= target) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

async function fetchJson(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

async function loadSources() {
  if (isSearchActive()) return;
  try {
    const data = await fetchJson("/api/sources");
    const current = sourceInput.value;
    sourceOptions.innerHTML = "";
    for (const s of data.sources || []) {
      const opt = document.createElement("option");
      opt.value = s;
      sourceOptions.appendChild(opt);
    }
    sourceInput.value = current;
    updateDownloadButtonVisibility();
  } catch {
    /* ignore */
  }
}

async function loadStats() {
  try {
    const s = await fetchJson("/api/stats");
    statsBar.textContent = `约 ${s.totalCount.toLocaleString()} 条 · 队列丢弃 ${s.queueDropped}`;
  } catch {
    statsBar.textContent = "统计不可用";
  }
}

function decorateEntries(items) {
  for (const e of items) {
    if (!e._time) {
      const d = new Date(e.timestampMs);
      const pad = (n, w = 2) => String(n).padStart(w, "0");
      e._time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
    }
  }
  return items;
}

function sumHeights(entries) {
  let h = 0;
  for (const e of entries) h += getRowHeight(e);
  return h;
}

function sortLogsById() {
  if (logs.length < 2) return;
  logs.sort((a, b) => Number(a.id) - Number(b.id));
  oldestLoadedId = logs[0].id;
}

function trimToMax() {
  if (logs.length <= MAX_UNFILTERED) return;
  computeLayout();
  const excess = logs.length - MAX_UNFILTERED;
  const removedHeight = rowOffsets[excess] - rowOffsets[0];
  for (let i = 0; i < excess; i++) expandedIds.delete(logs[i].id);
  logs.splice(0, excess);
  oldestLoadedId = logs.length ? logs[0].id : null;
  setScrollTopProgrammatic(Math.max(0, viewport.scrollTop - removedHeight));
}

function lastLogId() {
  return logs.length ? Number(logs[logs.length - 1].id) : 0;
}

function enqueueStreamEntry(entry) {
  if (loading || hasDateRange() || document.hidden) return;
  if (!entry?.id) return;
  pendingStream.push(entry);
  if (pendingStream.length > MAX_PENDING_STREAM) {
    pendingStream.splice(0, pendingStream.length - MAX_PENDING_STREAM);
  }
  scheduleStreamFlush();
}

function scheduleStreamFlush() {
  if (streamFlushRaf || document.hidden) return;
  streamFlushRaf = requestAnimationFrame(() => {
    streamFlushRaf = 0;
    flushStreamQueue();
  });
}

function flushStreamQueue() {
  if (!pendingStream.length || loading || hasDateRange()) {
    pendingStream.length = 0;
    return;
  }

  const batch = pendingStream.splice(0, pendingStream.length);
  let maxId = lastLogId();
  const toAdd = [];

  for (const entry of batch) {
    const id = Number(entry?.id);
    if (!id || id <= maxId) continue;
    if (!entryMatchesLiveFilters(entry)) continue;
    toAdd.push(entry);
    maxId = id;
  }

  if (!toAdd.length) return;

  decorateEntries(toAdd);
  logs.push(...toAdd);

  let needsSort = false;
  for (let i = 1; i < logs.length; i++) {
    if (Number(logs[i].id) < Number(logs[i - 1].id)) {
      needsSort = true;
      break;
    }
  }
  if (needsSort) sortLogsById();

  trimToMax();
  computeLayout();
  updateSpacer();
  renderVisible();
  if (tailMode.checked) stickToBottom();
  markOlderAvailable();
  statusText.textContent = statusSuffix();
}

async function catchUpMissedLogs() {
  if (!shouldUseSse() || loading) return;

  try {
    const p = new URLSearchParams();
    p.set("limit", String(MAX_UNFILTERED));
    const after = lastLogId();
    if (after > 0) p.set("afterId", String(after));

    const data = await fetchJson(`/api/logs?${p}`);
    const items = data.items || [];
    if (!items.length) return;

    let maxId = after;
    for (const entry of items) {
      const id = Number(entry?.id);
      if (!id || id <= maxId) continue;
      pendingStream.push(entry);
      maxId = id;
    }
    flushStreamQueue();
  } catch {
    /* ignore — SSE will continue */
  }
}

async function onPageVisible() {
  if (document.hidden) return;
  flushStreamQueue();
  if (shouldUseSse()) {
    await catchUpMissedLogs();
    connectSse();
  }
  loadStats();
  if (!hasActiveFilters()) loadSources();
}

function onPageHidden() {
  pendingStream.length = 0;
  cancelAnimationFrame(streamFlushRaf);
  streamFlushRaf = 0;
  disconnectSse();
}

function disconnectSse() {
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (sseSource) {
    sseSource.close();
    sseSource = null;
  }
  sseConnected = false;
}

function scheduleSseReconnect() {
  if (sseReconnectTimer || !shouldUseSse() || document.hidden) return;
  sseReconnectTimer = setTimeout(() => {
    sseReconnectTimer = null;
    connectSse();
  }, SSE_RECONNECT_MS);
}

function connectSse() {
  disconnectSse();
  if (!shouldUseSse() || document.hidden) return;

  const es = new EventSource("/api/logs/stream");
  sseSource = es;

  es.onopen = () => {
    sseConnected = true;
    statusText.textContent = statusSuffix();
  };

  es.onmessage = (ev) => {
    try {
      enqueueStreamEntry(JSON.parse(ev.data));
    } catch {
      /* ignore malformed events */
    }
  };

  es.onerror = () => {
    sseConnected = false;
    es.close();
    sseSource = null;
    scheduleSseReconnect();
  };
}

function syncSseConnection() {
  if (document.hidden) {
    disconnectSse();
    return;
  }
  if (shouldUseSse()) connectSse();
  else disconnectSse();
}

function resetLiveSession() {
  if (abortController) abortController.abort();
  fetchGeneration++;
  logs = [];
  oldestLoadedId = null;
  hasMoreOlder = false;
  expandedIds.clear();
  computeLayout();
  updateSpacer();
  renderVisible();
  syncSseConnection();
  if (tailMode.checked) stickToBottom();
  statusText.textContent = statusSuffix();
}

function refilterLiveBuffer() {
  logs = logs.filter(entryMatchesLiveFilters);
  sortLogsById();
  markOlderAvailable();
  computeLayout();
  updateSpacer();
  renderVisible();
  if (tailMode.checked) stickToBottom();
  statusText.textContent = statusSuffix();
}

function onDateRangeChange() {
  if (hasDateRange()) {
    disconnectSse();
    loadLatest(true);
  } else {
    resetLiveSession();
  }
}

function onLiveFilterChange() {
  if (hasDateRange()) {
    loadLatest(true);
    return;
  }
  refilterLiveBuffer();
}

function onSearchInput() {
  updateSearchModeVisibility();

  const raw = searchInput.value.trim();
  if (raw.length > 0 && raw.length < MIN_SEARCH_LEN) {
    statusText.textContent = `至少输入 ${MIN_SEARCH_LEN} 个字符再搜索`;
    return;
  }

  if (isHistorySearch() && !hasDateRange()) {
    statusText.textContent = "历史搜索请先选择开始或结束日期";
    return;
  }

  if (hasDateRange()) {
    loadLatest(true);
    return;
  }

  refilterLiveBuffer();
  syncSseConnection();
}

async function loadLatest(resetScroll) {
  const rawSearch = searchInput.value.trim();
  updateSearchModeVisibility();

  if (rawSearch.length > 0 && rawSearch.length < MIN_SEARCH_LEN) {
    statusText.textContent = `至少输入 ${MIN_SEARCH_LEN} 个字符再搜索`;
    return;
  }

  if (isHistorySearch() && !hasDateRange()) {
    statusText.textContent = "历史搜索请先选择开始或结束日期";
    return;
  }

  if (!shouldFetchFromApi()) {
    if (resetScroll) resetLiveSession();
    return;
  }

  disconnectSse();

  if (abortController) abortController.abort();
  abortController = new AbortController();
  const signal = abortController.signal;
  const gen = ++fetchGeneration;

  loading = true;
  statusText.textContent = "加载中…";

  try {
    const data = await fetchJson(`/api/logs?${queryParams()}`, signal);
    if (gen !== fetchGeneration) return;

    applyLogsFromApi(data.items);
    hasMoreOlder = Boolean(data.hasMore);
    computeLayout();
    updateSpacer();
    renderVisible();

    if (tailMode.checked) {
      stickToBottom();
    } else if (resetScroll) {
      setScrollTopProgrammatic(0);
    }
    statusText.textContent = statusSuffix();
    syncSseConnection();
  } catch (e) {
    if (e.name === "AbortError") return;
    statusText.textContent = `错误: ${e.message}`;
  } finally {
    if (gen === fetchGeneration) loading = false;
  }
}

function mergeOlderFromApi(batch, apiHasMore) {
  const existing = new Set(logs.map((e) => Number(e.id)));
  const older = batch.filter((e) => !existing.has(Number(e.id)));

  if (!older.length) {
    if (batch.length) {
      const batchMin = Math.min(...batch.map((e) => Number(e.id)));
      if (!oldestLoadedId || batchMin < Number(oldestLoadedId)) oldestLoadedId = batchMin;
      hasMoreOlder = apiHasMore;
    } else {
      hasMoreOlder = false;
    }
    return 0;
  }

  const addedHeight = sumHeights(older);
  logs = [...older, ...logs];
  sortLogsById();
  hasMoreOlder = apiHasMore;
  return addedHeight;
}

async function loadOlder() {
  if (loading || !canLoadOlder()) return;

  const gen = fetchGeneration;
  const atListTop = viewport.scrollTop < ROW_HEIGHT * 2;
  loading = true;

  try {
    let pages = 0;
    while (oldestLoadedId && hasMoreOlder && pages < MAX_OLDER_PAGES_PER_SCROLL) {
      if (!atListTop && viewport.scrollTop >= ROW_HEIGHT * 30) break;

      const prevScroll = viewport.scrollTop;
      const p = queryParams();
      p.set("beforeId", String(oldestLoadedId));
      p.set("limit", String(PAGE_SIZE_HISTORY));
      const data = await fetchJson(`/api/logs?${p}`, abortController?.signal);
      if (gen !== fetchGeneration) break;

      const batch = decorateEntries(data.items || []);
      const addedHeight = mergeOlderFromApi(batch, Boolean(data.hasMore));
      computeLayout();
      updateSpacer();
      if (addedHeight > 0) {
        setScrollTopProgrammatic(atListTop ? 0 : prevScroll + addedHeight);
      }
      renderVisible();
      statusText.textContent = statusSuffix();
      pages++;

      if (!hasMoreOlder || batch.length === 0) break;
      if (!atListTop) break;
    }
  } catch (e) {
    if (e.name !== "AbortError") statusText.textContent = `加载更多失败: ${e.message}`;
  } finally {
    loading = false;
  }
}

function updateSpacer() {
  spacer.style.height = `${contentHeight()}px`;
}

function getOrCreateRow(index) {
  let el = rowPool[index];
  if (!el) {
    el = document.createElement("div");
    el.className = "log-row";
    el.innerHTML =
      '<span class="ts"></span><span class="lvl"></span><span class="src"></span><span class="msg"></span>';
    rowPool[index] = el;
    rowsEl.appendChild(el);
  }
  return el;
}

function fillRow(el, entry, topPx, heightPx) {
  const lvl = entry.level || "Info";
  const expanded = expandedIds.has(entry.id);
  el.className = `log-row level-${lvl}${expanded ? " expanded" : ""}`;
  el.style.transform = `translateY(${topPx}px)`;
  el.style.height = `${heightPx}px`;
  el.dataset.id = String(entry.id);
  el.querySelector(".ts").textContent = entry._time;
  el.querySelector(".lvl").textContent = lvl;
  el.querySelector(".src").textContent = entry.source || "—";
  const msgEl = el.querySelector(".msg");
  msgEl.textContent = entry.message;
  el.title = "点击查看详情并复制";
}

function formatLogDetailText(entry) {
  const lines = [
    `[${entry._time || "—"}] [${entry.level || "Info"}] [${entry.source || "—"}]`,
    entry.message ?? "",
  ];
  if (entry.tags) lines.push("", `tags: ${entry.tags}`);
  return lines.join("\n");
}

function openLogDetail(entry) {
  if (!entry || !logDetailMeta || !logDetailBody) return;
  decorateEntries([entry]);
  logDetailEntry = entry;

  const lvl = entry.level || "Info";
  logDetailMeta.innerHTML = `
    <dt>ID</dt><dd>${entry.id}</dd>
    <dt>时间</dt><dd>${entry._time ?? "—"}</dd>
    <dt>级别</dt><dd class="level-${lvl}">${lvl}</dd>
    <dt>来源</dt><dd>${escapeHtml(entry.source || "—")}</dd>
    ${entry.tags ? `<dt>标签</dt><dd>${escapeHtml(entry.tags)}</dd>` : ""}
  `;
  logDetailBody.textContent = entry.message ?? "";
  if (logDetailCopyHint) logDetailCopyHint.hidden = true;

  showLogDetailDialog();
  requestAnimationFrame(() => logDetailBody.focus());
}

function closeLogDetail() {
  if (!logDetailDialog) return;
  if (typeof logDetailDialog.close === "function" && logDetailDialog.open) {
    logDetailDialog.close();
  } else {
    logDetailDialog.removeAttribute("open");
  }
  logDetailEntry = null;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function copyLogDetail() {
  if (!logDetailEntry) return;
  const text = formatLogDetailText(logDetailEntry);
  try {
    await navigator.clipboard.writeText(text);
    logDetailCopyHint.hidden = false;
    clearTimeout(logDetailCopyHintTimer);
    logDetailCopyHintTimer = setTimeout(() => {
      logDetailCopyHint.hidden = true;
    }, 2000);
  } catch {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(logDetailBody);
    sel.removeAllRanges();
    sel.addRange(range);
    logDetailBody.focus();
    document.execCommand("copy");
  }
}

function findEndIndex(scrollTop, viewH) {
  const viewBottom = scrollTop + viewH + OVERSCAN * ROW_HEIGHT;
  let lo = 0;
  let hi = logs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rowOffsets[mid + 1] <= viewBottom) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(logs.length, lo + OVERSCAN);
}

function renderVisible() {
  const scrollTop = viewport.scrollTop;
  const viewH = viewport.clientHeight;
  const total = logs.length;

  if (total === 0) {
    rowsEl.style.transform = "translateY(0)";
    for (const el of rowPool) el.remove();
    rowPool.length = 0;
    visibleRange.textContent = "";
    return;
  }

  const start = findStartIndex(scrollTop);
  const end = Math.max(start + 1, findEndIndex(scrollTop, viewH));

  const topOffset = rowOffsets[start];
  rowsEl.style.transform = `translateY(${topOffset}px)`;

  const needed = end - start;
  while (rowPool.length > needed) {
    rowPool.pop()?.remove();
  }

  for (let i = 0; i < needed; i++) {
    const idx = start + i;
    const y = rowOffsets[idx] - topOffset;
    fillRow(getOrCreateRow(i), logs[idx], y, getRowHeight(logs[idx]));
  }

  const lastShown = logs[Math.min(end, total) - 1];
  const firstShown = logs[start];
  const tFirst = firstShown?._time ?? "—";
  const tLast = lastShown?._time ?? "—";
  visibleRange.textContent = `行 ${start + 1}–${end} / ${total} · ${tFirst} → ${tLast} · DOM ${rowPool.length}`;
}

let scrollRaf = 0;
let loadOlderScheduled = false;

viewport.addEventListener("scroll", () => {
  if (!suppressTailUncheck && tailMode.checked && !isAtBottom()) {
    tailMode.checked = false;
  }

  if (!loadOlderScheduled && viewport.scrollTop < ROW_HEIGHT * 30 && canLoadOlder()) {
    loadOlderScheduled = true;
    loadOlder().finally(() => {
      loadOlderScheduled = false;
    });
  }

  cancelAnimationFrame(scrollRaf);
  scrollRaf = requestAnimationFrame(renderVisible);
});

function onLogRowActivate(e) {
  const row = e.target.closest(".log-row");
  if (!row?.dataset.id) return;
  const entry = findLogEntryById(row.dataset.id);
  if (!entry) {
    statusText.textContent = `未找到日志 #${row.dataset.id}`;
    return;
  }
  openLogDetail(entry);
}

viewport.addEventListener("click", onLogRowActivate);

if (logDetailCloseBtn) logDetailCloseBtn.addEventListener("click", closeLogDetail);
if (logDetailCopyBtn) logDetailCopyBtn.addEventListener("click", () => void copyLogDetail());
if (logDetailDialog) {
  logDetailDialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    closeLogDetail();
  });
  logDetailDialog.addEventListener("click", (e) => {
    if (e.target === logDetailDialog) closeLogDetail();
  });
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

const reloadLiveFilters = debounce(() => onLiveFilterChange(), FILTER_DEBOUNCE_MS);
const reloadSearch = debounce(() => onSearchInput(), SEARCH_DEBOUNCE_MS);
const reloadSource = debounce(() => {
  updateDownloadButtonVisibility();
  onLiveFilterChange();
}, FILTER_DEBOUNCE_MS);

levelFilter.addEventListener("change", reloadLiveFilters);
sourceInput.addEventListener("input", reloadSource);
sourceInput.addEventListener("change", reloadSource);
downloadSourceBtn.addEventListener("click", downloadSelectedSourceLogs);
dateFrom.addEventListener("change", onDateRangeChange);
dateTo.addEventListener("change", onDateRangeChange);
searchInput.addEventListener("input", reloadSearch);
for (const radio of searchModeRadios) {
  radio.addEventListener("change", onSearchInput);
}

tailMode.addEventListener("change", () => {
  if (tailMode.checked) {
    if (hasDateRange()) loadLatest(true);
    else stickToBottom();
  }
});

refreshBtn.addEventListener("click", () => {
  if (hasDateRange()) loadLatest(true);
  else resetLiveSession();
});

clearFiltersBtn.addEventListener("click", () => {
  levelFilter.value = "";
  sourceInput.value = "";
  searchInput.value = "";
  dateFrom.value = "";
  dateTo.value = "";
  searchModeGroup.querySelector('input[value="live"]').checked = true;
  updateSearchModeVisibility();
  resetLiveSession();
  updateDownloadButtonVisibility();
});

viewport.addEventListener("keydown", (e) => {
  if (e.key === "End") {
    tailMode.checked = true;
    stickToBottom();
  } else if (e.key === "Home") {
    tailMode.checked = false;
    setScrollTopProgrammatic(0);
  }
});

loadStats();
loadSources();
updateDownloadButtonVisibility();
resetLiveSession();
window.addEventListener("beforeunload", disconnectSse);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) onPageHidden();
  else void onPageVisible();
});
setInterval(() => {
  if (document.hidden) return;
  if (!hasActiveFilters()) loadSources();
}, 15000);
setInterval(() => {
  if (document.hidden) return;
  loadStats();
}, 30000);
