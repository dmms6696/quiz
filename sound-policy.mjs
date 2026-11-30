const PREPARATION = new Set(["waiting", "collecting", "memoryReady", "roleAssigned", "roleReveal", "ready"]);
const RESULTS = new Set(["result", "targetReveal", "authorReveal", "nightResult", "voteResult", "roleRevealDead", "memoryAwaitingResults"]);
const ACTIVE = {
  quiz: ["playing"], compliment: ["playing", "authorGuess"], mafia: ["nightAction", "discussion", "voting"],
  liar: ["playing", "voting"], catchmind: ["playing"], seat: ["seatSelection", "cardPhase", "finalReady", "finalReveal"],
  memory: ["memoryCountdown", "memoryPlaying"], bingo: ["bingoPlaying"], word: ["playing"]
};

const count = (object) => Object.values(object || {}).filter(Boolean).length;
const stamp = (value) => Number.isFinite(value) && value > 0 ? value : 0;
const deadline = (start, seconds) => stamp(start) && stamp(seconds) ? start + seconds * 1000 : 0;

export function describeSoundScene(room, { role, roomCode, generation, privateCues = {}, revealSeconds = 5 } = {}) {
  if (!room || !["display", "student"].includes(role)) return null;
  const mode = room.gameVariant === "word" ? "word" : room.mode || "quiz";
  const phase = room.status || "waiting";
  const game = ({ catchmind: room.catchmind, seat: room.seatGame, memory: room.memoryBattle, bingo: room.bingo,
    word: room.wordChallenge, liar: room.liar, mafia: room.mafia })[mode] || {};
  const roomKey = `${roomCode}:${generation || ""}`;
  const scope = `${roomKey}:${mode}`;
  const unit = mode === "quiz" ? `${room.currentQuestionIndex ?? -1}:${stamp(room.questionStartedAt)}`
    : mode === "compliment" ? String(room.currentComplimentIndex ?? -1)
      : mode === "mafia" ? `${game.gameId || ""}:${game.round || 1}`
        : mode === "catchmind" ? game.currentRound?.roundId || "" : String(game.gameId || stamp(game.startedAt) || "");
  const quiet = Boolean(room.accessClosed || room.paused || phase === "paused" || (role === "display" && room.displayCovered));
  const final = phase === "finished" || (mode === "liar" && phase === "result");
  const stage = final ? "final" : PREPARATION.has(phase) ? "lobby" : RESULTS.has(phase) ? "result" : ACTIVE[mode]?.includes(phase) ? "play" : "";
  const base = { roomKey, scope, role, mode, phase, unit, quiet, stage };
  if (role === "student") return { ...base, privateCues };

  let clock = null;
  const timed = (end, endCue = "time-up", tension = false, startedAt = 0) => end ? { end, endCue, tension, startedAt } : null;
  if (phase === "playing" && mode === "quiz") clock = timed(deadline(room.questionStartedAt, Number(room.timeLimit)), "time-up", true);
  if (phase === "playing" && mode === "word") clock = timed(deadline(game.startedAt, Number(game.settings?.duration)), "time-up", true);
  if (phase === "playing" && mode === "catchmind") clock = timed(stamp(game.currentRound?.roundEndsAt));
  if (phase === "memoryCountdown") clock = timed(stamp(game.gameStartedAt), "go");
  if (phase === "finalReveal" && mode === "seat") clock = timed(deadline(game.finalRevealStartedAt, revealSeconds), "go", false, game.finalRevealStartedAt);
  if (phase === "cardPhase" && mode === "seat") clock = timed(deadline(game.cardPhaseStartedAt, Number(game.settings?.cardPhaseSeconds)), "time-up", false, game.cardPhaseStartedAt);
  return { ...base, clock,
    roster: Object.entries(room.students || {}).filter(([, student]) => !student?.removedAt).map(([id]) => id),
    rosterCount: Number(room.pilotStudentCount) || 0,
    clue: mode === "compliment" && phase === "playing" ? Number(room.currentClueIndex || 0) : -1,
    bingo: mode === "bingo" ? count(game.winners) : 0,
    eliminated: mode === "mafia" && phase === "nightResult" && Boolean(game.rounds?.[game.round || 1]?.nightResult?.eliminatedName) };
}

export function chooseSoundTrack(scene, prefs, map, now) {
  if (!scene || scene.quiet) return [];
  if (scene.role === "student") return scene.privateCues.ghost && prefs.ghost && scene.stage !== "final" ? [map.byMode.mafia.privateGhostOptIn] : [];
  const theme = map.byMode[scene.mode];
  const track = scene.mode === "mafia" ? theme[scene.phase === "nightAction" ? "publicNight" : "publicDay"] : theme;
  const remaining = (scene.clock?.end || 0) - now;
  if (prefs.tension && scene.clock?.tension && map.timeWarning.modes.includes(scene.mode) && remaining > 0 && remaining <= map.timeWarning.seconds * 1000) return [map.timeWarning.track];
  if (scene.stage === "lobby") return [map.preparation, track];
  if (scene.stage === "result") return [map.intermediateResults];
  if (scene.stage === "final") return [map.finalResults];
  return scene.stage === "play" && track ? [track] : [];
}

export function publicSoundCue(before, after) {
  if (!before || !after || before.scope !== after.scope || before.quiet || after.quiet) return "";
  const { mode, phase, unit } = after;
  const changed = before.phase !== phase || before.unit !== unit;
  if (phase === "finished" && before.phase !== phase) return "finish";
  if (mode === "bingo" && phase === "bingoPlaying" && before.unit === unit && after.bingo > before.bingo) return "bingo-complete";
  if (mode === "compliment" && phase === "playing" && (changed || after.clue > before.clue)) return "compliment-clue";
  if (!changed) return "";
  if (mode === "compliment" && ["targetReveal", "authorReveal"].includes(phase)) return "compliment-reveal";
  if (mode === "quiz" && phase === "result") return "quiz-reveal";
  if (mode === "catchmind" && phase === "result") return "drawing-reveal";
  if (mode === "liar" && phase === "result") return "liar-reveal";
  if (mode === "word" && phase === "result") return "time-up";
  if (mode === "mafia") {
    if (phase === "nightAction") return "mafia-night";
    if (phase === "discussion") return "mafia-day";
    if (phase === "roleRevealDead" || after.eliminated) return "mafia-eliminated";
  }
  if (["playing", "memoryPlaying", "bingoPlaying"].includes(phase) || (phase === "seatSelection" && before.stage === "lobby")) return "go";
  return "";
}

export function cueKey(scene, id, suffix = "") {
  const phaseIndependent = scene.mode !== "seat" && (id === "go" || id === "time-up");
  const seatClock = scene.mode === "seat" ? scene.clock?.startedAt || 0 : 0;
  return JSON.stringify([scene.scope, scene.unit, phaseIndependent ? "" : scene.phase, id, suffix, seatClock]);
}

export function clockSoundCue(scene, before, now) {
  if (!scene?.clock) return { seconds: null, cue: "" };
  const seconds = Math.max(0, Math.ceil((scene.clock.end - now) / 1000));
  const cue = before !== null && before === seconds + 1 ? (seconds === 0 ? scene.clock.endCue : seconds < 4 ? "countdown" : "") : "";
  return { seconds, cue };
}
