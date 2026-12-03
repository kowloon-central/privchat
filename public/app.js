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
};

const BASE_TITLE = "Privchat";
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
  $("me-name").textContent = state.user?.username || "";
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

function initials(name) {
  return (name || "?").slice(0, 2);
}

function avatarInner(user) {
  const url = user?.avatarUrl;
  const img = url
    ? `<img src="${escapeHtml(url)}" alt="" onerror="this.remove()" />`
    : "";
  return `${escapeHtml(initials(user?.username))}${img}`;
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

function startUnreadPolling() {
  clearInterval(state.unreadTimer);
  state.unreadTimer = setInterval(pollUnread, UNREAD_POLL_MS);
}

function stopUnreadPolling() {
  clearInterval(state.unreadTimer);
  state.unreadTimer = null;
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
  if (active && isViewing()) {
    const c = state.conversations.find((x) => x.id === active);
    if (c) c.unreadCount = 0;
  }
  applyUnreadFromConversations();
  renderSidebar();
}

function renderSidebar() {
  const list = $("sidebar-list");
  list.innerHTML = "";

  if (state.mode === "search") {
    list.insertAdjacentHTML("beforeend", `<div class="section-title">Users</div>`);
    for (const u of state.searchUsers) {
      const el = document.createElement("div");
      el.className = "list-item";
      el.innerHTML = `
        ${avatarHtml(u)}
        <div class="meta">
          <div class="name">${escapeHtml(u.username)}</div>
          <div class="preview">${u.relation || "not contacted"}</div>
        </div>
        <button class="small-btn" data-add="${u.id}">Add</button>`;
      el.querySelector("[data-add]")?.addEventListener("click", async (e) => {
        e.stopPropagation();
        await api("/api/contacts/request", { method: "POST", body: { userId: u.id } });
        await refreshSidebar();
        state.mode = "contacts";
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
            <div class="name">${escapeHtml(c.user.username)}</div>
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
          <div class="name">${escapeHtml(c.user.username)}</div>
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
        <div class="name">${escapeHtml(c.peer?.username || "Unknown")}</div>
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
  $("peer-name").textContent = peer?.username || "Chat";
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
    for (const media of m.media || []) {
      mediaHtml += `<img class="attach" src="${media.url}" alt="image" loading="lazy" />`;
    }

    const body = m.deletedForEveryone
      ? `<div class="body deleted">This message was deleted</div>`
      : `<div class="body">${escapeHtml(m.body || "")}</div>`;

    const reactions = (m.reactions || [])
      .map((r) => `<span>${r.emoji}</span>`)
      .join("");

    el.innerHTML = `
      ${replyHtml}
      ${mediaHtml}
      ${body}
      <div class="reactions">${reactions}</div>
      <div class="foot">
        <span>${m.editedAt ? "edited " : ""}${fmtTime(m.createdAt)}</span>
        <span class="${receiptClass(m)}">${receiptIcon(m)}</span>
      </div>`;

    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, m);
    });
    el.addEventListener("dblclick", () => {
      react(m.id, "👍");
    });
    row.appendChild(el);
    box.appendChild(row);
  }

  if (scrollBottom) box.scrollTop = box.scrollHeight;
}

function showMenu(x, y, m) {
  const menu = $("menu");
  menu.classList.remove("hidden");
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.innerHTML = "";
  const items = [
    ["Reply", () => setReply(m)],
    ["React 👍", () => react(m.id, "👍")],
    ["React ❤️", () => react(m.id, "❤️")],
    ["React 😂", () => react(m.id, "😂")],
  ];
  if (m.senderId === state.user.id && !m.deletedForEveryone) {
    items.push(["Edit", () => editMessage(m)]);
    items.push(["Delete for everyone", () => deleteMessage(m.id, "everyone")]);
  }
  items.push(["Delete for me", () => deleteMessage(m.id, "me")]);

  for (const [label, fn] of items) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.addEventListener("click", () => {
      menu.classList.add("hidden");
      fn();
    });
    menu.appendChild(b);
  }
}

function setReply(m) {
  state.replyTo = m;
  $("reply-bar").classList.remove("hidden");
  $("reply-preview").textContent = `Replying to: ${(m.body || "message").slice(0, 80)}`;
  $("composer-input").focus();
}

async function react(messageId, emoji) {
  await api(`/api/messages/${messageId}/reactions`, {
    method: "POST",
    body: { emoji },
  });
}

async function editMessage(m) {
  const body = prompt("Edit message", m.body || "");
  if (body == null) return;
  await api(`/api/messages/${m.id}`, { method: "PATCH", body: { body } });
}

async function deleteMessage(id, scope) {
  await api(`/api/messages/${id}?scope=${scope}`, { method: "DELETE" });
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
  showAuth();
});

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

function setAvatarStatus(text, kind) {
  const status = $("avatar-status");
  status.textContent = text;
  status.classList.remove("ok", "err");
  if (kind) status.classList.add(kind);
}

function openAccountModal() {
  setAvatarStatus("");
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
  state.mode = "chats";
  refreshSidebar();
});
$("show-contacts-btn").addEventListener("click", () => {
  state.mode = "contacts";
  renderSidebar();
});

let searchTimer;
$("user-search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    const q = $("user-search").value.trim();
    if (q.length < 2) {
      state.mode = "chats";
      renderSidebar();
      return;
    }
    try {
      const data = await api(`/api/users/search?q=${encodeURIComponent(q)}`);
      state.searchUsers = data.users || [];
      state.mode = "search";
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
  if (!confirm(`Block ${state.peer.username}?`)) return;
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

$("file-input").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file || !state.activeConversationId) return;
  const fd = new FormData();
  fd.append("file", file);
  fd.append("conversationId", state.activeConversationId);
  const uploaded = await api("/api/media/upload", { method: "POST", body: fd });
  await api("/api/messages", {
    method: "POST",
    body: {
      conversationId: state.activeConversationId,
      body: "",
      mediaId: uploaded.media.id,
      replyToId: state.replyTo?.id,
    },
  });
  state.replyTo = null;
  $("reply-bar").classList.add("hidden");
});

document.addEventListener("click", (e) => {
  if (!$("menu").contains(e.target)) $("menu").classList.add("hidden");
});

bootstrap();
