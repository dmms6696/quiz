import { AudioManager, loadSoundCatalog, SOUND_DEFAULTS, soundPreferences } from "./sound-engine.mjs";
import { chooseSoundTrack, clockSoundCue, cueKey, publicSoundCue } from "./sound-policy.mjs";

const CHANNEL = "playground-sound-v1";
const STATUS = { off: "이 기기에서 소리 켜기 필요", on: "소리 사용 중", muted: "무음", quiet: "일시 중지",
  blocked: "소리를 다시 켜 주세요", busy: "이 방의 다른 전광판에서 소리 사용 중", unavailable: "음원 로딩 실패 · 게임은 계속 진행됩니다" };
const MODES = `<option value="mute">무음</option><option value="effects">효과음만</option><option value="bgm">음악만</option><option value="both">음악+효과음</option>`;

function readPreferences(role, demo) {
  try {
    const value = localStorage.getItem(storageKey(role, demo));
    if (value) return soundPreferences(JSON.parse(value));
    if (role === "display" && !demo) {
      const oldVolume = localStorage.getItem("pgClassroomSoundVolume");
      return soundPreferences({ mode: localStorage.getItem("pgClassroomSoundMode") === "music" ? "both" : "effects",
        master: oldVolume === null ? undefined : Number(oldVolume) });
    }
  } catch {}
  return soundPreferences();
}

function storageKey(role, demo) { return `pgSoundV1:${demo ? "demo:" : ""}${role}`; }

function controlsMarkup(role, icon) {
  const display = role === "display", teacher = role === "teacher", student = role === "student";
  const range = (key, label, id = "") => `<label class="pg-sound-level"><span>${label}</span><input type="range" data-sound-pref="${key}" ${id ? `id="${id}"` : ""} min="0" max="100" step="1"><output data-sound-value="${key}"></output></label>`;
  return `<details class="pg-sound-panel"><summary>${icon("speaker")}${teacher ? "전광판 사운드" : student ? "개인 사운드" : "교실 사운드"}</summary>
    <div class="pg-sound-content">
      <p data-sound-status role="status"></p>
      ${teacher ? "" : `<button type="button" class="btn ghost" ${display ? 'id="classroomSoundToggle"' : ""} data-sound-toggle aria-pressed="false"><span>소리 켜기</span></button>`}
      <fieldset data-sound-settings aria-label="음량과 재생 방식">
      ${student ? "" : `<label class="pg-sound-mode"><span>재생 방식</span><select ${display ? 'id="classroomSoundMode"' : ""} data-sound-pref="mode">${MODES}</select></label>`}
      ${range("master", "전체 음량", display ? "classroomSoundVolume" : "")}
      ${student ? "" : range("bgm", "음악 음량")}${range("sfx", "효과음 음량")}
      ${student ? '<label data-sound-ghost hidden><input type="checkbox" data-sound-pref="ghost"> 유령 음악(이어폰)</label>' : '<label><input type="checkbox" data-sound-pref="tension"> 시간 임박 음악</label>'}
      </fieldset>
      ${teacher ? "" : '<button type="button" class="btn ghost" data-sound-preview>미리듣기</button>'}
    </div>
    </details>
    ${display && document.fullscreenEnabled ? `<button type="button" class="btn ghost" id="classroomFullscreen">${icon("fullscreen")}전체 화면</button>` : ""}`;
}

export function createSoundUi({ element, context, clock, icon, notice }) {
  let role = "", scene = null, previous = null, mountedCode = "", prefs = { ...SOUND_DEFAULTS }, map = null;
  let connection = true, switchToken = 0, seconds = null, timerKey = "", timer = 0, preview = "", previewTimer = 0, joins = 0;
  let releaseLock = null, held = false, localNotice = "", teacherStatus = null, pending = false, maxRoster = 0, lastReport = "";
  const knownRoster = new Set(), emitted = new Set();
  const manager = new AudioManager({ onState: () => {
    if (!manager.ready && !pending) { cancelPending(); previous = null; }
    refresh(); report();
  } });
  const status = () => localNotice || manager.notice || (!manager.ready ? "off" : prefs.mode === "mute" ? "muted" : manager.suppressed ? "quiet" : "on");
  const asMessage = (kind, body = {}) => ({ channel: CHANNEL, kind, room: mountedCode, ...body });
  const send = (target, kind, body) => { try { target?.postMessage(asMessage(kind, body), location.origin); } catch {} };
  const audible = () => ["student", "display"].includes(role) && scene && !scene.quiet && connection && navigator.onLine !== false && !document.hidden && (role !== "display" || held);

  function cancelPreview() { clearTimeout(previewTimer); previewTimer = 0; preview = ""; }

  function refresh() {
    if (!element.firstElementChild) return;
    const label = element.querySelector("[data-sound-status]");
    const controls = element.querySelector("[data-sound-settings]");
    const toggle = element.querySelector("[data-sound-toggle]");
    const previewButton = element.querySelector("[data-sound-preview]");
    const remote = role === "teacher", env = context();
    element.hidden = !role || (role === "student" && !scene) || (role === "display" && Boolean(env.covered));
    if (label) {
      const message = remote ? (!env.popup ? "전광판이 열리지 않았습니다" : STATUS[teacherStatus?.state] || "전광판 연결 대기 중") : STATUS[status()];
      if (label.textContent !== message) label.textContent = message;
    }
    if (controls) controls.disabled = remote && (!env.canControl || !teacherStatus || !env.popup);
    if (toggle) {
      toggle.disabled = pending;
      toggle.setAttribute("aria-pressed", String(manager.ready));
      toggle.firstElementChild.textContent = manager.ready ? "소리 끄기" : "소리 켜기";
    }
    if (previewButton) {
      previewButton.disabled = !manager.ready || prefs.mode === "mute" || !audible();
      previewButton.textContent = preview ? "미리듣기 종료" : "미리듣기";
    }
    const ghost = element.querySelector("[data-sound-ghost]");
    if (ghost) ghost.hidden = !scene?.privateCues?.ghost;
    const values = remote ? (teacherStatus?.preferences || SOUND_DEFAULTS) : prefs;
    for (const input of element.querySelectorAll("[data-sound-pref]")) {
      const key = input.dataset.soundPref;
      if (input.type === "checkbox") input.checked = values[key];
      else if (input.tagName === "SELECT") input.value = values[key];
      else {
        const percent = Math.round(values[key] * 100);
        input.value = String(percent);
        element.querySelector(`[data-sound-value="${key}"]`).value = `${percent}%`;
      }
    }
  }

  function report(force = false) {
    const state = status();
    const signature = JSON.stringify([mountedCode, state, prefs]);
    if (role === "display" && !context().demo && window.opener && (force || lastReport !== signature)) {
      lastReport = signature;
      send(window.opener, "status", { state, preferences: prefs });
    }
  }

  function storePreferences(next) {
    prefs = soundPreferences(next);
    try { localStorage.setItem(storageKey(role, context().demo), JSON.stringify(prefs)); } catch {}
    reconcile();
    refresh();
    report();
  }

  function cancelPending() {
    clearInterval(timer); timer = 0;
    clearTimeout(joins); joins = 0;
    cancelPreview();
    timerKey = ""; seconds = null;
  }

  function reset() {
    ++switchToken;
    pending = false;
    cancelPending();
    releaseLock?.(); releaseLock = null; held = false;
    scene = previous = null;
    manager.dispose();
    localNotice = ""; teacherStatus = null; maxRoster = 0; lastReport = "";
    knownRoster.clear(); emitted.clear();
  }

  function mount() {
    const env = context();
    const next = env.code && ["display", "student", "teacher"].includes(env.role) && (!env.demo || env.role !== "teacher") ? env.role : "";
    if (role === next && mountedCode === (next ? env.code : "")) return refresh();
    reset();
    role = next;
    mountedCode = next ? env.code : "";
    prefs = readPreferences(next, env.demo);
    element.classList.toggle("pg-sound-local", role === "student" || role === "teacher");
    element.innerHTML = role ? controlsMarkup(role, icon) : "";
    element.hidden = !role;
    element.querySelector("details")?.addEventListener("toggle", () => {
      if (role === "teacher" && element.querySelector("details")?.open) queryPopup();
    });
    refresh();
    report();
  }

  function queryPopup() {
    if (role !== "teacher" || context().demo) return;
    teacherStatus = null;
    send(context().popup, "query");
    refresh();
  }

  function acquireDisplay() {
    if (role !== "display" || context().demo || !navigator.locks) { held = true; return Promise.resolve(true); }
    const token = switchToken;
    return new Promise((resolve) => {
      navigator.locks.request(`pg-sound:display:${mountedCode}`, { ifAvailable: true }, (lock) => {
        if (!lock || token !== switchToken) return resolve(false);
        held = true;
        return new Promise((release) => { releaseLock = release; resolve(true); });
      }).catch(() => resolve(false));
    });
  }

  async function toggle() {
    if (pending) return;
    if (manager.ready) {
      manager.disable();
      releaseLock?.(); releaseLock = null; held = false;
      cancelPending(); refresh(); report();
      return;
    }
    localNotice = "";
    pending = true;
    refresh();
    const token = switchToken;
    // Resume in this click stack; waiting for a request would lose Safari's activation.
    const audio = manager.unlock();
    const claim = held ? Promise.resolve(true) : acquireDisplay();
    const [allowed, claimed] = await Promise.all([audio, claim]);
    if (token !== switchToken) return;
    pending = false;
    if (!claimed) { manager.disable(); localNotice = "busy"; }
    else if (!allowed) { releaseLock?.(); releaseLock = null; held = false; }
    if (allowed && claimed) void ensureMap();
    reconcile(); refresh(); report();
  }

  async function ensureMap() {
    try {
      map = (await loadSoundCatalog()).map;
      if (localNotice === "unavailable") localNotice = "";
      reconcile(); refresh(); report();
    }
    catch { localNotice = "unavailable"; refresh(); report(); }
  }

  function effect(id, audience, key = "", priority = 0, maxAge = 1000) {
    if (!id || !map || preview || !audible() || !manager.effectsAllowed) return;
    if (key) {
      if (emitted.has(key)) return;
      emitted.add(key);
      if (emitted.size > 160) emitted.delete(emitted.values().next().value);
    }
    void manager.emitSfx(id, { audience, priority, maxAge });
  }

  function bgm(now) {
    if (!map) return;
    const [track, next] = preview ? [preview] : chooseSoundTrack(scene, prefs, map, now);
    void manager.syncBgm(track || "", next);
  }

  function tick() {
    if (!audible() || !manager.ready || !scene?.clock) return;
    const key = JSON.stringify([scene.scope, scene.unit, scene.phase, scene.clock.end]);
    if (key !== timerKey) { timerKey = key; seconds = null; }
    const now = clock();
    const next = clockSoundCue(scene, seconds, now);
    seconds = next.seconds;
    if (next.cue) effect(next.cue, "public", cueKey(scene, next.cue, next.cue === "countdown" ? seconds : ""), next.cue === "countdown" ? 1 : 3, next.cue === "countdown" ? 650 : 1000);
    bgm(now);
  }

  function reconcile() {
    const active = Boolean(audible()) && !pending;
    manager.suppress(!active);
    const student = role === "student";
    manager.setPreferences(student ? { ...prefs, mode: scene?.privateCues?.ghost && prefs.ghost ? "both" : "effects" } : prefs);
    if (!active || !manager.ready || prefs.mode === "mute") {
      cancelPending();
      return;
    }
    if (role === "display" && scene.clock) {
      if (!timer) timer = setInterval(tick, 180);
      tick();
    } else {
      clearInterval(timer); timer = 0; seconds = null; timerKey = "";
      bgm(clock());
    }
  }

  function observe(next) {
    mount();
    if (!next || next.role !== role) {
      previous = scene = null;
      reconcile(); refresh(); report();
      return;
    }
    const before = previous;
    const prior = scene;
    scene = previous = next;
    if (prior?.scope !== next.scope) {
      cancelPending();
      if (prior?.roomKey === next.roomKey) manager.clearEffects();
      else manager.stopAll();
      emitted.clear(); knownRoster.clear(); maxRoster = 0;
    } else if (before && (before.phase !== next.phase || before.unit !== next.unit)) {
      clearTimeout(joins); joins = 0;
      cancelPreview();
      const sameClockEvent = before.unit === next.unit && (
        (next.mode === "memory" && before.phase === "memoryCountdown" && next.phase === "memoryPlaying") ||
        (next.mode === "word" && before.phase === "playing" && next.phase === "result")
      );
      if (!sameClockEvent) manager.clearEffects();
      if (next.stage === "lobby" && before.stage !== "lobby") emitted.clear();
    }
    reconcile();
    if (role === "display") {
      const newMember = next.roster.some((id) => !knownRoster.has(id)) || next.rosterCount > maxRoster;
      for (const id of next.roster) knownRoster.add(id);
      maxRoster = Math.max(maxRoster, next.rosterCount);
      const cue = publicSoundCue(before, next);
      if (cue) effect(cue, "public", cueKey(next, cue, cue === "compliment-clue" ? next.clue : cue === "bingo-complete" ? next.bingo : ""), 3);
      if (before?.scope === next.scope && !before.quiet && next.stage === "lobby" && newMember && !joins && manager.effectsAllowed) {
        joins = setTimeout(() => { joins = 0; if (scene?.scope === next.scope && scene.stage === "lobby") effect("join", "public"); }, 400);
      }
    } else if (role === "student" && before?.scope === next.scope && before.unit === next.unit && !before.quiet && !next.quiet) {
      for (const [id, value] of Object.entries(next.privateCues)) {
        const last = before.privateCues?.[id];
        if (id !== "ghost" && value && (typeof value === "number" ? value > (Number(last) || 0) : value !== last)) {
          effect(id, id === "submit" ? "local" : "private", cueKey(next, id, value), 1);
        }
      }
    }
    refresh(); report();
  }

  function syncVisibility() {
    previous = null;
    cancelPending();
    if (document.hidden) manager.suppress(true);
    else {
      if (manager.ready && !map && navigator.onLine !== false && connection) void ensureMap();
      reconcile();
    }
    refresh(); report();
  }

  element.addEventListener("click", (event) => {
    const button = event.target.closest?.("button");
    if (!button) return;
    if (button.matches("[data-sound-toggle]")) return void toggle();
    if (button.matches("[data-sound-preview]")) {
      if (preview) { cancelPreview(); reconcile(); refresh(); return; }
      if (role === "student" || prefs.mode === "effects") return effect("confirm", "local", "", 2);
      if (!map || !audible()) return;
      manager.clearEffects();
      preview = map.preparation;
      bgm(clock()); refresh();
      previewTimer = setTimeout(() => { cancelPreview(); reconcile(); refresh(); }, 5000);
    }
    if (button.id === "classroomFullscreen") {
      try {
        const change = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
        void change.catch(() => notice("현재 창에서 전체 화면을 사용할 수 없습니다."));
      } catch { notice("현재 창에서 전체 화면을 사용할 수 없습니다."); }
    }
  });

  function changePreference(event) {
    const input = event.target;
    if (!input.dataset.soundPref || (event.type === "input") !== (input.type === "range")) return;
    const key = input.dataset.soundPref;
    const value = input.type === "checkbox" ? input.checked : input.tagName === "SELECT" ? input.value : Number(input.value) / 100;
    if (role === "teacher") {
      const { canControl, popup } = context();
      if (!canControl || !popup || !teacherStatus) return;
      teacherStatus.preferences = soundPreferences({ ...teacherStatus.preferences, [key]: value });
      send(popup, "preferences", { preferences: teacherStatus.preferences });
      refresh();
    } else storePreferences({ ...prefs, [key]: value });
  }
  element.addEventListener("input", changePreference);
  element.addEventListener("change", changePreference);

  window.addEventListener("message", (event) => {
    const message = event.data;
    const env = context();
    if (env.demo || event.origin !== location.origin || message?.channel !== CHANNEL || !mountedCode || message.room !== mountedCode) return;
    if (role === "display" && window.opener && event.source === window.opener) {
      if (message.kind === "query") report(true);
      if (message.kind === "preferences" && message.preferences && typeof message.preferences === "object") storePreferences(message.preferences);
    } else if (role === "teacher" && env.popup && event.source === env.popup && message.kind === "status" && Object.hasOwn(STATUS, message.state)) {
      teacherStatus = { state: message.state, preferences: soundPreferences(message.preferences) };
      refresh();
    }
  });
  document.addEventListener("visibilitychange", syncVisibility);
  window.addEventListener("offline", syncVisibility);
  window.addEventListener("online", syncVisibility);
  window.addEventListener("pagehide", () => {
    const lastScene = scene;
    reset();
    scene = lastScene;
  });
  window.addEventListener("pageshow", mount);

  return { mount, observe, queryPopup,
    setConnection(value) { if (connection !== value) { connection = value; syncVisibility(); } },
    local(id) { if (role === "student") effect(id, "local"); },
    personal(id) { if (role === "student") effect(id, "private"); }
  };
}
