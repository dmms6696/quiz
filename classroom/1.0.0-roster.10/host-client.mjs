import { initializeApp } from "https://www.gstatic.com/firebasejs/12.15.0/firebase-app.js";
import { initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence, inMemoryPersistence,
  signInAnonymously, signInWithEmailAndPassword, signOut, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/12.15.0/firebase-auth.js";
import { getDatabase, connectDatabaseEmulator, get, onValue, ref } from "https://www.gstatic.com/firebasejs/12.15.0/firebase-database.js";
import config from "./config.mjs";
import { adaptPilotView } from "./pilot-view.mjs";
import { onlineStudents } from "./host-presence.mjs";

const protocol = 2;
const firebaseRoot = config.direct ? "directV1" : "secureV1";
const clients = new Map();
const store = (method, key, value, session = false) => {
  try { return (session ? sessionStorage : localStorage)[method](key, value); } catch { return null; }
};
const slotKey = (code) => `playground.secure.slot.${code}`;
const rosterSlotKey = (code) => `${slotKey(code)}.roster`;
const displayKey = (kind, code) => `playground.secure.display.${kind}.${code}`;
const teacherSessionKey = "playground.direct.teacher-room";
let active, raw, lease, watcher, unsubscribe, clockStream, boardStream, extraTimer, heartbeat, coordinatorStream;
let presenceStream, connectionStream, presenceClock, presencePulse;
let remotePresence = {};
let connectionLive = false;
let pulseInProgress = false;
let lastPresenceKey = "";
let offset = 0;
let displayGrant = "";
let observedBoard;
let boardKey = "";
let signature = "";
let extra;
let pendingExtra;
let lastExtraAt = 0;
let lastExtraKey = "";
let teacherAttempt = 0;
const now = () => Date.now() + offset;
const directTransport = config.direct ? (await import("./direct-transport.mjs")).createDirectTransport({ now, currentView: () => raw }) : null;

const control = document.createElement("aside");
control.className = "release-demo-bar";
control.hidden = true;
control.innerHTML = '<p id="secureHostState" role="status"></p><button class="btn ghost" id="secureTakeover" type="button">교사 제어권 가져오기</button>'
  + (config.direct ? '<button class="btn ghost" id="secureLeaveRoom" type="button">수업 나가기</button>' : "");
document.body.prepend(control);

function client(name, persistence) {
  if (clients.has(name)) return clients.get(name);
  const app = initializeApp(config.firebase, `playground-secure-${name}`);
  const auth = initializeAuth(app, { persistence });
  const database = getDatabase(app);
  if (config.emulator === true) {
    if (location.hostname !== "127.0.0.1") throw new Error("Emulator outside loopback.");
    connectAuthEmulator(auth, "http://127.0.0.1:9351", { disableWarnings: true });
    connectDatabaseEmulator(database, "127.0.0.1", 9350);
  }
  const result = { auth, database };
  clients.set(name, result);
  return result;
}

const teacherClient = () => client("teacher", config.direct ? [browserSessionPersistence, inMemoryPersistence] : inMemoryPersistence);

function savedTeacherRoom() {
  if (!config.direct) return null;
  try {
    const saved = JSON.parse(store("getItem", teacherSessionKey, undefined, true) || "null");
    if (saved && /^[A-Z0-9]{1,8}$/.test(saved.code) && /^[\w-]{1,128}$/.test(saved.uid)
      && /^[\w-]{24}$/.test(saved.generation)) return saved;
  } catch {}
  return null;
}

function rememberTeacherRoom() {
  if (!config.direct || active?.role !== "teacher" || !raw?.generation) return;
  store("setItem", teacherSessionKey, JSON.stringify({
    code: active.code, uid: active.user.uid, generation: raw.generation,
    ...(controlled() ? { epoch: lease.epoch, token: lease.token } : {})
  }), true);
}

async function api(path, payload, user, timeout = 8000) {
  try {
    if (directTransport) {
      const source = user && Array.from(clients.values()).find(({ auth }) => auth.currentUser === user);
      return await directTransport.api(path, payload, source && { ...source, user });
    }
    const headers = {};
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    if (user) headers.Authorization = `Bearer ${await user.getIdToken()}`;
    const result = await fetch(path, { headers, credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(timeout),
      ...(payload !== undefined ? { method: "POST", body: JSON.stringify(payload) } : {}) });
    return await result.json();
  } catch { return { error: "unavailable" }; }
}

const capabilities = await api("/api/capabilities");
if (capabilities.protocol !== protocol || !Array.isArray(capabilities.modes) || !capabilities.modes.includes("quiz")) {
  document.querySelector("#app").textContent = "게임 서버에 연결하지 못했습니다. 잠시 후 다시 열어 주세요.";
  throw new Error("Game server unavailable or incompatible.");
}

const secret = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
const newRecoveryCode = () => Array.from(crypto.getRandomValues(new Uint8Array(12)),
  (byte) => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[byte & 31]).join("");
const projection = (actor, path = actor.role === "teacher" ? "teacher" : actor.role === "display" ? "classroom" : `students/${actor.user.uid}`) =>
  ref(actor.database, `${firebaseRoot}/rooms/${actor.code}/projections/${path}`);
const context = (view = raw) => ({ generation: view?.generation, gameId: view?.gameId, revision: view?.revision, controlRevision: view?.controlRevision });
const matches = (value, view) => value && view && ["generation", "gameId", "revision", "phase"].every((key) => value[key] === view[key]);
const controlled = () => active?.role === "teacher" && lease?.epoch === raw?.epoch && lease?.expiresAt > now();
const command = (actor, action, payload = {}, fields = {}) => api("/api/command", {
  protocol, action, payload, requestId: crypto.randomUUID(), roomCode: actor.code, ...fields
}, actor.user);

function paintControl() {
  control.hidden = active?.role !== "teacher";
  control.querySelector("#secureHostState").textContent = controlled() ? "이 창이 진행 중입니다." : "보기 전용 · 이 창에는 제어권이 없습니다.";
  control.querySelector("#secureTakeover").hidden = controlled();
}

async function readView(actor) {
  try {
    const value = (await get(projection(actor))).val();
    return value || { error: "room" };
  } catch { return { error: "forbidden" }; }
}

function paintView() {
  if (!raw || !active) return;
  let view = raw;
  const temporal = matches(extra, raw) ? extra : null;
  if (raw.mode === "catchmind" && raw.catchmind?.currentRound) {
    const round = { ...raw.catchmind.currentRound };
    if (temporal?.roundId === round.roundId) round.hints = temporal.hints;
    const drawing = observedBoard?.roundId === round.roundId && raw.phase === "playing" && !raw.covered ? observedBoard : undefined;
    view = { ...raw, catchmind: { ...raw.catchmind, currentRound: round, ...(drawing ? { drawing } : {}) } };
  } else if (raw.mode === "seat" && temporal?.assignments && !raw.covered) view = { ...raw, seat: { ...raw.seat, assignments: temporal.assignments } };
  else if (raw.mode === "memory" && temporal?.board) {
    const end = raw.phase === "memoryCountdown" ? raw.memory.gameStartedAt : raw.memory.board?.mismatchUntil;
    const sameBoard = raw.phase === "memoryCountdown" || temporal.board.mismatchUntil === raw.memory.board?.mismatchUntil;
    if (end > now() && sameBoard) view = { ...raw, memory: { ...raw.memory, board: temporal.board } };
  }
  const online = onlineStudents(remotePresence, now());
  lastPresenceKey = online.join(",");
  const next = JSON.stringify([view, online]);
  if (next !== signature && watcher) {
    signature = next;
    const room = adaptPilotView(view, active.role);
    const liveStudents = new Set(online);
    room.pilotConnectedCount = online.length;
    room.pilotRosterRestricted = view.rosterRestricted === true;
    room.pilotNotInRound = view.notInRound === true;
    room.pilotRoundIds = view.roundIds || null;
    for (const [id, student] of Object.entries(room.students || {})) student.connected = liveStudents.has(id) && !student.removedAt;
    watcher(room);
  }
  paintControl();
}

async function pulse(actor) {
  if (active !== actor || actor.role !== "student" || !connectionLive || pulseInProgress) return;
  pulseInProgress = true;
  try { await api(`/api/presence/${actor.code}`, {}, actor.user); }
  finally { if (active === actor) pulseInProgress = false; }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && active?.role === "student") void pulse(active);
});

function observeDrawing() {
  const should = raw?.mode === "catchmind" && raw.phase === "playing" && !raw.covered ? raw.catchmind?.currentRound?.roundId : "";
  if (should === boardKey) return;
  boardStream?.();
  boardStream = null;
  observedBoard = null;
  boardKey = should;
  if (should && active) {
    const actor = active;
    boardStream = onValue(projection(actor, "catchmindDrawing"), (snap) => {
      if (active !== actor || boardKey !== should) return;
      observedBoard = snap.val();
      paintView();
    }, () => {});
  }
}

function updateView(actor, view) {
  if (active !== actor || view?.error || !view) return;
  if (raw?.generation === view.generation && raw.revision > view.revision) return;
  raw = view;
  observeDrawing();
  paintView();
  void fetchTimed();
}

async function fetchTimed() {
  const view = raw, actor = active;
  if (!watcher || !view || !actor || view.covered || pendingExtra) return;
  const stamp = now();
  let key;
  let repeat = false;
  if (view.mode === "catchmind" && actor.role === "student" && view.phase === "playing") {
    const round = view.catchmind?.currentRound;
    if (round && !round.word && stamp >= round.roundEndsAt - 30000) key = `hint:${round.roundId}:${stamp >= round.roundEndsAt - 10000 ? 2 : 1}`;
  } else if (view.mode === "seat" && actor.role !== "teacher" && view.phase === "finalReveal" && stamp >= view.seat.finalRevealStartedAt + 5000) {
    key = `seat:${view.gameId}`;
    repeat = true;
  } else if (view.mode === "memory" && actor.role === "student" && view.memory?.board) {
    if (view.phase === "memoryCountdown" && stamp < view.memory.gameStartedAt) key = `preview:${view.gameId}`;
    if (view.phase === "memoryPlaying" && stamp < view.memory.board.mismatchUntil) key = `mismatch:${view.gameId}:${view.memory.board.mismatchUntil}`;
  }
  if (!key || (key === lastExtraKey && (!repeat || stamp - lastExtraAt < 250))) {
    if (view.mode === "memory") paintView();
    return;
  }
  const marker = {};
  pendingExtra = marker;
  const result = await api(`/api/timed/${actor.code}/${actor.role}`, undefined, actor.user);
  if (pendingExtra === marker) pendingExtra = null;
  if (active !== actor || !matches(result, raw)) return;
  if (key.startsWith("hint:") && (!Number.isInteger(result.hints?.length) || (key.endsWith(":2") && typeof result.hints.initials !== "string"))) return;
  lastExtraKey = key;
  lastExtraAt = stamp;
  extra = result;
  paintView();
}

async function acquire(takeover, resumeToken) {
  const actor = active;
  if (actor?.role !== "teacher") return { error: "forbidden" };
  const current = await readView(actor);
  if (current.error || active !== actor) return current;
  const token = secret();
  const result = await command(actor, "acquire", { expectedEpoch: current.epoch, leaseToken: token, takeover, resumeToken }, context(current));
  if (active === actor && !result.error) {
    lease = { ...result, token };
    updateView(actor, await readView(actor));
    rememberTeacherRoom();
  }
  paintControl();
  return result;
}

control.querySelector("#secureTakeover").addEventListener("click", async () => {
  if (!window.confirm("다른 교사 창을 보기 전용으로 바꾸고 이 창에서 계속할까요?")) return;
  const result = await acquire(true);
  if (result.error) control.querySelector("#secureHostState").textContent = "제어권을 바꾸지 못했습니다. 방 상태를 확인해 주세요.";
});
control.querySelector("#secureLeaveRoom")?.addEventListener("click", () => {
  window.dispatchEvent(new Event("playground-request-leave-room"));
});

function activate(actor, view) {
  active = actor;
  raw = view;
  lease = null;
  signature = "";
  paintControl();
}

function stopObserving() {
  unsubscribe?.();
  clockStream?.();
  boardStream?.();
  presenceStream?.();
  connectionStream?.();
  coordinatorStream?.();
  unsubscribe = clockStream = boardStream = null;
  presenceStream = connectionStream = coordinatorStream = null;
  clearInterval(extraTimer);
  clearInterval(heartbeat);
  clearInterval(presenceClock);
  clearInterval(presencePulse);
  watcher = null;
  observedBoard = extra = pendingExtra = null;
  boardKey = lastExtraKey = signature = "";
  remotePresence = {};
  connectionLive = pulseInProgress = false;
  lastPresenceKey = "";
}

const runtime = {
  protocol, modes: Object.freeze([...capabilities.modes]), requiresRoster: capabilities.requiresRoster === true,
  automaticTeacherRoom: config.direct === true, now, isController: controlled,
  hasTeacherRoom: () => Boolean(savedTeacherRoom()),
  async resumeTeacherRoom() {
    const saved = savedTeacherRoom();
    if (!saved) return { error: "session" };
    const source = teacherClient();
    try {
      await source.auth.authStateReady();
      const user = source.auth.currentUser;
      if (!user || user.uid !== saved.uid) {
        store("removeItem", teacherSessionKey, undefined, true);
        return { error: "session" };
      }
      const actor = { ...source, user, code: saved.code, role: "teacher", attempt: ++teacherAttempt };
      const view = await readView(actor);
      if (view.error) return view;
      if (view.generation !== saved.generation) {
        store("removeItem", teacherSessionKey, undefined, true);
        return { error: "session" };
      }
      displayGrant = store("getItem", displayKey("host", actor.code), undefined, true) || "";
      activate(actor, view);
      const resumeToken = saved.epoch === view.epoch && /^[\w-]{43}$/.test(saved.token || "") ? saved.token : undefined;
      if (resumeToken || !(view.leaseExpiresAt > now())) await acquire(false, resumeToken);
      rememberTeacherRoom();
      paintControl();
      return { uid: user.uid, code: actor.code };
    } catch { return { error: "unavailable" }; }
  },
  async teacher(code, intent, password, mode, chooseRoster) {
    const attempt = ++teacherAttempt;
    const source = teacherClient();
    try {
      const { user } = await signInWithEmailAndPassword(source.auth, config.teacherEmail, password);
      const actor = { ...source, user, code, role: "teacher", attempt };
      if (intent === "create") {
        let rosterId;
        if (runtime.requiresRoster && !config.direct) {
          const catalog = await api("/api/rosters", undefined, user);
          if (catalog.error) return catalog;
          rosterId = await chooseRoster?.(catalog.rosters);
          if (!rosterId || attempt !== teacherAttempt) { await signOut(source.auth); return { error: "cancelled" }; }
        }
        displayGrant = secret();
        const created = await command(actor, "createRoom", { mode, displaySecret: displayGrant, rosterId });
        if (created.error) { displayGrant = ""; return created; }
        store("setItem", displayKey("host", code), displayGrant, true);
      } else displayGrant = store("getItem", displayKey("host", code), undefined, true) || "";
      const view = await readView(actor);
      if (view.error) return view;
      activate(actor, view);
      const result = await acquire(false);
      if (result.error && !["host-busy", "stale-host"].includes(result.error)) { runtime.leave(); return result; }
      rememberTeacherRoom();
      return { uid: user.uid };
    } catch { return { error: "credential" }; }
  },
  async student(code, name, { resume, fresh, recoveryCode } = {}) {
    try {
      if (runtime.requiresRoster) {
        const key = rosterSlotKey(code);
        let saved;
        try { saved = JSON.parse(store("getItem", key) || "null"); } catch {}
        let slot = /^[\w-]{8,64}$/.test(saved?.slot || "") ? saved.slot : crypto.randomUUID();
        let source = client(`student-${code}-${slot}`, [indexedDBLocalPersistence, browserLocalPersistence]);
        await source.auth.authStateReady();
        let user = source.auth.currentUser;
        if (!user && saved?.generation) {
          slot = crypto.randomUUID();
          source = client(`student-${code}-${slot}`, [indexedDBLocalPersistence, browserLocalPersistence]);
          await source.auth.authStateReady();
        }
        user ||= (await signInAnonymously(source.auth)).user;
        if (!user.isAnonymous) return { error: "session" };
        const actor = { ...source, user, code, role: "student" };
        const pending = /^[0-9A-HJKMNP-TV-Z]{12}$/.test(saved?.pending || "") ? saved.pending : newRecoveryCode();
        const registration = { slot, generation: saved?.generation, code: saved?.code, pending };
        store("setItem", key, JSON.stringify(registration));
        const proof = recoveryCode || (slot !== saved?.slot ? saved?.code : undefined);
        const payload = { name, recoveryCode: proof, newRecoveryCode: pending };
        let result = await command(actor, "join", payload, saved?.generation ? { generation: saved.generation } : {});
        if (result.error === "recovery-required" && !proof && saved?.code) {
          result = await command(actor, "join", { ...payload, recoveryCode: saved.code }, saved.generation ? { generation: saved.generation } : {});
        }
        if (result.error === "room" && saved?.generation && !recoveryCode) {
          result = await command(actor, "join", { name, newRecoveryCode: pending });
        }
        if (result.error) return result;
        const view = await readView(actor);
        if (view.error) return view;
        const personalCode = result.recoverySaved ? pending : saved?.code;
        actor.recoveryCode = personalCode;
        store("setItem", key, JSON.stringify({ slot, generation: view.generation, code: personalCode }));
        await Promise.race([api(`/api/presence/${code}`, {}, user),
          new Promise((resolve) => setTimeout(resolve, 1200))]);
        activate(actor, view);
        return { ...result, generation: view.generation };
      }
      let registration;
      try { registration = JSON.parse(store("getItem", slotKey(code)) || "null"); } catch {}
      if (!registration || !/^[\w-]{8,64}$/.test(registration.slot || "") || typeof registration.generation !== "string") registration = null;
      if (resume && !registration) return { error: "session" };
      const prior = fresh ? null : registration;
      const slot = prior?.slot || crypto.randomUUID();
      const source = client(`student-${code}-${slot}`, [indexedDBLocalPersistence, browserLocalPersistence]);
      await source.auth.authStateReady();
      const user = source.auth.currentUser || (!prior ? (await signInAnonymously(source.auth)).user : null);
      if (!user?.isAnonymous) return { error: "session" };
      const actor = { ...source, user, code, role: "student" };
      const result = await command(actor, "join", { name }, prior ? { generation: prior.generation } : {});
      if (result.error) return result;
      const view = await readView(actor);
      if (view.error) return view;
      store("setItem", slotKey(code), JSON.stringify({ slot, generation: view.generation }));
      activate(actor, view);
      return { ...result, generation: view.generation };
    } catch { return { error: "session" }; }
  },
  recoveryCode() {
    return active?.role === "student" ? active.recoveryCode : "";
  },
  async issueRecovery(studentId) {
    const code = newRecoveryCode();
    const result = await runtime.send("issueRecovery", { studentId, code }, { host: true });
    return result.issued ? { code } : result;
  },
  async display(code) {
    try {
      const fragment = new URLSearchParams(location.hash.slice(1));
      const grant = fragment.get("access") || store("getItem", displayKey("screen", code), undefined, true);
      if (fragment.has("access")) history.replaceState(null, "", location.pathname + location.search);
      if (!grant || !/^[\w-]{43}$/.test(grant)) return { error: "forbidden" };
      const source = client(`display-${code}`, [browserSessionPersistence, inMemoryPersistence]);
      await source.auth.authStateReady();
      const user = source.auth.currentUser || (await signInAnonymously(source.auth)).user;
      const actor = { ...source, user, code, role: "display" };
      const result = await command(actor, "joinDisplay", { displaySecret: grant });
      if (result.error) return result;
      store("setItem", displayKey("screen", code), grant, true);
      const view = await readView(actor);
      if (view.error) return view;
      activate(actor, view);
      return {};
    } catch { return { error: "unavailable" }; }
  },
  displayLink(code) {
    if (!displayGrant) return "";
    const url = new URL(location.pathname, location.origin);
    url.search = new URLSearchParams({ display: "1", room: code }).toString();
    url.hash = `access=${displayGrant}`;
    return url.href;
  },
  subscribe(callback) {
    stopObserving();
    watcher = callback;
    const actor = active;
    if (!actor) return stopObserving;
    unsubscribe = onValue(projection(actor), (snapshot) => {
      if (active !== actor) return;
      const view = snapshot.val();
      if (view) updateView(actor, view);
      else callback(null);
    }, () => { if (active === actor) callback(null); });
    clockStream = onValue(ref(actor.database, ".info/serverTimeOffset"), (snapshot) => { if (active === actor) offset = Number(snapshot.val() || 0); });
    presenceStream = onValue(ref(actor.database, `${firebaseRoot}/presence/${actor.code}`), (snapshot) => {
      if (active !== actor) return;
      remotePresence = snapshot.val() || {};
      if (lastPresenceKey !== onlineStudents(remotePresence, now()).join(",")) paintView();
    }, () => {});
    presenceClock = setInterval(() => {
      if (lastPresenceKey !== onlineStudents(remotePresence, now()).join(",")) paintView();
    }, 2000);
    if (actor.role === "student") {
      connectionStream = onValue(ref(actor.database, ".info/connected"), (snapshot) => {
        if (active !== actor) return;
        connectionLive = snapshot.val() === true;
        if (connectionLive) void pulse(actor);
      });
      presencePulse = setInterval(() => void pulse(actor), 12000);
    }
    if (actor.role === "teacher" && directTransport) coordinatorStream = directTransport.observe(actor, () => controlled() ? lease : null);
    extraTimer = setInterval(() => void fetchTimed(), 240);
    heartbeat = setInterval(async () => {
      if (active !== actor || !controlled()) return;
      const held = lease;
      const result = await command(actor, "renew", {}, { ...context(), epoch: held.epoch, leaseToken: held.token });
      if (lease !== held || active !== actor) return;
      lease = result.error ? null : { ...held, expiresAt: result.expiresAt };
      paintControl();
    }, 10000);
    return stopObserving;
  },
  async send(action, payload = {}, { host = false } = {}) {
    const actor = active;
    if (!actor || !raw || (host && !controlled())) return { error: "stale-host" };
    const result = await command(actor, action, payload, { ...context(), ...(host ? { epoch: lease.epoch, leaseToken: lease.token } : {}) });
    // These receipts arrive after commit; the active subscription updates the screen.
    if (active === actor && action !== "drawCatchmind" && !(directTransport && ["answer", "submitWord"].includes(action))) {
      updateView(actor, await readView(actor));
    }
    return result;
  },
  async uploadMemoryImages({ boardSize, previewSeconds, images }) {
    if (!controlled()) return { error: "stale-host" };
    const actor = active;
    const request = { context: { ...context(), epoch: lease.epoch, leaseToken: lease.token, requestId: crypto.randomUUID() }, boardSize, previewSeconds, images };
    const result = await api(`/api/memory/images/${actor.code}`, request, actor.user, 25000);
    if (active === actor) updateView(actor, await readView(actor));
    return result;
  },
  async memoryImages(setId) {
    const actor = active;
    if (!actor || !/^[\w-]{24}$/.test(setId)) return { error: "room" };
    const result = await api(`/api/memory/images/${actor.code}/${setId}`, undefined, actor.user, 20000);
    return active === actor ? result : { error: "session" };
  },
  leave() {
    const actor = active;
    const held = lease;
    if (actor?.role === "teacher") {
      if (config.direct) {
        store("removeItem", teacherSessionKey, undefined, true);
        store("removeItem", displayKey("host", actor.code), undefined, true);
      }
      const release = held ? command(actor, "release", {}, { ...context(), epoch: held.epoch, leaseToken: held.token }) : Promise.resolve();
      void release.finally(() => { if (actor.attempt === teacherAttempt) return signOut(actor.auth).catch(() => {}); });
    }
    stopObserving();
    active = raw = lease = null;
    offset = 0;
    displayGrant = "";
    paintControl();
  }
};

window.PlaygroundSecureRuntime = Object.freeze(runtime);
await import("./app.js");
