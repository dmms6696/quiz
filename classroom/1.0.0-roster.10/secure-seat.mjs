import { createHash } from "./direct-crypto.mjs";
import { canActAsStudent, isPlayingMember } from "./secure-enrollment.mjs";

export const SEAT_HOST_ACTIONS = new Set(["seatSettings", "startSeat", "endSeatCards", "revealSeat", "resetSeat"]);
export const SEAT_STUDENT_ACTIONS = new Set(["chooseSeat", "useSeatCard", "advanceSeatTimer", "finishSeatTimer"]);
const DEFAULTS = { rows: 5, columns: 3, cardEnabled: true, cardPhaseSeconds: 12 };
const COUNTDOWN = 5000;
const REVEAL_STEP = 260;
const TYPES = ["swap", "move", "randomSwap", "protect"];
const fail = (error) => ({ error });
const seatKey = (number) => `seat_${number}`;
const numberOf = (key) => Number(key.slice(5));
const count = (object) => Object.keys(object || {}).length;
const bounded = (n, low, high) => Number.isSafeInteger(n) && n >= low && n <= high;
const rank = (seed, value) => createHash("sha256").update(`${seed}:${value}`).digest("hex");
const shuffled = (values, seed) => [...values].sort((a, b) => rank(seed, a).localeCompare(rank(seed, b)));

export function initialSecureSeat(settings = { ...DEFAULTS }) { return { settings }; }

function validateSettings(input) {
  const { rows, columns, cardEnabled, cardPhaseSeconds, disabledSeats } = input;
  if (!bounded(rows, 1, 10) || !bounded(columns, 1, 10) || typeof cardEnabled !== "boolean" || !bounded(cardPhaseSeconds, 5, 60)) return null;
  if (disabledSeats != null && typeof disabledSeats !== "object") return null;
  const disabled = Object.entries(disabledSeats || {}).filter(([, value]) => value != null);
  if (!disabled.every(([number, value]) => /^[1-9]\d{0,2}$/.test(number) && bounded(Number(number), 1, rows * columns) && value === true)) return null;
  return { rows, columns, cardEnabled, cardPhaseSeconds, ...(disabled.length ? { disabledSeats: Object.fromEntries(disabled) } : {}) };
}

function activeSeats(settings) {
  return Array.from({ length: settings.rows * settings.columns }, (_, i) => i + 1).filter((number) => settings.disabledSeats?.[number] !== true);
}

function ownedSeat(game, id) {
  return Number(Object.entries(game.assignments || {}).find(([, owner]) => owner === id)?.[0]?.slice(5) || 0);
}

function validAssignment(game, complete = false) {
  const assignments = Object.entries(game.assignments || {});
  const seats = activeSeats(game.settings);
  const owners = new Set(assignments.map(([, id]) => id));
  return owners.size === assignments.length && assignments.every(([key, owner]) => seats.includes(numberOf(key)) && game.selectionOrder.includes(owner))
    && (!complete || owners.size === game.selectionOrder.length && owners.size === seats.length);
}

function advance(state, game) {
  if (!validAssignment(game) || count(game.assignments) !== game.currentSelectionIndex + 1) return false;
  if (game.currentSelectionIndex === game.selectionOrder.length - 1) {
    if (!validAssignment(game, true)) return false;
    state.phase = "finalReady";
  } else {
    game.currentSelectionIndex += 1;
    state.phase = "seatSelection";
  }
  delete game.cardPhaseStartedAt;
  delete game.cardPhaseEndsAt;
  return true;
}

function applyCard(game, player, requested, command) {
  const { now, seeds, key } = command;
  const card = game.playerCards?.[player.id];
  if (!card || card.used) return fail("seat-card-used");
  if (!Array.isArray(requested) || requested.length > 2 || !requested.every((number) => bounded(number, 1, 100))) return fail("seat-target");
  const seats = activeSeats(game.settings);
  const assigned = game.assignments || {};
  const protectedIds = game.protectedPlayerIds || {};
  const openTargets = seats.filter((n) => assigned[seatKey(n)] && !protectedIds[assigned[seatKey(n)]]);
  const mySeat = ownedSeat(game, player.id);
  const id = `card_${key}`;
  let targets = requested;
  let message;
  const tell = (ownerId, oldSeat, newSeat) => {
    game.notifications ||= {};
    game.notifications[ownerId] = { id, oldSeat, newSeat, createdAt: now };
  };
  if (card.type === "swap" || card.type === "randomSwap") {
    if (card.type === "randomSwap") targets = shuffled(openTargets, `${seeds.order}:swap`).slice(0, 2);
    const [first, second] = targets;
    if (targets.length !== 2 || first === second || !targets.every((number) => openTargets.includes(number))) return fail("seat-target");
    const a = assigned[seatKey(first)], b = assigned[seatKey(second)];
    assigned[seatKey(first)] = b;
    assigned[seatKey(second)] = a;
    tell(a, first, second);
    tell(b, second, first);
    message = `${first}\ubc88\uacfc ${second}\ubc88 \uc790\ub9ac\uac00 \uc11c\ub85c \ubc14\ub00c\uc5c8\uc2b5\ub2c8\ub2e4.`;
  } else if (card.type === "move") {
    const [target] = targets;
    if (targets.length !== 1 || !mySeat || !seats.includes(target) || assigned[seatKey(target)] || protectedIds[player.id]) return fail("seat-target");
    delete assigned[seatKey(mySeat)];
    assigned[seatKey(target)] = player.id;
    tell(player.id, mySeat, target);
    message = `${mySeat}\ubc88 \uc790\ub9ac\uac00 \ube44\uace0 ${target}\ubc88 \uc790\ub9ac\uac00 \uc120\ud0dd\ub418\uc5c8\uc2b5\ub2c8\ub2e4.`;
  } else if (card.type === "protect") {
    if (!mySeat || protectedIds[player.id]) return fail("seat-target");
    game.protectedPlayerIds ||= {};
    game.protectedPlayerIds[player.id] = true;
    targets = [mySeat];
    message = `${mySeat}\ubc88 \uc790\ub9ac\uac00 \ubcf4\ud638\ub418\uc5c8\uc2b5\ub2c8\ub2e4.`;
  } else return fail("invalid");
  game.assignments = assigned;
  if (!validAssignment(game)) return fail("seat-layout");
  Object.assign(card, { used: true, usedAt: now });
  const event = { id, message, seatNumbers: targets, createdAt: now };
  game.lastPublicEvent = { ...event, title: "\uce74\ub4dc \ubc1c\ub3d9!" };
  game.cardActionHistory ||= {};
  game.cardActionHistory[id] = { ...event, type: card.type };
  return { submitted: true };
}

const canObserve = (room, uid) => room.access.hostUid === uid || canActAsStudent(room, uid) || room.access.display?.[uid] === true;

export function applySeatAction(room, command, input, remember) {
  const state = room.private;
  const game = state.seat;
  const { actor, now, seeds, key, request: { action } } = command;
  const phase = state.phase;
  if (action === "seatSettings" && phase === "waiting") {
    const settings = validateSettings(input);
    if (!settings) return fail("seat-layout");
    game.settings = settings;
    return remember(room, command, { phase, revision: state.revision });
  }
  if (action === "startSeat" && (phase === "waiting" || (phase === "finished" && input.reuse === true))) {
    const settings = validateSettings(input.reuse === true ? game.settings : input);
    const students = Object.values(state.members || {}).filter((member) => isPlayingMember(state, member)).map(({ id }) => id);
    if (!settings || !students.length || activeSeats(settings).length !== students.length) return fail("seat-layout");
    const selectionOrder = shuffled(students, `${seeds.order}:turn`);
    const cards = shuffled(students.map((_, index) => index), `${seeds.order}:cards`).map((index) => TYPES[index % TYPES.length]);
    state.seat = { settings, selectionOrder, currentSelectionIndex: 0,
      ...(settings.cardEnabled ? { playerCards: Object.fromEntries(selectionOrder.map((id, i) => [id, { type: cards[i], used: false }])) } : {}) };
    state.gameId = seeds.gameId;
    state.phase = "seatSelection";
  } else if (["chooseSeat", "useSeatCard"].includes(action)) {
    const member = state.members?.[actor.uid];
    if (!member || !canActAsStudent(room, actor.uid) || !game.selectionOrder?.includes(member.id)) return fail("forbidden");
    if (action === "chooseSeat") {
      if (phase !== "seatSelection") return fail("phase");
      if (game.selectionOrder[game.currentSelectionIndex] !== member.id) return fail("seat-turn");
      const number = input.number;
      if (!activeSeats(game.settings).includes(number) || game.assignments?.[seatKey(number)] || ownedSeat(game, member.id)) return fail("seat-target");
      game.assignments ||= {};
      game.assignments[seatKey(number)] = member.id;
      game.lastPublicEvent = { id: `seat_${key}`, title: "\uc790\ub9ac \uc120\ud0dd \uc644\ub8cc",
        message: `${number}\ubc88 \uc790\ub9ac\uac00 \uc120\ud0dd\ub418\uc5c8\uc2b5\ub2c8\ub2e4.`, seatNumbers: [number], createdAt: now };
      if (game.settings.cardEnabled) {
        state.phase = "cardPhase";
        game.cardPhaseStartedAt = now;
        game.cardPhaseEndsAt = now + game.settings.cardPhaseSeconds * 1000;
      } else if (!advance(state, game)) return fail("seat-layout");
    } else {
      if (phase !== "cardPhase" || now >= game.cardPhaseEndsAt) return fail("closed");
      const applied = applyCard(game, member, input.numbers, command);
      return applied.error ? applied : remember(room, command, applied);
    }
  } else if (["endSeatCards", "advanceSeatTimer"].includes(action) && phase === "cardPhase") {
    if (action === "advanceSeatTimer" && (!canObserve(room, actor.uid) || now < game.cardPhaseEndsAt)) return fail("forbidden");
    if (!advance(state, game)) return fail("seat-layout");
  } else if (action === "revealSeat" && phase === "finalReady") {
    if (!validAssignment(game, true)) return fail("seat-layout");
    game.finalRevealStartedAt = now;
    game.finalRevealOrder = activeSeats(game.settings);
    state.phase = "finalReveal";
  } else if (action === "finishSeatTimer" && phase === "finalReveal") {
    if (!canObserve(room, actor.uid) || now < game.finalRevealStartedAt + COUNTDOWN + game.finalRevealOrder.length * REVEAL_STEP + 500) return fail("forbidden");
    state.phase = "finished";
  } else if (action === "resetSeat" && input.confirmed === true) {
    state.seat = initialSecureSeat(game.settings);
    state.gameId = "";
    state.phase = "waiting";
  } else return fail("phase");
  state.revision += 1;
  return remember(room, command, { phase: state.phase, revision: state.revision, gameId: state.gameId });
}

export function seatProjections(room, base, authority) {
  const state = room.private;
  const game = state.seat;
  const { phase, gameId } = state;
  const seats = Object.keys(game.assignments || {}).map(numberOf);
  const protectedSeats = Object.entries(game.assignments || {}).filter(([, id]) => game.protectedPlayerIds?.[id]).map(([key]) => numberOf(key));
  const common = { settings: game.settings, gameId, seats, protectedSeats, turnCount: game.selectionOrder?.length || 0,
    currentSelectionIndex: game.currentSelectionIndex || 0, cardPhaseStartedAt: game.cardPhaseStartedAt || 0, cardPhaseEndsAt: game.cardPhaseEndsAt || 0,
    lastPublicEvent: game.lastPublicEvent || null, finalRevealStartedAt: game.finalRevealStartedAt || 0, finalRevealOrder: game.finalRevealOrder || [],
    ...(phase === "finished" ? { assignments: game.assignments } : {}) };
  const participants = authority.roster.filter((item) => isPlayingMember(state, item)).map(({ id, name }) => ({ id, name }));
  const teacher = { ...base, ...authority, participants, seat: { ...game, ...common, assignments: game.assignments || {} } };
  const classroom = state.displayCovered ? { ...base, covered: true } : { ...base, covered: false, seat: common,
    ...(["finalReveal", "finished"].includes(phase) ? { participants } : {}) };
  const students = {};
  for (const [uid, { id, name }] of Object.entries(state.members || {})) {
    if (!canActAsStudent(room, uid)) continue;
    students[uid] = { ...base, participants, me: { id, name }, seat: { ...common, ownOrder: game.selectionOrder?.indexOf(id) ?? -1,
      ownSeat: ownedSeat(game, id), ...(game.playerCards?.[id] ? { ownCard: game.playerCards[id] } : {}),
      ...(game.notifications?.[id] ? { ownNotice: game.notifications[id] } : {}) } };
  }
  return { teacher, classroom, students };
}

export function visibleSeatAssignments(room, { uid, role, generation, gameId, now }) {
  const state = room?.private;
  if (!state || state.mode !== "seat" || state.phase !== "finalReveal" || state.generation !== generation || state.gameId !== gameId) return null;
  if (!(role === "student" ? room.access.students?.[uid] === true : room.access.display?.[uid] === true && !state.displayCovered)) return null;
  const game = state.seat;
  const elapsed = now - game.finalRevealStartedAt - COUNTDOWN;
  const countVisible = elapsed >= 0 ? Math.floor(elapsed / REVEAL_STEP) + 1 : 0;
  return Object.fromEntries(game.finalRevealOrder.slice(0, Math.max(0, countVisible)).map((seat) => [seatKey(seat), game.assignments[seatKey(seat)]]));
}
