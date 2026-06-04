"""Keyword / phrase search across all stored chats.

Reads every chat's persisted log, extracts clean per-message text segments,
and matches the query in three tiers:
  1. exact phrase (case-insensitive substring)
  2. all query words present in a segment
  3. similar phrasing (fuzzy word matching for typos / close words)

Returns chats with highlighted snippets, ranked by relevance.
"""

import json
import os
import re
import difflib
import threading

from helpers import files

CHATS_FOLDER = "usr/chats"
CHAT_FILE_NAME = "chat.json"

# Tunables (no user-facing filters for now)
_MAX_RESULT_CHATS = 60
_MAX_SNIPPETS_PER_CHAT = 4
_SNIPPET_RADIUS = 110
_FUZZY_WORD_CUTOFF = 0.82
_SIMILAR_MIN_RATIO = 0.6

# Lightweight per-file cache keyed by mtime so repeated keystrokes are fast.
_cache_lock = threading.Lock()
_segment_cache: dict[str, tuple[float, dict]] = {}


# ── word / text helpers ────────────────────────────────────────────

def _words(text: str) -> list[str]:
    return re.findall(r"\w+", text.lower())


def _query_words(q_lower: str) -> list[str]:
    return [w for w in _words(q_lower) if len(w) >= 2]


def _make_snippet(text: str, start: int, end: int, radius: int = _SNIPPET_RADIUS) -> str:
    s = max(0, start - radius)
    e = min(len(text), end + radius)
    snippet = re.sub(r"\s+", " ", text[s:e]).strip()
    prefix = "\u2026 " if s > 0 else ""
    suffix = " \u2026" if e < len(text) else ""
    return f"{prefix}{snippet}{suffix}"


# ── per-chat segment extraction ────────────────────────────────────

def _entry_segments(log_item: dict) -> list[tuple[str, str]]:
    """Return [(role_label, display_text)] for one log entry."""
    t = (log_item.get("type") or "").strip()
    kvps = log_item.get("kvps") or {}
    content = (log_item.get("content") or "").strip()
    heading = (log_item.get("heading") or "").strip()
    segs: list[tuple[str, str]] = []

    if t == "user":
        if content:
            segs.append(("You", content))
    elif t == "response":
        if content:
            segs.append(("Assistant", content))
    elif t == "agent":
        thoughts = kvps.get("thoughts")
        if isinstance(thoughts, list) and thoughts:
            segs.append(("Thoughts", " ".join(str(x) for x in thoughts)))
        headline = kvps.get("headline")
        if headline:
            segs.append(("Action", str(headline)))
    elif t == "tool":
        result = kvps.get("result")
        if isinstance(result, str) and result.strip():
            segs.append(("Tool result", result.strip()))
    elif t == "util":
        if heading:
            segs.append(("Note", heading))
    else:
        if content:
            segs.append((t.capitalize() or "Message", content))

    return segs


def _build_chat_doc(chat_id: str, data: dict) -> dict:
    log = data.get("log") or {}
    logs = log.get("logs") or []
    segments = []  # list of {no, mid, role, text}
    for item in logs:
        if not isinstance(item, dict):
            continue
        no = item.get("no", 0)
        # The frontend renders each message as `#message-<id>`, where id is the
        # log entry's uuid when present, otherwise the string form of `no`.
        mid = item.get("id") or str(no)
        for role, text in _entry_segments(item):
            if text:
                segments.append({"no": no, "mid": mid, "role": role, "text": text})
    return {
        "id": chat_id,
        "name": data.get("name") or "Untitled chat",
        "last_message": data.get("last_message") or data.get("created_at") or "",
        "type": data.get("type") or "user",
        "segments": segments,
    }


def _load_chat_doc(chat_id: str) -> dict | None:
    path = files.get_abs_path(CHATS_FOLDER, chat_id, CHAT_FILE_NAME)
    if not os.path.exists(path):
        return None
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        return None

    with _cache_lock:
        cached = _segment_cache.get(chat_id)
        if cached and cached[0] == mtime:
            return cached[1]

    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (json.JSONDecodeError, OSError):
        return None

    doc = _build_chat_doc(chat_id, data)
    with _cache_lock:
        _segment_cache[chat_id] = (mtime, doc)
    return doc


def _list_chat_ids() -> list[str]:
    base = files.get_abs_path(CHATS_FOLDER)
    if not os.path.isdir(base):
        return []
    ids = []
    for name in os.listdir(base):
        if name.startswith("."):
            continue
        if os.path.isfile(os.path.join(base, name, CHAT_FILE_NAME)):
            ids.append(name)
    return ids


# ── matching ───────────────────────────────────────────────────────

def _match_segment(text: str, q_lower: str, q_words: list[str]):
    """Return (score, snippet, terms) for the best match in a segment, or None."""
    low = text.lower()

    # Tier 1: exact phrase
    idx = low.find(q_lower)
    if idx != -1:
        snippet = _make_snippet(text, idx, idx + len(q_lower))
        return 100, snippet, [q_lower]

    if not q_words:
        return None

    text_words = set(_words(text))

    # Tier 2: all words present
    if all(w in text_words for w in q_words):
        positions = [low.find(w) for w in q_words if low.find(w) != -1]
        start = min(positions) if positions else 0
        snippet = _make_snippet(text, start, start + len(q_words[0]))
        return 75, snippet, list(q_words)

    # Tier 3: similar phrasing (typos / close words)
    matched_terms = []
    hits = 0
    for w in q_words:
        if w in text_words:
            hits += 1
            matched_terms.append(w)
        else:
            close = difflib.get_close_matches(w, list(text_words), n=1, cutoff=_FUZZY_WORD_CUTOFF)
            if close:
                hits += 1
                matched_terms.append(close[0])
    ratio = hits / len(q_words)
    if ratio >= _SIMILAR_MIN_RATIO and matched_terms:
        anchor = matched_terms[0]
        pos = low.find(anchor)
        if pos == -1:
            pos = 0
        snippet = _make_snippet(text, pos, pos + len(anchor))
        return int(30 + 30 * ratio), snippet, matched_terms

    return None


def _dedupe_terms(terms: list[str]) -> list[str]:
    seen = set()
    out = []
    for t in terms:
        tl = t.lower()
        if tl and tl not in seen:
            seen.add(tl)
            out.append(t)
    return out


def search_chats(query: str) -> list[dict]:
    """Search every chat for `query`. Returns ranked chat results with snippets."""
    query = (query or "").strip()
    if not query:
        return []

    q_lower = query.lower()
    q_words = _query_words(q_lower)

    results = []
    for chat_id in _list_chat_ids():
        doc = _load_chat_doc(chat_id)
        if not doc:
            continue

        snippets = []
        best_score = 0
        all_terms: list[str] = []

        # Title match (boosted)
        title_match = _match_segment(doc["name"], q_lower, q_words)
        title_hit = False
        if title_match:
            score, _snippet, terms = title_match
            title_hit = True
            best_score = max(best_score, score + 15)
            all_terms.extend(terms)

        for seg in doc["segments"]:
            m = _match_segment(seg["text"], q_lower, q_words)
            if not m:
                continue
            score, snippet, terms = m
            best_score = max(best_score, score)
            all_terms.extend(terms)
            snippets.append({
                "no": seg["no"],
                "mid": seg.get("mid", str(seg["no"])),
                "role": seg["role"],
                "text": snippet,
                "score": score,
            })

        if not snippets and not title_hit:
            continue

        snippets.sort(key=lambda s: s["score"], reverse=True)
        match_count = len(snippets)
        # Small bonus for multiple matching messages.
        final_score = best_score + min(match_count, 5)

        results.append({
            "chat_id": doc["id"],
            "chat_name": doc["name"],
            "type": doc["type"],
            "last_message": doc["last_message"],
            "score": final_score,
            "match_count": match_count,
            "title_hit": title_hit,
            "terms": _dedupe_terms(all_terms),
            "snippets": snippets[:_MAX_SNIPPETS_PER_CHAT],
        })

    results.sort(key=lambda r: (r["score"], r["last_message"]), reverse=True)
    return results[:_MAX_RESULT_CHATS]
