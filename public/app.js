const state = {
  token: localStorage.getItem("privchat_token") || "",
  user: null,
  isAdmin: false,
  conversations: [],
  contacts: [],
  incoming: [],
  searchUsers: [],
  activeConversationId: null,
  peer: null,
  messages: [],
  hasMore: false,
  replyTo: null,
  ws: null,
  typingTimer: null,
  mode: "chats", // chats | contacts | search
  unreadTotal: 0,
  unreadByConv: {},
  unreadTimer: null,
  inbox: null,
  inboxRetry: null,
  crypto: { data: null, error: null, loading: false, timer: null },
};

const BASE_TITLE = "PrivChat";
const UNREAD_POLL_MS = 20000;

const $ = (id) => document.getElementById(id);

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (opts.body && !(opts.body instanceof FormData)) {
    headers["content-type"] = "application/json";
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function showAuth(err = "") {
  $("auth").classList.remove("hidden");
  $("shell").classList.add("hidden");
  $("auth-error").textContent = err;
}

function showApp() {
  $("auth").classList.add("hidden");
  $("shell").classList.remove("hidden");
  $("me-name").textContent = displayName(state.user);
  setAvatar($("me-avatar"), state.user);
  startUnreadPolling();
  $("admin-btn").classList.toggle("hidden", !state.isAdmin);
}

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MB`;
  return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function displayName(user) {
  return user?.nickname || user?.username || "";
}

function initials(name) {
  return (name || "?").slice(0, 2);
}

function avatarInner(user) {
  const url = user?.avatarUrl;
  const img = url
    ? `<img src="${escapeHtml(url)}" alt="" onerror="this.remove()" />`
    : "";
  return `${escapeHtml(initials(displayName(user)))}${img}`;
}

function avatarHtml(user, extraClass = "") {
  return `<div class="avatar ${extraClass}">${avatarInner(user)}</div>`;
}

function setAvatar(el, user) {
  el.innerHTML = avatarInner(user);
}

function isViewing() {
  return !document.hidden;
}

// Favicon / title unread indicator
const faviconLink = document.querySelector('link[rel="icon"]');
const FAVICON_DEFAULT_HREF = faviconLink?.getAttribute("href") || "/favicon.svg";
const FAVICON_DEFAULT_TYPE = faviconLink?.getAttribute("type") || "image/svg+xml";
let faviconBase = null;
let faviconBaseLoading = null;

function loadFaviconBase() {
  if (faviconBase) return Promise.resolve(faviconBase);
  if (!faviconBaseLoading) {
    faviconBaseLoading = new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        faviconBase = img;
        resolve(img);
      };
      img.onerror = () => resolve(null);
      img.src = FAVICON_DEFAULT_HREF;
    });
  }
  return faviconBaseLoading;
}

async function renderFavicon(unread) {
  if (!faviconLink) return;
  if (unread <= 0) {
    faviconLink.setAttribute("type", FAVICON_DEFAULT_TYPE);
    faviconLink.setAttribute("href", FAVICON_DEFAULT_HREF);
    return;
  }
  const base = await loadFaviconBase();
  if (state.unreadTotal <= 0) return;
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (base) ctx.drawImage(base, 0, 0, size, size);
  ctx.beginPath();
  ctx.arc(size - 18, 18, 17, 0, Math.PI * 2);
  ctx.fillStyle = "#ef4444";
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  faviconLink.setAttribute("type", "image/png");
  faviconLink.setAttribute("href", canvas.toDataURL("image/png"));
}

function applyUnread(total, byConv) {
  state.unreadTotal = total;
  state.unreadByConv = byConv;
  document.title = total > 0 ? `(${total > 99 ? "99+" : total}) ${BASE_TITLE}` : BASE_TITLE;
  renderFavicon(total);
}

function applyUnreadFromConversations() {
  const byConv = {};
  let total = 0;
  for (const c of state.conversations) {
    const n = c.unreadCount || 0;
    if (n > 0) byConv[c.id] = n;
    total += n;
  }
  applyUnread(total, byConv);
}

async function pollUnread() {
  if (!state.token || !state.user) return;
  try {
    const data = await api("/api/unread");
    const changed =
      data.total !== state.unreadTotal ||
      JSON.stringify(data.conversations) !== JSON.stringify(state.unreadByConv);
    applyUnread(data.total, data.conversations || {});
    if (changed && state.mode === "chats") refreshSidebar().catch(() => {});
  } catch {
    /* ignore */
  }
}

function connectInbox() {
  if (!state.token || !state.user) return;
  if (state.inbox && state.inbox.readyState <= 1) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(
    `${proto}://${location.host}/ws?inbox=1&token=${encodeURIComponent(state.token)}`,
  );
  state.inbox = ws;
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === "inbox") pollUnread();
  };
  ws.onclose = () => {
    if (state.inbox !== ws) return;
    state.inbox = null;
    if (state.token && state.user) {
      clearTimeout(state.inboxRetry);
      state.inboxRetry = setTimeout(connectInbox, 3000);
    }
  };
}

function disconnectInbox() {
  clearTimeout(state.inboxRetry);
  const ws = state.inbox;
  state.inbox = null;
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
}

function startUnreadPolling() {
  clearInterval(state.unreadTimer);
  state.unreadTimer = setInterval(pollUnread, UNREAD_POLL_MS);
  connectInbox();
}

function stopUnreadPolling() {
  clearInterval(state.unreadTimer);
  state.unreadTimer = null;
  disconnectInbox();
  applyUnread(0, {});
}

async function markActiveConversationRead() {
  if (!state.activeConversationId || !isViewing()) return;
  try {
    await api(`/api/conversations/${state.activeConversationId}/read`, { method: "POST" });
  } catch {
    /* ignore */
  }
  await refreshSidebar().catch(() => {});
}

function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function receiptIcon(msg) {
  if (msg.senderId !== state.user.id) return "";
  const peerId = state.peer?.id;
  const r = (msg.receipts || []).find((x) => x.userId === peerId);
  if (!r) return "✓";
  if (r.status === "read") return "✓✓";
  return "✓✓";
}

function receiptClass(msg) {
  const peerId = state.peer?.id;
  const r = (msg.receipts || []).find((x) => x.userId === peerId);
  return r?.status === "read" ? "read" : "";
}

async function bootstrap() {
  if (!state.token) {
    showAuth();
    return;
  }
  try {
    const me = await api("/api/auth/me");
    state.user = me.user;
    state.isAdmin = !!me.isAdmin;
    showApp();
    await refreshSidebar();
  } catch {
    state.token = "";
    state.isAdmin = false;
    localStorage.removeItem("privchat_token");
    showAuth();
  }
}

async function refreshSidebar() {
  const [conv, contacts] = await Promise.all([
    api("/api/conversations"),
    api("/api/contacts"),
  ]);
  state.conversations = conv.conversations || [];
  state.contacts = contacts.contacts || [];
  state.incoming = contacts.incoming || [];
  const active = state.activeConversationId;
  const activeConv = active && state.conversations.find((x) => x.id === active);
  if (activeConv?.peer) {
    state.peer = activeConv.peer;
    $("peer-name").textContent = displayName(state.peer) || "Chat";
    setAvatar($("peer-avatar"), state.peer);
  }
  if (active && isViewing()) {
    const c = state.conversations.find((x) => x.id === active);
    if (c) c.unreadCount = 0;
  }
  applyUnreadFromConversations();
  renderSidebar();
}

const CRYPTO_REFRESH_MS = 60 * 60 * 1000;

function fmtUsd(n) {
  if (n == null) return "–";
  const abs = Math.abs(n);
  const digits = abs >= 1000 ? 0 : abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: abs >= 1 && abs < 1000 ? 2 : 0,
    maximumFractionDigits: digits,
  }).format(n);
}

function fmtIndexLevel(n) {
  if (n == null) return "–";
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: n >= 1000 ? 2 : 2,
    minimumFractionDigits: 2,
  }).format(n);
}

function fmtCompactUsd(n) {
  if (n == null) return "–";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    notation: "compact",
    maximumFractionDigits: 2,
  }).format(n);
}

function renderCrypto(list) {
  const c = state.crypto;
  if (!c.data && c.loading) {
    list.innerHTML = `<div class="crypto-note">Loading market data…</div>`;
    return;
  }
  if (!c.data) {
    list.innerHTML = `<div class="crypto-note err">${escapeHtml(c.error || "Market data unavailable")}</div>`;
    return;
  }

  const indexes = c.data.indexes || [];
  const indexRows = indexes
    .map((idx) => {
      const ch = idx.changePct;
      const cls = ch == null ? "" : ch >= 0 ? "up" : "down";
      const chTxt = ch == null ? "–" : `${ch >= 0 ? "+" : ""}${ch.toFixed(2)}%`;
      const cur = idx.currency ? ` · ${escapeHtml(idx.currency)}` : "";
      return `
        <div class="crypto-row index-row">
          <div class="crypto-rank">◆</div>
          <div class="crypto-icon index-badge">${escapeHtml((idx.symbol || "?").slice(0, 3))}</div>
          <div class="crypto-meta">
            <div class="crypto-name">${escapeHtml(idx.name)}</div>
            <div class="crypto-sub">${escapeHtml(idx.symbol)}${cur}</div>
          </div>
          <div class="crypto-price">
            <div class="crypto-usd">${fmtIndexLevel(idx.level)}</div>
            <div class="crypto-change ${cls}">${chTxt}</div>
          </div>
        </div>`;
    })
    .join("");
  const indexSection = indexes.length
    ? `<div class="section-title">Indexes</div>${indexRows}`
    : c.data.indexesError
      ? `<div class="section-title">Indexes</div><div class="crypto-note err">${escapeHtml(c.data.indexesError)}</div>`
      : "";

  const rows = (c.data.coins || [])
    .map((coin) => {
      const ch = coin.change24hPct;
      const cls = ch == null ? "" : ch >= 0 ? "up" : "down";
      const chTxt = ch == null ? "–" : `${ch >= 0 ? "+" : ""}${ch.toFixed(2)}%`;
      const img = coin.image
        ? `<img src="${escapeHtml(coin.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" />`
        : "";
      return `
        <div class="crypto-row">
          <div class="crypto-rank">${coin.rank}</div>
          <div class="crypto-icon">${img}</div>
          <div class="crypto-meta">
            <div class="crypto-name">${escapeHtml(coin.name)}</div>
            <div class="crypto-sub">${escapeHtml(coin.symbol)} · MCap ${fmtCompactUsd(coin.marketCapUsd)}</div>
          </div>
          <div class="crypto-price">
            <div class="crypto-usd">${fmtUsd(coin.priceUsd)}</div>
            <div class="crypto-change ${cls}">${chTxt}</div>
          </div>
        </div>`;
    })
    .join("");
  const at = new Date(c.data.fetchedAt);
  const sameDay = at.toDateString() === new Date().toDateString();
  const when =
    (sameDay ? "" : at.toLocaleDateString([], { month: "short", day: "numeric" }) + " ") +
    at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const mins = Math.max(0, Math.round((Date.now() - c.data.fetchedAt) / 60000));
  const interval = c.data.refreshIntervalMinutes || 60;
  const idxSrc = c.data.indexesSource ? ` · indexes: ${escapeHtml(c.data.indexesSource)}` : "";
  const warn = c.error
    ? `<div class="crypto-note err">${escapeHtml(c.error)}</div>`
    : c.data.stale
      ? `<div class="crypto-note err">Feed looks delayed (expected every ~${interval} min). Showing last good data.</div>`
      : "";
  list.innerHTML = `
    ${indexSection}
    <div class="section-title">Crypto (USD)</div>
    ${rows}
    <div class="crypto-note">Last updated <b>${when}</b> (${mins} min ago) · refreshes every ~${interval} min · crypto: ${escapeHtml(c.data.source || "—")}${idxSrc}, served by PrivChat</div>
    ${warn}`;
}

async function loadCrypto() {
  const c = state.crypto;
  if (c.loading) return;
  c.loading = true;
  if (state.mode === "crypto") renderSidebar();
  try {
    c.data = await api("/api/crypto/top");
    c.error = null;
  } catch (err) {
    c.error = err.message;
  } finally {
    c.loading = false;
    if (state.mode === "crypto") renderSidebar();
  }
}

function setSidebarMode(mode) {
  state.mode = mode;
  clearInterval(state.crypto.timer);
  state.crypto.timer = null;
  $("crypto-btn").classList.toggle("active", mode === "crypto");
  if (mode === "crypto") {
    loadCrypto();
    state.crypto.timer = setInterval(loadCrypto, CRYPTO_REFRESH_MS);
  }
}

function renderSidebar() {
  const list = $("sidebar-list");
  list.innerHTML = "";

  if (state.mode === "crypto") {
    renderCrypto(list);
    return;
  }

  if (state.mode === "search") {
    list.insertAdjacentHTML("beforeend", `<div class="section-title">Users</div>`);
    for (const u of state.searchUsers) {
      const el = document.createElement("div");
      el.className = "list-item";
      el.innerHTML = `
        ${avatarHtml(u)}
        <div class="meta">
          <div class="name">${escapeHtml(displayName(u))}</div>
          <div class="preview">@${escapeHtml(u.username)} · ${u.relation || "not contacted"}</div>
        </div>
        <button class="small-btn" data-add="${u.id}">Add</button>`;
      el.querySelector("[data-add]")?.addEventListener("click", async (e) => {
        e.stopPropagation();
        await api("/api/contacts/request", { method: "POST", body: { userId: u.id } });
        await refreshSidebar();
        setSidebarMode("contacts");
        renderSidebar();
      });
      list.appendChild(el);
    }
    return;
  }

  if (state.mode === "contacts") {
    if (state.incoming.length) {
      list.insertAdjacentHTML("beforeend", `<div class="section-title">Incoming</div>`);
      for (const c of state.incoming) {
        const el = document.createElement("div");
        el.className = "list-item";
        el.innerHTML = `
          ${avatarHtml(c.user)}
          <div class="meta">
            <div class="name">${escapeHtml(displayName(c.user))}</div>
            <div class="preview">wants to connect</div>
          </div>
          <button class="small-btn" data-accept="${c.user.id}">Accept</button>`;
        el.querySelector("[data-accept]")?.addEventListener("click", async (e) => {
          e.stopPropagation();
          const res = await api("/api/contacts/accept", {
            method: "POST",
            body: { userId: c.user.id },
          });
          await refreshSidebar();
          if (res.conversationId) openConversation(res.conversationId, c.user);
        });
        list.appendChild(el);
      }
    }
    list.insertAdjacentHTML("beforeend", `<div class="section-title">Contacts</div>`);
    for (const c of state.contacts) {
      const el = document.createElement("div");
      el.className = "list-item";
      el.innerHTML = `
        ${avatarHtml(c.user)}
        <div class="meta">
          <div class="name">${escapeHtml(displayName(c.user))}</div>
          <div class="preview">${c.status}</div>
        </div>`;
      if (c.status === "accepted") {
        el.addEventListener("click", async () => {
          const res = await api("/api/conversations", {
            method: "POST",
            body: { userId: c.user.id },
          });
          await refreshSidebar();
          openConversation(res.conversationId, c.user);
        });
      }
      list.appendChild(el);
    }
    return;
  }

  list.insertAdjacentHTML("beforeend", `<div class="section-title">Chats</div>`);
  for (const c of state.conversations) {
    const el = document.createElement("div");
    const unread = c.unreadCount || 0;
    el.className =
      "list-item" +
      (c.id === state.activeConversationId ? " active" : "") +
      (unread > 0 ? " unread" : "");
    const preview = c.lastMessage?.deletedForEveryone
      ? "Message deleted"
      : c.lastMessage?.body || (c.lastMessage?.media?.length ? "📷 Photo" : "No messages yet");
    el.innerHTML = `
      ${avatarHtml(c.peer)}
      <div class="meta">
        <div class="name">${escapeHtml(displayName(c.peer) || "Unknown")}</div>
        <div class="preview">${escapeHtml(preview)}</div>
      </div>
      ${unread > 0 ? `<span class="unread-badge">${unread > 99 ? "99+" : unread}</span>` : ""}`;
    el.addEventListener("click", () => openConversation(c.id, c.peer));
    list.appendChild(el);
  }
}

async function openConversation(conversationId, peer) {
  state.activeConversationId = conversationId;
  state.peer = peer;
  state.replyTo = null;
  $("shell").classList.add("chat-open");
  $("chat-empty").classList.add("hidden");
  $("chat-active").classList.remove("hidden");
  $("peer-name").textContent = displayName(peer) || "Chat";
  setAvatar($("peer-avatar"), peer);
  $("reply-bar").classList.add("hidden");
  $("peer-status").textContent = "";
  renderSidebar();

  const data = await api(
    `/api/conversations/${conversationId}/messages?limit=40`,
  );
  state.messages = data.messages || [];
  state.hasMore = !!data.hasMore;
  renderMessages();
  connectWs(conversationId);

  await markActiveConversationRead();
  $("composer-input").focus();
}

function connectWs(conversationId) {
  if (state.ws) {
    try {
      state.ws.close();
    } catch {
      /* ignore */
    }
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(
    `${proto}://${location.host}/ws?conversationId=${encodeURIComponent(conversationId)}&token=${encodeURIComponent(state.token)}`,
  );
  state.ws = ws;

  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleWs(msg);
  };
  ws.onclose = () => {
    if (state.activeConversationId === conversationId) {
      setTimeout(() => {
        if (state.activeConversationId === conversationId) connectWs(conversationId);
      }, 1500);
    }
  };
}

function handleWs(ev) {
  if (ev.type === "typing") {
    if (ev.userId !== state.user.id) {
      $("peer-status").textContent = ev.isTyping ? "typing…" : "";
    }
    return;
  }
  if (ev.type === "message") {
    upsertMessage(ev.message);
    if (ev.message.senderId !== state.user.id && isViewing()) {
      state.ws?.send(
        JSON.stringify({ type: "mark_read", messageIds: [ev.message.id] }),
      );
    }
    refreshSidebar().catch(() => {});
    return;
  }
  if (ev.type === "message_edited") {
    upsertMessage(ev.message);
    return;
  }
  if (ev.type === "message_deleted") {
    if (ev.forEveryone) {
      const m = state.messages.find((x) => x.id === ev.messageId);
      if (m) {
        m.deletedForEveryone = true;
        m.body = null;
        renderMessages(false);
      }
    } else if (!ev.userId || ev.userId === state.user.id) {
      state.messages = state.messages.filter((x) => x.id !== ev.messageId);
      renderMessages(false);
    }
    return;
  }
  if (ev.type === "reaction") {
    const m = state.messages.find((x) => x.id === ev.messageId);
    if (!m) return;
    m.reactions = m.reactions || [];
    if (ev.removed) {
      m.reactions = m.reactions.filter(
        (r) => !(r.userId === ev.userId && r.emoji === ev.emoji),
      );
    } else if (!m.reactions.some((r) => r.userId === ev.userId && r.emoji === ev.emoji)) {
      m.reactions.push({ userId: ev.userId, emoji: ev.emoji });
    }
    renderMessages(false);
    return;
  }
  if (ev.type === "receipt") {
    const m = state.messages.find((x) => x.id === ev.messageId);
    if (!m) return;
    m.receipts = m.receipts || [];
    const existing = m.receipts.find((r) => r.userId === ev.userId);
    if (existing) {
      existing.status = ev.status;
      existing.updatedAt = ev.updatedAt;
    } else {
      m.receipts.push({
        userId: ev.userId,
        status: ev.status,
        updatedAt: ev.updatedAt,
      });
    }
    renderMessages(false);
  }
}

function upsertMessage(message) {
  const idx = state.messages.findIndex((m) => m.id === message.id);
  if (idx >= 0) state.messages[idx] = message;
  else state.messages.push(message);
  renderMessages();
}

function renderMessages(scrollBottom = true) {
  const box = $("messages");
  const loadMore = $("load-more");
  box.innerHTML = "";
  box.appendChild(loadMore);
  loadMore.classList.toggle("hidden", !state.hasMore);

  for (const m of state.messages) {
    const mine = m.senderId === state.user.id;
    const row = document.createElement("div");
    row.className = "msg-row" + (mine ? " mine" : "");
    const sender = mine ? state.user : state.peer;
    row.insertAdjacentHTML("beforeend", avatarHtml(sender, "avatar-xs"));
    const el = document.createElement("div");
    el.className = "bubble" + (mine ? " mine" : "");
    el.dataset.id = m.id;

    let replyHtml = "";
    if (m.replyToId) {
      const parent = state.messages.find((x) => x.id === m.replyToId);
      replyHtml = `<div class="reply">${escapeHtml(parent?.body || "Reply")}</div>`;
    }

    let mediaHtml = "";
    for (const media of m.deletedForEveryone ? [] : m.media || []) {
      mediaHtml += `<img class="attach" src="${media.url}" alt="image" loading="lazy" />`;
    }

    const body = m.deletedForEveryone
      ? `<div class="body deleted">This message was deleted</div>`
      : `<div class="body">${escapeHtml(m.body || "")}</div>`;

    const reactions = reactionChips(m);

    el.innerHTML = `
      ${replyHtml}
      ${mediaHtml}
      ${body}
      <div class="reactions">${reactions}</div>
      <div class="foot">
        <span>${m.editedAt ? "edited " : ""}${fmtTime(m.createdAt)}</span>
        <span class="${receiptClass(m)}">${receiptIcon(m)}</span>
      </div>`;

    el.querySelectorAll("[data-emoji]").forEach((chip) => {
      chip.addEventListener("click", () => toggleReaction(m, chip.dataset.emoji));
    });

    if (!m.deletedForEveryone) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "msg-more";
      more.title = "React or more actions";
      more.setAttribute("aria-label", "Message actions");
      more.setAttribute("aria-haspopup", "menu");
      more.innerHTML = "&#8964;";
      more.addEventListener("click", (e) => {
        e.stopPropagation();
        showMessageMenu(more, m);
      });
      row.append(el, more);
      box.appendChild(row);
      continue;
    }
    row.appendChild(el);
    box.appendChild(row);
  }

  if (scrollBottom) box.scrollTop = box.scrollHeight;
}

const EMOJI_CHOICES = [
  "👍", "❤️", "😂", "😮", "😢", "🙏",
  "🔥", "🎉", "👏", "😍", "🤔", "😡",
  "👎", "💯", "🙌", "😅", "🤝", "✅",
];

function myReactions(m) {
  return new Set(
    (m.reactions || []).filter((r) => r.userId === state.user.id).map((r) => r.emoji),
  );
}

function reactionChips(m) {
  const groups = new Map();
  for (const r of m.reactions || []) {
    const g = groups.get(r.emoji) || { count: 0, mine: false };
    g.count++;
    if (r.userId === state.user.id) g.mine = true;
    groups.set(r.emoji, g);
  }
  return [...groups.entries()]
    .map(
      ([emoji, g]) =>
        `<button type="button" class="reaction-chip${g.mine ? " mine" : ""}" data-emoji="${emoji}" title="${g.mine ? "Click to remove your reaction" : "Click to react"}">${emoji}${g.count > 1 ? ` <small>${g.count}</small>` : ""}</button>`,
    )
    .join("");
}

function closeMenu() {
  $("menu").classList.add("hidden");
}

function showMessageMenu(anchor, m) {
  const menu = $("menu");
  menu.innerHTML = "";
  menu.classList.remove("hidden");

  const mine = myReactions(m);
  const picker = document.createElement("div");
  picker.className = "emoji-picker";
  for (const emoji of EMOJI_CHOICES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "emoji-btn" + (mine.has(emoji) ? " active" : "");
    b.textContent = emoji;
    b.title = mine.has(emoji) ? "Remove reaction" : "React";
    b.addEventListener("click", () => {
      closeMenu();
      toggleReaction(m, emoji);
    });
    picker.appendChild(b);
  }
  menu.appendChild(picker);

  const items = [["Reply", () => setReply(m)]];
  if (m.senderId === state.user.id) {
    items.push(["Edit", () => editMessage(m)]);
    items.push(["Delete", () => deleteMessage(m.id)]);
  }
  for (const [label, fn] of items) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "menu-item" + (label === "Delete" ? " danger" : "");
    b.textContent = label;
    b.addEventListener("click", () => {
      closeMenu();
      fn();
    });
    menu.appendChild(b);
  }

  const rect = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let left = rect.left + rect.width / 2 - mw / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - mw - 8));
  let top = rect.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 6);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function setReply(m) {
  state.replyTo = m;
  $("reply-bar").classList.remove("hidden");
  $("reply-preview").textContent = `Replying to: ${(m.body || "message").slice(0, 80)}`;
  $("composer-input").focus();
}

async function toggleReaction(m, emoji) {
  const remove = myReactions(m).has(emoji);
  m.reactions = m.reactions || [];
  if (remove) {
    m.reactions = m.reactions.filter(
      (r) => !(r.userId === state.user.id && r.emoji === emoji),
    );
  } else {
    m.reactions.push({ userId: state.user.id, emoji });
  }
  renderMessages(false);
  try {
    await api(`/api/messages/${m.id}/reactions`, {
      method: "POST",
      body: remove ? { emoji, remove: true } : { emoji },
    });
  } catch (err) {
    alert(err.message);
    const data = await api(
      `/api/conversations/${state.activeConversationId}/messages?limit=40`,
    ).catch(() => null);
    if (data) {
      state.messages = data.messages || [];
      renderMessages(false);
    }
  }
}

async function editMessage(m) {
  const body = prompt("Edit message", m.body || "");
  if (body == null) return;
  await api(`/api/messages/${m.id}`, { method: "PATCH", body: { body } });
}

async function deleteMessage(id) {
  const m = state.messages.find((x) => x.id === id);
  if (!m || m.senderId !== state.user.id) return;
  if (!confirm("Delete this message for everyone?")) return;
  try {
    await api(`/api/messages/${id}`, { method: "DELETE" });
  } catch (err) {
    alert(err.message);
  }
}

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Auth UI
let authMode = "login";
$("tab-login").addEventListener("click", () => {
  authMode = "login";
  $("tab-login").classList.add("active");
  $("tab-register").classList.remove("active");
  $("email-field").hidden = true;
  $("auth-submit").textContent = "Login";
});
$("tab-register").addEventListener("click", () => {
  authMode = "register";
  $("tab-register").classList.add("active");
  $("tab-login").classList.remove("active");
  $("email-field").hidden = false;
  $("auth-submit").textContent = "Register";
});

$("auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("auth-error").textContent = "";
  const username = $("username").value.trim();
  const password = $("password").value;
  const email = $("email").value.trim();
  const deviceName = navigator.userAgent.slice(0, 80);
  try {
    const path = authMode === "login" ? "/api/auth/login" : "/api/auth/register";
    const body =
      authMode === "login"
        ? { username, password, deviceName }
        : { username, password, email: email || undefined, deviceName };
    const data = await api(path, { method: "POST", body });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem("privchat_token", data.token);
    try {
      const me = await api("/api/auth/me");
      state.isAdmin = !!me.isAdmin;
    } catch {
      state.isAdmin = false;
    }
    showApp();
    await refreshSidebar();
  } catch (err) {
    $("auth-error").textContent = err.message;
  }
});

$("logout-btn").addEventListener("click", async () => {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } catch {
    /* ignore */
  }
  state.token = "";
  state.isAdmin = false;
  localStorage.removeItem("privchat_token");
  state.ws?.close();
  state.activeConversationId = null;
  stopUnreadPolling();
  setSidebarMode("chats");
  state.crypto.data = null;
  showAuth();
});

function renderAccountProfile() {
  $("nickname-input").value = state.user?.nickname || "";
  $("nickname-input").placeholder = state.user?.username || "Nickname";
  $("account-username").textContent = `Login username: @${state.user?.username || ""}`;
}

function renderAccountAvatar() {
  setAvatar($("account-avatar"), state.user);
  setAvatar($("me-avatar"), state.user);
  $("avatar-remove").classList.toggle("hidden", !state.user?.avatarUrl);
}

async function resizeAvatar(file, size = 256) {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  canvas
    .getContext("2d")
    .drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      size,
      size,
    );
  bitmap.close?.();
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("could not process image"))),
      "image/jpeg",
      0.9,
    ),
  );
}

function setNicknameStatus(text, kind) {
  const status = $("nickname-status");
  status.textContent = text;
  status.classList.remove("ok", "err");
  if (kind) status.classList.add(kind);
}

function setAvatarStatus(text, kind) {
  const status = $("avatar-status");
  status.textContent = text;
  status.classList.remove("ok", "err");
  if (kind) status.classList.add(kind);
}

function openAccountModal() {
  setAvatarStatus("");
  setNicknameStatus("");
  renderAccountProfile();
  renderAccountAvatar();
  $("password-form").reset();
  const status = $("password-status");
  status.textContent = "";
  status.classList.remove("ok", "err");
  $("account-modal").classList.remove("hidden");
  $("pw-current").focus();
}

function closeAccountModal() {
  $("account-modal").classList.add("hidden");
}

function closeAdminModal() {
  $("admin-modal").classList.add("hidden");
}

function chatlogHtml(c) {
  if (!c) return "";
  const pct = Math.min(100, Number(c.percentUsed || 0));
  const last = c.lastRun
    ? `Last run ${new Date(c.lastRun.ranAt).toLocaleString()} (${c.lastRun.trigger}${c.lastRun.dryRun ? ", dry run" : ""}): removed ${c.lastRun.messagesDeleted} messages, ${c.lastRun.mediaDeleted} media, ${c.lastRun.orphanObjectsDeleted} orphan objects`
    : "No housekeeping run recorded yet";
  return `
      <div class="admin-stat">
        <div class="label">Chat log budget (housekeeping)</div>
        <div class="value">${formatBytes(c.estimatedBytes)} / ${formatBytes(c.budgetBytes)}</div>
        <div class="admin-bar"><span style="width:${pct.toFixed(2)}%"></span></div>
        <div class="sub">${pct.toFixed(1)}% · ${c.messageCount} messages · ${c.schedule}. Oldest messages and their media are pruned to ${Math.round((c.pruneTargetRatio || 0.9) * 100)}% of the budget when exceeded.<br>${escapeHtml(last)}</div>
      </div>`;
}

async function openAdminModal() {
  $("admin-modal").classList.remove("hidden");
  const el = $("admin-stats");
  el.textContent = "Loading…";
  try {
    const s = await api("/api/admin/stats");
    const d1Pct = Math.min(100, Number(s.d1?.percentUsed || 0));
    const bw = s.bandwidth || {};
    const bwHtml = bw.available
      ? `<div class="value">${formatBytes(bw.responseBodyBytes)}</div>
         <div class="sub">${bw.requests?.toLocaleString?.() ?? bw.requests} requests · ${bw.subrequests?.toLocaleString?.() ?? bw.subrequests} subrequests · last ${bw.days}d<br>${bw.note || ""}</div>`
      : `<div class="value">Unavailable</div>
         <div class="sub">${bw.note || bw.reason || "Bandwidth metrics need CF_API_TOKEN"}</div>`;
    el.innerHTML = `
      <div class="admin-stat">
        <div class="label">Users</div>
        <div class="value">${s.users?.count ?? "—"}</div>
      </div>
      <div class="admin-stat">
        <div class="label">D1 / SQLite capacity</div>
        <div class="value">${formatBytes(s.d1?.bytesUsed)} / ${formatBytes(s.d1?.capacityBytes)}</div>
        <div class="admin-bar"><span style="width:${d1Pct.toFixed(2)}%"></span></div>
        <div class="sub">${d1Pct.toFixed(3)}% · ${s.d1?.capacityLabel || ""}</div>
      </div>
      <div class="admin-stat">
        <div class="label">Bandwidth (response body)</div>
        ${bwHtml}
      </div>
      ${chatlogHtml(s.chatlog)}
      <div class="admin-stat">
        <div class="label">Media stored (R2 via D1)</div>
        <div class="value">${formatBytes(s.media?.bytesStored)}</div>
        <div class="sub">${s.media?.objectCount ?? 0} objects · ${s.media?.note || ""}</div>
      </div>`;
  } catch (err) {
    el.textContent = err.message;
  }
}

$("admin-btn").addEventListener("click", openAdminModal);
$("admin-close").addEventListener("click", closeAdminModal);
$("admin-modal").addEventListener("click", (e) => {
  if (e.target === $("admin-modal")) closeAdminModal();
});

$("account-btn").addEventListener("click", openAccountModal);
$("me-avatar").addEventListener("click", openAccountModal);

$("nickname-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  setNicknameStatus("Saving…");
  try {
    const res = await api("/api/users/profile", {
      method: "PATCH",
      body: { nickname: $("nickname-input").value },
    });
    state.user = { ...state.user, ...res.user };
    $("me-name").textContent = displayName(state.user);
    renderAccountAvatar();
    renderAccountProfile();
    setNicknameStatus(state.user.nickname ? "Nickname saved" : "Nickname cleared", "ok");
    if (state.activeConversationId) renderMessages(false);
    await refreshSidebar();
  } catch (err) {
    setNicknameStatus(err.message, "err");
  }
});

$("avatar-input").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  setAvatarStatus("Uploading…");
  try {
    const blob = await resizeAvatar(file);
    const fd = new FormData();
    fd.append("file", new File([blob], "avatar.jpg", { type: "image/jpeg" }));
    const res = await api("/api/users/avatar", { method: "POST", body: fd });
    state.user = { ...state.user, ...res.user };
    renderAccountAvatar();
    setAvatarStatus("Profile photo updated", "ok");
    await refreshSidebar();
    if (state.activeConversationId) renderMessages(false);
  } catch (err) {
    setAvatarStatus(err.message, "err");
  }
});

$("avatar-remove").addEventListener("click", async () => {
  setAvatarStatus("Removing…");
  try {
    const res = await api("/api/users/avatar", { method: "DELETE" });
    state.user = { ...state.user, ...res.user };
    renderAccountAvatar();
    setAvatarStatus("Profile photo removed", "ok");
    if (state.activeConversationId) renderMessages(false);
  } catch (err) {
    setAvatarStatus(err.message, "err");
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden || !state.token || !state.user) return;
  if (state.activeConversationId) markActiveConversationRead();
  else pollUnread();
});
window.addEventListener("focus", () => {
  if (state.token && state.user) pollUnread();
});
$("account-close").addEventListener("click", closeAccountModal);
$("account-modal").addEventListener("click", (e) => {
  if (e.target === $("account-modal")) closeAccountModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  closeMenu();
  if (!$("account-modal").classList.contains("hidden")) closeAccountModal();
  if (!$("admin-modal").classList.contains("hidden")) closeAdminModal();
});

$("password-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const status = $("password-status");
  status.textContent = "";
  status.classList.remove("ok", "err");
  const currentPassword = $("pw-current").value;
  const newPassword = $("pw-new").value;
  const confirmPassword = $("pw-confirm").value;
  if (newPassword !== confirmPassword) {
    status.textContent = "New passwords do not match";
    status.classList.add("err");
    return;
  }
  $("password-submit").disabled = true;
  try {
    await api("/api/auth/password", {
      method: "POST",
      body: { currentPassword, newPassword },
    });
    $("password-form").reset();
    status.textContent = "Password updated";
    status.classList.add("ok");
  } catch (err) {
    status.textContent = err.message;
    status.classList.add("err");
  } finally {
    $("password-submit").disabled = false;
  }
});

$("refresh-btn").addEventListener("click", () => {
  setSidebarMode("chats");
  refreshSidebar();
});
$("show-contacts-btn").addEventListener("click", () => {
  setSidebarMode("contacts");
  renderSidebar();
});
$("crypto-btn").addEventListener("click", () => {
  if (state.mode === "crypto") {
    loadCrypto();
    return;
  }
  setSidebarMode("crypto");
  renderSidebar();
});

let searchTimer;
$("user-search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    const q = $("user-search").value.trim();
    if (q.length < 2) {
      setSidebarMode("chats");
      renderSidebar();
      return;
    }
    try {
      const data = await api(`/api/users/search?q=${encodeURIComponent(q)}`);
      state.searchUsers = data.users || [];
      setSidebarMode("search");
      renderSidebar();
    } catch (err) {
      console.error(err);
    }
  }, 250);
});

$("back-btn").addEventListener("click", () => {
  $("shell").classList.remove("chat-open");
  state.activeConversationId = null;
  state.ws?.close();
});

$("cancel-reply").addEventListener("click", () => {
  state.replyTo = null;
  $("reply-bar").classList.add("hidden");
});

$("load-more").addEventListener("click", async () => {
  if (!state.messages.length) return;
  const before = state.messages[0].id;
  const data = await api(
    `/api/conversations/${state.activeConversationId}/messages?limit=40&before=${before}`,
  );
  state.messages = [...(data.messages || []), ...state.messages];
  state.hasMore = !!data.hasMore;
  renderMessages(false);
});

$("in-chat-search").addEventListener("keydown", async (e) => {
  if (e.key !== "Enter") return;
  const q = e.target.value.trim();
  if (!q) {
    const data = await api(
      `/api/conversations/${state.activeConversationId}/messages?limit=40`,
    );
    state.messages = data.messages || [];
    state.hasMore = !!data.hasMore;
    renderMessages();
    return;
  }
  const data = await api(
    `/api/conversations/${state.activeConversationId}/search?q=${encodeURIComponent(q)}`,
  );
  state.messages = data.messages || [];
  state.hasMore = false;
  renderMessages();
});

$("block-btn").addEventListener("click", async () => {
  if (!state.peer) return;
  if (!confirm(`Block ${displayName(state.peer)}?`)) return;
  await api("/api/contacts/block", { method: "POST", body: { userId: state.peer.id } });
  state.activeConversationId = null;
  $("chat-active").classList.add("hidden");
  $("chat-empty").classList.remove("hidden");
  await refreshSidebar();
});

$("composer-input").addEventListener("input", () => {
  if (!state.ws || state.ws.readyState !== 1) return;
  state.ws.send(JSON.stringify({ type: "typing", isTyping: true }));
  clearTimeout(state.typingTimer);
  state.typingTimer = setTimeout(() => {
    state.ws?.send(JSON.stringify({ type: "typing", isTyping: false }));
  }, 1200);
});

$("composer-input").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  $("composer").requestSubmit();
});

$("composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("composer-input");
  const text = input.value.trim();
  if (!text || !state.activeConversationId) return;
  input.value = "";
  input.focus();
  try {
    await api("/api/messages", {
      method: "POST",
      body: {
        conversationId: state.activeConversationId,
        body: text,
        replyToId: state.replyTo?.id,
      },
    });
    state.replyTo = null;
    $("reply-bar").classList.add("hidden");
    state.ws?.send(JSON.stringify({ type: "typing", isTyping: false }));
  } catch (err) {
    input.value = text;
    alert(err.message);
  } finally {
    input.focus();
  }
});

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const UPLOAD_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

async function shrinkImage(file) {
  const bitmap = await createImageBitmap(file);
  let scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
  for (let attempt = 0; attempt < 4; attempt++) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
    if (blob && blob.size <= MAX_IMAGE_BYTES) {
      bitmap.close?.();
      return new File([blob], "screenshot.jpg", { type: "image/jpeg" });
    }
    scale *= 0.7;
  }
  bitmap.close?.();
  throw new Error("image is too large");
}

async function sendImageFile(file) {
  if (!file || !state.activeConversationId) return;
  const conversationId = state.activeConversationId;
  try {
    if (!UPLOAD_TYPES.has(file.type)) throw new Error("only jpeg, png, webp, gif images are supported");
    if (file.size > MAX_IMAGE_BYTES) file = await shrinkImage(file);
    const fd = new FormData();
    fd.append("file", file, file.name || "image.png");
    fd.append("conversationId", conversationId);
    const uploaded = await api("/api/media/upload", { method: "POST", body: fd });
    await api("/api/messages", {
      method: "POST",
      body: {
        conversationId,
        body: "",
        mediaId: uploaded.media.id,
        replyToId: state.replyTo?.id,
      },
    });
    state.replyTo = null;
    $("reply-bar").classList.add("hidden");
  } catch (err) {
    alert(err.message);
  }
}

$("file-input").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  await sendImageFile(file);
});

$("composer-input").addEventListener("paste", async (e) => {
  const items = [...(e.clipboardData?.items || [])];
  const imageItem = items.find((it) => it.kind === "file" && it.type.startsWith("image/"));
  if (!imageItem) return;
  const file = imageItem.getAsFile();
  if (!file) return;
  e.preventDefault();
  await sendImageFile(file);
  $("composer-input").focus();
});

document.addEventListener("click", (e) => {
  if (!$("menu").contains(e.target)) closeMenu();
});

bootstrap();
