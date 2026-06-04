import { createStore } from "/js/AlpineStore.js";
import { callJsonApi } from "/js/api.js";
import { store as chatsStore } from "/components/sidebar/chats/chats-store.js";
import { toastFrontendError } from "/components/notifications/notification-store.js";

const DEBOUNCE_MS = 180;

const model = {
  query: "",
  results: [],
  loading: false,
  searched: false,
  selectedChatId: null,
  selectedSnippetIndex: -1,
  focusedPanel: "results",
  _debounceTimer: null,
  _reqSeq: 0,
  _persistMarks: [],
  _persistChatId: null,
  _selectPatched: false,

  onOpen() {
    this.query = "";
    this.results = [];
    this.loading = false;
    this.searched = false;
    this.selectedChatId = null;
    // Autofocus the input shortly after the modal mounts.
    requestAnimationFrame(() => {
      const el = document.getElementById("chat-search-input");
      if (el) el.focus();
    });
  },

  cleanup() {
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    this._debounceTimer = null;
  },

  onInput() {
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    const q = this.query;
    if (!q || !q.trim()) {
      this.results = [];
      this.searched = false;
      this.loading = false;
      this.selectedChatId = null;
      return;
    }
    this.loading = true;
    this._debounceTimer = setTimeout(() => this.runSearch(q), DEBOUNCE_MS);
  },

  async runSearch(q) {
    const seq = ++this._reqSeq;
    try {
      const res = await callJsonApi("/plugins/chat_search/search_chats", {
        query: q,
      });
      // Ignore stale responses (out-of-order keystrokes).
      if (seq !== this._reqSeq) return;
      if (res?.ok) {
        this.results = res.results || [];
        this.searched = true;
        this.selectedSnippetIndex = -1;
        if (this.results.length) {
          this.selectedChatId = this.results[0].chat_id;
        } else {
          this.selectedChatId = null;
        }
      }
    } catch (e) {
      if (seq === this._reqSeq) {
        toastFrontendError("Chat search failed: " + (e?.message || e), "Chat Search");
      }
    } finally {
      if (seq === this._reqSeq) this.loading = false;
    }
  },

  select(chatId) {
    this.selectedChatId = chatId;
    this.selectedSnippetIndex = -1;
  },

  moveSelection(delta) {
    if (this.focusedPanel !== "results") return;
    const list = this.results;
    if (!list.length) return;
    let idx = list.findIndex((r) => r.chat_id === this.selectedChatId);
    if (idx === -1) {
      idx = delta > 0 ? 0 : list.length - 1;
    } else {
      idx = (idx + delta + list.length) % list.length;
    }
    this.selectedChatId = list[idx].chat_id;
    // Reset snippet focus when moving to a different chat result.
    this.selectedSnippetIndex = -1;
    this._scrollSelectedIntoView();
  },

  switchPanel(direction) {
    if (direction === "right" && this.focusedPanel === "results") {
      const r = this.selectedResult;
      if (r && r.snippets && r.snippets.length) {
        this.focusedPanel = "snippets";
        if (this.selectedSnippetIndex < 0) this.selectedSnippetIndex = 0;
        this._scrollSnippetIntoView();
      }
    } else if (direction === "left" && this.focusedPanel === "snippets") {
      this.focusedPanel = "results";
      this._scrollSelectedIntoView();
    }
  },

  onKey(ev) {
    const k = ev.key;
    if (k === "ArrowDown") {
      ev.preventDefault();
      this.focusedPanel === "results" ? this.moveSelection(1) : this.moveSnippet(1);
    } else if (k === "ArrowUp") {
      ev.preventDefault();
      this.focusedPanel === "results" ? this.moveSelection(-1) : this.moveSnippet(-1);
    } else if (k === "ArrowRight") {
      // Only hijack Right when the caret is at the end of the input, so normal
      // text editing still works while typing a query.
      const el = ev.target;
      const atEnd = !el || el.selectionStart == null || el.selectionStart === (el.value ? el.value.length : 0);
      if (atEnd) {
        ev.preventDefault();
        this.switchPanel("right");
      }
    } else if (k === "ArrowLeft") {
      // Only hijack Left when in the snippets panel; otherwise allow caret move.
      if (this.focusedPanel === "snippets") {
        ev.preventDefault();
        this.switchPanel("left");
      }
    } else if (k === "Enter") {
      ev.preventDefault();
      this.openFocused();
    }
  },

  moveSnippet(delta) {
    if (this.focusedPanel !== "snippets") return;
    const r = this.selectedResult;
    if (!r || !r.snippets || !r.snippets.length) return;
    const n = r.snippets.length;
    let idx = this.selectedSnippetIndex;
    if (idx < 0) {
      // First sideways press focuses the first (or last) snippet.
      idx = delta > 0 ? 0 : n - 1;
    } else {
      idx = (idx + delta + n) % n;
    }
    this.selectedSnippetIndex = idx;
    this._scrollSnippetIntoView();
  },

  _scrollSnippetIntoView() {
    requestAnimationFrame(() => {
      const el = document.querySelector(
        '.chat-search-snip[data-snip-index="' + this.selectedSnippetIndex + '"]'
      );
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest" });
      }
    });
  },

  _scrollSelectedIntoView() {
    requestAnimationFrame(() => {
      const el = document.querySelector(
        '.chat-search-item[data-chat-id="' + (window.CSS?.escape
          ? CSS.escape(this.selectedChatId)
          : this.selectedChatId) + '"]'
      );
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest" });
      }
    });
  },

  get selectedResult() {
    return this.results.find((r) => r.chat_id === this.selectedChatId) || null;
  },

  async openChat(chatId) {
    const id = chatId || this.selectedChatId;
    if (!id) return;
    try {
      await chatsStore.selectChat(id);
    } catch (e) {
      toastFrontendError("Could not open chat: " + (e?.message || e), "Chat Search");
      return;
    }
    if (typeof globalThis.closeModal === "function") {
      globalThis.closeModal("/plugins/chat_search/webui/chat-search-modal.html");
    }
  },

  openFocused() {
    // Enter: if a snippet is focused, jump to it; otherwise open the chat.
    const r = this.selectedResult;
    if (r && this.selectedSnippetIndex >= 0 && r.snippets && r.snippets[this.selectedSnippetIndex]) {
      const s = r.snippets[this.selectedSnippetIndex];
      return this.openChatAt(r.chat_id, s.mid, r.terms);
    }
    return this.openChat();
  },

  async openChatAt(chatId, mid, terms) {
    const id = chatId || this.selectedChatId;
    if (!id) return;
    // Fall back to the selected result's terms if none were passed.
    const matchTerms = terms || this.selectedResult?.terms || [];
    // Clear any highlight left over from a previous jump and arm the
    // chat-switch listener that clears persistent marks.
    this._clearPersistentMarks();
    this._ensureSelectPatch();
    try {
      await chatsStore.selectChat(id);
    } catch (e) {
      toastFrontendError("Could not open chat: " + (e?.message || e), "Chat Search");
      return;
    }
    this._persistChatId = id;
    if (typeof globalThis.closeModal === "function") {
      globalThis.closeModal("/plugins/chat_search/webui/chat-search-modal.html");
    }
    if (mid != null && mid !== "") {
      this._scrollToMessage(String(mid), matchTerms);
    }
  },

  _clearPersistentMarks() {
    const marks = this._persistMarks || [];
    for (const mark of marks) {
      const parent = mark.parentNode;
      if (parent) {
        parent.replaceChild(document.createTextNode(mark.textContent), mark);
        if (typeof parent.normalize === "function") parent.normalize();
      }
    }
    this._persistMarks = [];
    // Also sweep any stray marks (e.g. from a re-render) by class.
    document.querySelectorAll("mark.chat-search-inline-hl").forEach((mark) => {
      const parent = mark.parentNode;
      if (parent) {
        parent.replaceChild(document.createTextNode(mark.textContent), mark);
        if (typeof parent.normalize === "function") parent.normalize();
      }
    });
  },

  _ensureSelectPatch() {
    if (this._selectPatched) return;
    const original = chatsStore.selectChat?.bind(chatsStore);
    if (!original) return;
    const self = this;
    chatsStore.selectChat = async function (id) {
      // If switching to a different chat than the one we highlighted, clear it.
      if (self._persistChatId && id !== self._persistChatId) {
        self._clearPersistentMarks();
        self._persistChatId = null;
      }
      return original(id);
    };
    this._selectPatched = true;
  },

  _resolveMessageEl(mid) {
    // User messages and assistant responses render as `#message-<id>`.
    // Agent thoughts/actions and tool results render as `#process-step-<id>`
    // (with a `data-step-id` attribute) inside a collapsible process group.
    const safe = (window.CSS?.escape) ? CSS.escape(mid) : mid;
    return (
      document.getElementById("message-" + mid) ||
      document.getElementById("process-step-" + mid) ||
      document.querySelector('[data-step-id="' + safe + '"]') ||
      null
    );
  },

  _expandTarget(el) {
    // Make sure the target (and any collapsed parents) are open so the
    // matched content is actually visible before we scroll/highlight.
    const step = el.classList?.contains("process-step")
      ? el
      : el.closest?.(".process-step");
    if (step) step.classList.add("expanded");
    const group = el.closest?.(".process-group");
    if (group) group.classList.add("expanded");
    const collapsibleMsg = el.classList?.contains("message-collapsible")
      ? el
      : el.closest?.(".message-collapsible");
    if (collapsibleMsg) collapsibleMsg.classList.add("expanded");
  },

  _scrollToMessage(mid, terms = [], attempt = 0) {
    const el = this._resolveMessageEl(mid);
    if (!el) {
      // The chat may still be rendering its messages; retry briefly.
      if (attempt < 60) {
        setTimeout(() => this._scrollToMessage(mid, terms, attempt + 1), 100);
      }
      return;
    }

    this._expandTarget(el);
    // Highlight first so the matched words exist before we settle the scroll.
    this._highlightWithRetry(el, terms);
    // Flash the target block.
    el.classList.add("chat-search-flash");
    setTimeout(() => el.classList.remove("chat-search-flash"), 2000);
    // Re-scroll several times as the chat finishes laying out (images,
    // late-rendered messages, and expand transitions all shift offsets).
    this._settleScroll(mid, 0);
  },

  _settleScroll(mid, pass) {
    // Prefer scrolling to the actual highlighted word. scrollIntoView walks
    // every scrollable ancestor, including the inner `.message-body` that may
    // be pinned to the bottom — so this brings the keyword itself into view,
    // not just the message block.
    const target = this._firstHighlightTarget() || this._resolveMessageEl(mid);
    if (target) {
      const block = target.classList?.contains("chat-search-inline-hl")
        ? "center"
        : "center";
      target.scrollIntoView({ behavior: pass === 0 ? "auto" : "smooth", block });
      // Also nudge any inner scroll container so the keyword is not left
      // below the visible area of the message body.
      this._revealInScrollParent(target);
    }
    // A few delayed re-centers catch layout that settles after first paint.
    if (pass < 6) {
      setTimeout(() => this._settleScroll(mid, pass + 1), pass < 3 ? 120 : 350);
    }
  },

  _firstHighlightTarget() {
    const marks = this._persistMarks || [];
    for (const mark of marks) {
      if (mark && mark.isConnected) return mark;
    }
    return null;
  },

  _revealInScrollParent(el) {
    // Walk up from the element; for each scrollable ancestor, ensure the
    // element's top is within view (handles inner message-body stuck at bottom).
    let node = el.parentElement;
    while (node && node !== document.body) {
      const style = window.getComputedStyle(node);
      const oy = style.overflowY;
      const scrollable =
        (oy === "auto" || oy === "scroll") && node.scrollHeight > node.clientHeight + 1;
      if (scrollable) {
        const er = el.getBoundingClientRect();
        const nr = node.getBoundingClientRect();
        if (er.top < nr.top || er.bottom > nr.bottom) {
          // Center the element within this scroll container.
          node.scrollTop += er.top - nr.top - (node.clientHeight - el.offsetHeight) / 2;
        }
      }
      node = node.parentElement;
    }
  },

  _highlightWithRetry(el, terms, attempt = 0) {
    const created = this._highlightTermsInElement(el, terms);
    if (created > 0) return;
    // The message body text may not be populated yet; retry a few times.
    if (attempt < 20) {
      setTimeout(() => {
        const fresh = this._resolveMessageEl_fromCacheOrEl(el);
        this._highlightWithRetry(fresh || el, terms, attempt + 1);
      }, 120);
    }
  },

  _resolveMessageEl_fromCacheOrEl(el) {
    // If the element was replaced during a re-render, the original ref may be
    // detached; fall back to the live DOM by id when possible.
    if (el && el.isConnected) return el;
    if (el && el.id) return document.getElementById(el.id) || el;
    return el;
  },

  _highlightTermsInElement(el, terms) {
    const list = (terms || [])
      .filter((t) => t && String(t).length >= 2)
      .sort((a, b) => b.length - a.length);
    if (!list.length || !el) return;

    // Limit highlighting to the message body so we never touch headers/controls.
    const body = el.querySelector(".message-body") || el;
    const pattern = list.map((t) => this._escapeRegex(String(t))).join("|");
    let re;
    try {
      re = new RegExp("(" + pattern + ")", "gi");
    } catch (_e) {
      return;
    }

    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const p = node.parentNode;
        if (!p) return NodeFilter.FILTER_REJECT;
        const tag = p.nodeName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "MARK") return NodeFilter.FILTER_REJECT;
        if (p.classList && p.classList.contains("chat-search-inline-hl")) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const textNodes = [];
    let node;
    while ((node = walker.nextNode())) textNodes.push(node);

    const created = [];
    for (const tn of textNodes) {
      const text = tn.nodeValue;
      re.lastIndex = 0;
      if (!re.test(text)) continue;
      re.lastIndex = 0;

      const frag = document.createDocumentFragment();
      let last = 0;
      let m;
      while ((m = re.exec(text)) !== null) {
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const mark = document.createElement("mark");
        mark.className = "chat-search-inline-hl";
        mark.textContent = m[0];
        frag.appendChild(mark);
        created.push(mark);
        last = m.index + m[0].length;
        if (m.index === re.lastIndex) re.lastIndex++; // guard against zero-length matches
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      tn.parentNode.replaceChild(frag, tn);
    }

    // Keep the marks in place until the user switches chats. Track them so we
    // can remove them cleanly later (see _clearPersistentMarks).
    if (created.length) {
      this._persistMarks = (this._persistMarks || []).concat(created);
    }
    return created.length;
  },

  // ── highlight helpers (safe: escape then wrap terms) ──────────────
  _escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  },

  _escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  },

  highlight(text, terms) {
    let html = this._escapeHtml(text);
    const list = (terms || [])
      .filter((t) => t && t.length >= 2)
      .sort((a, b) => b.length - a.length);
    for (const term of list) {
      const re = new RegExp("(" + this._escapeRegex(this._escapeHtml(term)) + ")", "gi");
      html = html.replace(re, '<mark class="chat-search-hl">$1</mark>');
    }
    return html;
  },

  formatDate(isoString) {
    if (!isoString) return "";
    try {
      const d = new Date(isoString);
      return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    } catch (e) {
      return "";
    }
  },
};

export const store = createStore("chatSearch", model);
