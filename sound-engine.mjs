const ROOT = new URL("./", import.meta.url);
const FADE = 0.36;
const requestAsset = (...args) => globalThis.fetch(...args);
export const SOUND_DEFAULTS = Object.freeze({ mode: "effects", master: 0.45, bgm: 0.35, sfx: 0.55, tension: false, ghost: false });
export const SOUND_MODES = ["mute", "effects", "bgm", "both"];

export function soundPreferences(input = {}) {
  const level = (key) => Number.isFinite(input?.[key]) ? Math.min(1, Math.max(0, input[key])) : SOUND_DEFAULTS[key];
  return { mode: SOUND_MODES.includes(input?.mode) ? input.mode : SOUND_DEFAULTS.mode,
    master: level("master"), bgm: level("bgm"), sfx: level("sfx"), tension: input?.tension === true, ghost: input?.ghost === true };
}

let catalogPromise;
export function loadSoundCatalog(fetcher = requestAsset) {
  if (!catalogPromise) {
    const json = async (name) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await fetcher(new URL(`assets/audio/${name}.json`, ROOT), { credentials: "omit", signal: controller.signal });
        if (!response.ok) throw new Error("Audio catalog unavailable");
        return await response.json();
      } finally { clearTimeout(timeout); }
    };
    catalogPromise = Promise.all([json("audio-manifest"), json("playback-map")]).then(([manifest, map]) => {
      const byId = (list) => new Map(list.map((entry) => [entry.id, entry]));
      if (manifest.version !== 1 || map.schemaVersion !== 1 || manifest.bgm.length !== 15 || manifest.sfx.length !== 30) throw new Error("Invalid audio catalog");
      return { bgm: byId(manifest.bgm), sfx: byId(manifest.sfx), audience: byId(map.sfx), map: map.bgm };
    }).catch((error) => { catalogPromise = null; throw error; });
  }
  return catalogPromise;
}

export class AudioManager {
  constructor({ Context = globalThis.AudioContext || globalThis.webkitAudioContext, fetcher = requestAsset,
    supportsOgg = () => Boolean(globalThis.document?.createElement("audio").canPlayType('audio/ogg; codecs="vorbis"')),
    catalog = () => loadSoundCatalog(fetcher), onState = () => {}, now = () => performance.now() } = {}) {
    Object.assign(this, { Context, fetcher, supportsOgg, catalog, onState, now });
    this.preferences = soundPreferences();
    this.cache = new Map();
    this.failed = new Set();
    this.pending = new Map();
    this.effects = new Set();
    this.context = this.master = this.music = this.fx = null;
    this.active = this.fading = null;
    this.enabled = false;
    this.suppressed = true;
    this.request = this.epoch = this.activation = 0;
    this.wanted = this.failedTrack = this.notice = "";
  }

  get ready() { return this.enabled && this.context?.state === "running"; }
  get musicAllowed() { return this.ready && !this.suppressed && this.preferences.master > 0 && this.preferences.bgm > 0 && ["bgm", "both"].includes(this.preferences.mode); }
  get effectsAllowed() { return this.ready && !this.suppressed && this.preferences.master > 0 && this.preferences.sfx > 0 && ["effects", "both"].includes(this.preferences.mode); }

  async unlock() {
    const activation = ++this.activation;
    this.notice = "";
    try {
      if (!this.context) {
        const context = this.context = new this.Context();
        this.master = context.createGain();
        this.music = context.createGain();
        this.fx = context.createGain();
        this.music.connect(this.master);
        this.fx.connect(this.master);
        this.master.connect(context.destination);
        this.master.gain.value = 0;
        context.addEventListener("statechange", () => {
          if (this.context !== context || !this.enabled || context.state === "running") return;
          this.enabled = false;
          this.notice = "blocked";
          this.stopAll(0);
          this.onState();
        });
      }
      const resume = this.context.resume();
      let timer;
      try { await Promise.race([resume, new Promise((_, reject) => { timer = setTimeout(reject, 2500); })]); }
      finally { clearTimeout(timer); }
      if (activation !== this.activation) return false;
      if (this.context?.state !== "running") throw new Error("Audio is suspended");
      this.enabled = true;
      this.applyLevels();
      this.onState();
      return true;
    } catch {
      if (activation !== this.activation) return false;
      this.enabled = false;
      this.notice = "blocked";
      this.onState();
      return false;
    }
  }

  disable() {
    ++this.activation;
    this.enabled = false;
    this.notice = "";
    this.stopAll();
    this.applyLevels();
    this.onState();
  }

  setPreferences(prefs) {
    this.preferences = soundPreferences(prefs);
    if (!this.musicAllowed) this.syncBgm("");
    if (!this.effectsAllowed) this.clearEffects();
    this.applyLevels();
  }

  suppress(value) {
    if (this.suppressed === value) return;
    this.suppressed = value;
    if (value) this.stopAll();
    this.applyLevels();
  }

  applyLevels() {
    if (!this.master) return;
    const t = this.context.currentTime;
    this.master.gain.setTargetAtTime(this.ready && !this.suppressed && this.preferences.mode !== "mute" ? this.preferences.master : 0, t, 0.035);
    this.music.gain.setTargetAtTime(this.preferences.bgm, t, 0.04);
    this.fx.gain.setTargetAtTime(this.preferences.sfx, t, 0.025);
  }

  async load(kind, id) {
    const key = `${kind}:${id}`;
    if (this.cache.has(key)) {
      const entry = this.cache.get(key);
      this.cache.delete(key);
      this.cache.set(key, entry);
      return entry;
    }
    const existing = this.pending.get(key);
    if (existing) return existing.promise;
    const request = { controller: new AbortController() };
    const signal = request.controller.signal;
    const context = this.context;
    request.promise = (async () => {
      const catalog = await this.catalog();
      const meta = catalog[kind].get(id);
      if (!meta || !/^[a-z-]+$/.test(id)) return null;
      const formats = kind === "sfx" ? ["wav"] : this.supportsOgg() ? ["ogg", "m4a"] : ["m4a"];
      for (const format of formats) {
        const attempt = `${key}:${format}`;
        if (signal.aborted) return null;
        if (this.failed.has(attempt) || meta[format] !== `assets/audio/${kind}/${id}.${format}`) continue;
        const fetchController = new AbortController();
        const abort = () => fetchController.abort();
        const timeout = setTimeout(abort, 8000);
        signal.addEventListener("abort", abort, { once: true });
        try {
          const response = await this.fetcher(new URL(meta[format], ROOT), { credentials: "omit", signal: fetchController.signal });
          if (!response.ok) throw new Error("Missing audio asset");
          const bytes = await response.arrayBuffer();
          if (signal.aborted) return null;
          const buffer = await context.decodeAudioData(bytes);
          if (signal.aborted || this.context !== context) return null;
          if (!buffer?.duration) throw new Error("Empty audio asset");
          const result = { buffer, meta };
          this.cache.set(key, result);
          const keys = [...this.cache.keys()].filter((entry) => entry.startsWith(kind + ":"));
          for (const stale of keys.slice(0, Math.max(0, keys.length - (kind === "bgm" ? 3 : 16)))) this.cache.delete(stale);
          return result;
        } catch {
          if (!signal.aborted) this.failed.add(attempt);
        } finally {
          clearTimeout(timeout);
          signal.removeEventListener("abort", abort);
        }
      }
      return null;
    })().catch(() => null).finally(() => { if (this.pending.get(key) === request) this.pending.delete(key); });
    this.pending.set(key, request);
    return request.promise;
  }

  cancelLoads(kind, keep = "") {
    for (const [key, request] of this.pending) {
      if (key.startsWith(kind + ":") && key !== `${kind}:${keep}`) {
        this.pending.delete(key);
        request.controller.abort();
      }
    }
  }

  async syncBgm(id, next = "") {
    const wanted = this.musicAllowed ? id : "";
    if (this.wanted === wanted) return;
    this.wanted = wanted;
    const request = ++this.request;
    this.cancelLoads("bgm", wanted);
    if (!wanted) return this.fadeMusic(0.12);
    if (this.active?.id === wanted) return;
    const track = await this.load("bgm", wanted);
    if (request !== this.request || !this.musicAllowed) return;
    if (!track) {
      this.failedTrack = wanted;
      this.notice = "unavailable";
      this.fadeMusic(0.12);
      this.onState();
      return;
    }
    this.failedTrack = "";
    if (this.notice === "unavailable") { this.notice = ""; this.onState(); }
    const { buffer, meta } = track;
    const start = Math.max(0, Math.min(Number(meta.loopStart) || 0, buffer.duration - 0.01));
    const end = Math.min(buffer.duration, Number(meta.loopEnd) || Number(meta.durationSeconds) || buffer.duration);
    this.fadeMusic(FADE);
    this.active = this.node(wanted, buffer, this.music, { loopStart: start, loopEnd: end > start ? end : buffer.duration, ramp: FADE });
    if (next && next !== wanted && this.active) void this.load("bgm", next);
  }

  node(id, buffer, bus, loop = null) {
    const context = this.context;
    const source = context.createBufferSource();
    const gain = context.createGain();
    const t = context.currentTime;
    source.buffer = buffer;
    source.connect(gain);
    gain.connect(bus);
    if (loop) {
      source.loop = true;
      source.loopStart = loop.loopStart;
      source.loopEnd = loop.loopEnd;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(1, t + loop.ramp);
    }
    const entry = { id, source, gain, dead: false };
    source.onended = () => {
      source.disconnect();
      gain.disconnect();
      if (this.fading === entry) this.fading = null;
      if (this.active === entry) this.active = null;
      entry.ended?.();
    };
    source.start();
    return entry;
  }

  fadeMusic(seconds) {
    if (!this.active) return;
    if (this.fading) this.stopNode(this.fading);
    const entry = this.fading = this.active;
    this.active = null;
    const time = this.context.currentTime;
    const param = entry.gain.gain;
    if (typeof param.cancelAndHoldAtTime === "function") param.cancelAndHoldAtTime(time);
    else { param.cancelScheduledValues(time); param.setValueAtTime(param.value, time); }
    param.linearRampToValueAtTime(0, time + seconds);
    try { entry.source.stop(time + seconds + 0.005); } catch {}
    // A suspended context cannot finish a scheduled fade.
    if (!this.ready) this.stopNode(entry);
  }

  stopNode(entry) {
    if (entry?.dead === false) {
      entry.dead = true;
      try { entry.source.stop(); } catch {}
      entry.source.disconnect();
      entry.gain.disconnect();
    }
  }

  async emitSfx(id, { audience, priority = 0, maxAge = 1000 } = {}) {
    if (!this.effectsAllowed) return;
    if (this.effects.size >= 3) {
      const lower = [...this.effects].find((effect) => effect.priority < priority);
      if (!lower) return;
      this.stopNode(lower.node);
      this.effects.delete(lower);
    }
    const effect = { priority, node: null };
    this.effects.add(effect);
    const start = this.now(), epoch = this.epoch;
    try {
      const catalog = await this.catalog();
      if (!this.effects.has(effect) || catalog.audience.get(id)?.audience !== audience) return;
      const asset = await this.load("sfx", id);
      if (!asset || epoch !== this.epoch || !this.effects.has(effect) || !this.effectsAllowed || this.now() - start > maxAge) return;
      effect.node = this.node(id, asset.buffer, this.fx);
      effect.node.ended = () => this.effects.delete(effect);
    } catch { /* Effects must never interrupt the game. */ }
    finally { if (!effect.node) this.effects.delete(effect); }
  }

  clearEffects() {
    ++this.epoch;
    for (const effect of this.effects) this.stopNode(effect.node);
    this.effects.clear();
    this.cancelLoads("sfx");
  }

  stopAll(seconds = 0.09) {
    ++this.request;
    this.wanted = "";
    this.cancelLoads("bgm");
    this.clearEffects();
    if (seconds && this.ready) this.fadeMusic(seconds);
    else { this.stopNode(this.active); this.stopNode(this.fading); this.active = this.fading = null; }
  }

  dispose() {
    ++this.activation;
    this.stopAll(0);
    const context = this.context;
    this.context = this.master = this.music = this.fx = null;
    this.enabled = false;
    this.cache.clear();
    void context?.close().catch(() => {});
  }
}
