import { createHash } from "./direct-crypto.mjs";
import { canActAsStudent, isPlayingMember } from "./secure-enrollment.mjs";

export const CATCHMIND_HOST_ACTIONS = new Set(["catchmindSettings", "startCatchmind", "openCatchmindRound", "publishCatchmindRound", "nextCatchmindRound", "resetCatchmind"]);
export const CATCHMIND_STUDENT_ACTIONS = new Set(["readyCatchmind", "guessCatchmind", "drawCatchmind", "undoCatchmind", "clearCatchmind"]);
const DEFAULTS = { wordsText: "", roundDuration: 60, totalRounds: 1 };
const MAX_POINTS = 14000;
const MAX_STROKES = 512;
const values = (object) => Object.values(object || {});
const integer = (value, low, high) => Number.isSafeInteger(value) && value >= low && value <= high;
const fail = (error) => ({ error });
const clean = (value) => typeof value === "string" ? value.trim() : "";
const normalized = (value) => clean(value).normalize("NFKC").toLocaleLowerCase("ko-KR");
const shuffled = (items, seed) => items.map((value) => [createHash("sha256").update(`${seed}:${value}`).digest("hex"), value])
  .sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value);
const strokeIdOK = (value) => typeof value === "string" && /^stroke_[A-Za-z0-9_-]{1,64}$/.test(value);
const board = () => ({ epoch: 0, version: 0, pointCount: 0 });

export function initialSecureCatchmind(settings = { ...DEFAULTS }) { return { settings }; }

function validatedSettings(input) {
  const wordsText = clean(input.wordsText);
  if (!wordsText || wordsText.length > 1200 || !integer(input.roundDuration, 31, 180)) return null;
  const words = [...new Set(wordsText.split(/\r?\n/).map(clean).filter(Boolean))].slice(0, 80);
  if (!integer(input.totalRounds, 1, words.length) || words.some((word) => word.length > 40)) return null;
  return { wordsText, roundDuration: input.roundDuration, totalRounds: input.totalRounds };
}

function makeRound(game, gameId, members, index) {
  const id = game.drawerOrder[index];
  return { roundId: `${gameId}_r${index + 1}`, index, drawerId: id, drawerName: members.find((member) => member.id === id).name,
    word: game.wordOrder[index], drawerReady: false, guesserCount: members.length - 1 };
}

function drawingAction(game, player, command, input) {
  const { request: { action }, now } = command;
  const canvas = game.board;
  if (input.epoch !== canvas.epoch) return fail("catchmind-canvas-stale");
  const { strokeId, offset, points, tool, color, size } = input;
  if (action === "drawCatchmind") {
    if (!strokeIdOK(strokeId) || !integer(offset, 0, MAX_POINTS) || !Array.isArray(points) || points.length < 1 || points.length > 96
      || !["pen", "eraser"].includes(tool) || typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color) || !integer(size, 1, 60)
      || !points.every((point) => point && Number.isFinite(point.x) && point.x >= 0 && point.x <= 1 && Number.isFinite(point.y) && point.y >= 0 && point.y <= 1)) return fail("invalid");
    canvas.strokes ||= {};
    let stroke = canvas.strokes[strokeId];
    if ((stroke?.points.length || 0) !== offset || (stroke && (stroke.color !== color || stroke.size !== size || stroke.tool !== tool))) return fail("catchmind-canvas-stale");
    if (canvas.pointCount + points.length > MAX_POINTS || (!stroke && Object.keys(canvas.strokes).length >= MAX_STROKES)) return fail("catchmind-canvas-full");
    stroke ||= canvas.strokes[strokeId] = { strokeId, color, size, tool, createdBy: player.id, createdAt: now, sequence: canvas.version + 1, points: [] };
    stroke.points.push(...points.map(({ x, y }) => ({ x: Math.round(x * 10000) / 10000, y: Math.round(y * 10000) / 10000 })));
    stroke.updatedAt = ++canvas.version;
    canvas.pointCount += points.length;
  } else {
    if (action === "clearCatchmind") {
      delete canvas.strokes;
      canvas.pointCount = 0;
    } else {
      const last = values(canvas.strokes).sort((a, b) => b.sequence - a.sequence)[0];
      if (!last || input.strokeId !== last.strokeId) return fail("catchmind-canvas-stale");
      canvas.pointCount -= last.points.length;
      delete canvas.strokes[last.strokeId];
    }
    canvas.epoch += 1;
    canvas.version += 1;
  }
  return { epoch: canvas.epoch, version: canvas.version };
}

export function applyCatchmindAction(room, command, input, remember) {
  const state = room.private;
  const game = state.catchmind;
  const { actor, key, now, seeds, request: { action } } = command;
  const phase = state.phase;
  const round = game.currentRound;
  const members = values(state.members).filter((member) => isPlayingMember(state, member));
  if (CATCHMIND_STUDENT_ACTIONS.has(action)) {
    const player = state.members?.[actor.uid];
    if (!player || !canActAsStudent(room, actor.uid)) return fail("forbidden");
    if (!round || input.roundId !== round.roundId) return fail("phase");
    if (action === "readyCatchmind") {
      if (player.id !== round.drawerId) return fail("forbidden");
      if (phase !== "ready") return fail("phase");
      round.drawerReady = true;
      return remember(room, command, { submitted: true });
    }
    if (phase !== "playing" || now >= round.roundEndsAt) return fail("closed");
    if (action !== "guessCatchmind") {
      if (player.id !== round.drawerId) return fail("forbidden");
      const result = drawingAction(game, player, command, input);
      return result.error ? result : remember(room, command, result);
    }
    if (player.id === round.drawerId) return fail("forbidden");
    const text = clean(input.text);
    if (!text || text.length > 40) return fail("invalid");
    game.correct ||= {};
    if (game.correct[player.id]) return fail("already-answered");
    if (game.lastGuess?.[player.id] > now - 250) return fail("catchmind-guess-rate");
    game.lastGuess ||= {};
    game.lastGuess[player.id] = now;
    const correct = normalized(text) === normalized(round.word);
    if (correct) {
      const rank = Object.keys(game.correct).length + 1;
      game.correct[player.id] = { studentId: player.id, name: player.name, rank, scoreEarned: Math.max(1, 4 - rank), answeredAt: now };
    } else {
      game.wrong ||= {};
      game.wrong[key] = { studentId: player.id, name: player.name, text, submittedAt: now };
      game.wrong = Object.fromEntries(Object.entries(game.wrong).sort(([, a], [, b]) => a.submittedAt - b.submittedAt).slice(-20));
    }
    return remember(room, command, { submitted: true, correct });
  }
  if (action === "catchmindSettings" && phase === "waiting") {
    const settings = validatedSettings(input);
    if (!settings) return fail("catchmind-settings");
    game.settings = settings;
    return remember(room, command, { phase, revision: state.revision });
  }
  if (action === "startCatchmind" && (phase === "waiting" || (phase === "finished" && input.reuse === true))) {
    if (members.length < 2) return fail("catchmind-members");
    const settings = validatedSettings(input.reuse === true ? game.settings : input);
    if (!settings) return fail("catchmind-settings");
    const words = [...new Set(settings.wordsText.split(/\r?\n/).map(clean).filter(Boolean))].slice(0, 80);
    const drawerOrder = [];
    while (drawerOrder.length < settings.totalRounds) drawerOrder.push(...shuffled(members.map(({ id }) => id), `${seeds.order}:drawer:${drawerOrder.length}`));
    const next = { settings, drawerOrder: drawerOrder.slice(0, settings.totalRounds), wordOrder: shuffled(words, `${seeds.order}:word`).slice(0, settings.totalRounds), board: board() };
    next.currentRound = makeRound(next, seeds.gameId, members, 0);
    state.catchmind = next;
    state.gameId = seeds.gameId;
    state.phase = "ready";
  } else if (action === "openCatchmindRound" && phase === "ready") {
    round.roundStartedAt = now;
    round.roundEndsAt = now + game.settings.roundDuration * 1000;
    state.phase = "playing";
  } else if (action === "publishCatchmindRound" && round && (phase === "playing" || (phase === "ready" && input.forced === true))) {
    if (input.forced !== true && now < round.roundEndsAt) return fail("phase");
    const correct = values(game.correct);
    round.guesserCount = members.length - 1;
    const ratio = round.guesserCount > 0 ? correct.length / round.guesserCount : 0;
    game.drawerScore = ratio >= 0.7 ? 3 : ratio >= 0.3 ? 2 : correct.length ? 1 : 0;
    game.scores ||= {};
    for (const { studentId, scoreEarned } of correct) game.scores[studentId] = (game.scores[studentId] || 0) + scoreEarned;
    game.scores[round.drawerId] = (game.scores[round.drawerId] || 0) + game.drawerScore;
    state.phase = "result";
  } else if (action === "nextCatchmindRound" && phase === "result") {
    const nextIndex = round.index + 1;
    if (nextIndex >= game.settings.totalRounds) state.phase = "finished";
    else {
      game.currentRound = makeRound(game, state.gameId, members, nextIndex);
      game.board = board();
      for (const field of ["correct", "wrong", "lastGuess", "drawerScore"]) delete game[field];
      state.phase = "ready";
    }
  } else if (action === "resetCatchmind" && input.confirmed === true) {
    state.catchmind = initialSecureCatchmind(game.settings);
    state.gameId = "";
    state.phase = "waiting";
  } else return fail("phase");
  state.revision += 1;
  return remember(room, command, { phase: state.phase, gameId: state.gameId, revision: state.revision });
}

function hints(word) {
  const letters = [...word.replace(/\s/gu, "")];
  const initials = "\u3131\u3132\u3134\u3137\u3138\u3139\u3141\u3142\u3143\u3145\u3146\u3147\u3148\u3149\u314a\u314b\u314c\u314d\u314e";
  return { length: letters.length, initials: letters.map((char) => {
    const code = char.codePointAt(0);
    return code >= 0xac00 && code <= 0xd7a3 ? initials[Math.floor((code - 0xac00) / 588)] : "\u00b7";
  }).join("") };
}

export function catchmindProjections(room, base, authority) {
  const { catchmind: game, phase, options, gameId, displayCovered } = room.private;
  const { currentRound: round } = game;
  const revealed = ["result", "finished"].includes(phase);
  const showScore = options.policy === "normal";
  const participants = authority.roster.filter((member) => isPlayingMember(room.private, member)).map(({ id, name }) => ({ id, name }));
  const totals = participants.map(({ id, name }) => ({ id, name, score: game.scores?.[id] || 0 }));
  const common = { gameId, settings: { roundDuration: game.settings.roundDuration, totalRounds: game.settings.totalRounds } };
  const publicRank = revealed && showScore ? { ranking: totals } : {};
  let roundData = {};
  if (round) {
    const { word, ...publicRound } = round;
    common.currentRoundIndex = round.index;
    common.currentRound = { ...publicRound, ...(revealed ? { word } : {}) };
    roundData = { correctCount: Object.keys(game.correct || {}).length, guesserCount: revealed ? round.guesserCount : participants.length - 1,
      ...(revealed && showScore ? { correctAnswers: game.correct || {}, drawerScoreEarned: game.drawerScore || 0 } : {}) };
    common.rounds = { [round.roundId]: roundData };
  }
  const teacher = { ...base, ...authority, totals, catchmind: { ...common, settings: game.settings,
    ...(round ? { currentRound: round, rounds: { [round.roundId]: { ...roundData, correctAnswers: game.correct || {}, wrongAnswers: game.wrong || {} } } } : {}) } };
  const classroom = displayCovered ? { ...base, covered: true } : { ...base, ...publicRank, covered: false, catchmind: common };
  const students = {};
  for (const [uid, member] of Object.entries(room.private.members || {})) {
    if (!canActAsStudent(room, uid)) continue;
    const { id, name } = member;
    const catchmind = { ...common };
    if (round) {
      const myCorrect = game.correct?.[id];
      if (round.drawerId === id || myCorrect) catchmind.currentRound = { ...common.currentRound, word: round.word };
      if (myCorrect) catchmind.rounds = { [round.roundId]: { ...roundData, correctAnswers: { ...roundData.correctAnswers, [id]: myCorrect } } };
    }
    students[uid] = { ...base, ...publicRank, participants, me: { id, name }, catchmind,
      ...(options.policy !== "participation" ? { myScore: game.scores?.[id] || 0 } : {}) };
  }
  const drawing = phase === "playing" && round ? { roundId: round.roundId, epoch: game.board.epoch, version: game.board.version, strokes: game.board.strokes || {} } : null;
  // RTDB time-gated child rules protect these values independently of the main views.
  const catchmindHints = phase === "playing" && round ? { [round.roundId]: hints(round.word) } : null;
  return { teacher, classroom, students, ...(drawing ? { catchmindDrawing: drawing, catchmindHints } : {}) };
}
