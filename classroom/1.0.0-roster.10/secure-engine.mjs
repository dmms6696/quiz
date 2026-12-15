import { createHash, randomBytes, timingSafeEqual } from "./direct-crypto.mjs";
import { WORD_HOST_ACTIONS, applyWordAction, initialSecureWord, wordProjections } from "./secure-word.mjs";
import { BINGO_HOST_ACTIONS, BINGO_STUDENT_ACTIONS, applyBingoAction, initialSecureBingo, bingoProjections } from "./secure-bingo.mjs";
import { LIAR_HOST_ACTIONS, LIAR_STUDENT_ACTIONS, applyLiarAction, initialSecureLiar, liarProjections } from "./secure-liar.mjs";
import { MAFIA_HOST_ACTIONS, MAFIA_STUDENT_ACTIONS, MAFIA_GHOST_ACTIONS, applyMafiaAction, initialSecureMafia, mafiaProjections } from "./secure-mafia.mjs";
import { COMPLIMENT_HOST_ACTIONS, COMPLIMENT_STUDENT_ACTIONS, applyComplimentAction, initialSecureCompliment, complimentProjections } from "./secure-compliment.mjs";
import { CATCHMIND_HOST_ACTIONS, CATCHMIND_STUDENT_ACTIONS, applyCatchmindAction, initialSecureCatchmind, catchmindProjections } from "./secure-catchmind.mjs";
import { SEAT_HOST_ACTIONS, SEAT_STUDENT_ACTIONS, applySeatAction, initialSecureSeat, seatProjections } from "./secure-seat.mjs";
import { MEMORY_HOST_ACTIONS, MEMORY_STUDENT_ACTIONS, applyMemoryAction, initialSecureMemory, memoryProjections, prepareMemoryPlayer } from "./secure-memory.mjs";
import { addAvatarProjections, reserveAvatar } from "./secure-avatars.mjs";
import { MAX_MEMBERS, canActAsStudent, enrollRosterStudent, isPlayingMember, memberKeyOf, presentMembers, replaceRecoveryCode,
  rosterRoundStarts, safeName, setStudentAccess, studentUidOf } from "./secure-enrollment.mjs";

export const PROTOCOL = 2;
export const SECURE_MODES = Object.freeze(["quiz", "word", "bingo", "liar", "mafia", "compliment", "catchmind", "seat", "memory"]);
const LEASE_MS = 30000;
const MAX_RECEIPTS = 180;
const DEFAULT_LIMIT = 20;
const DISPLAY_POLICIES = new Set(["normal", "personal", "participation"]);
const QUIZ_HOST_ACTIONS = new Set(["startQuiz", "restartQuestion", "finishQuiz", "deleteQuestion", "reveal", "next", "settings", "resetQuiz"]);
const STUDENT_ACTIONS = new Set(["submitQuestion", "answer", "submitWord", "reserveAvatar", ...BINGO_STUDENT_ACTIONS, ...LIAR_STUDENT_ACTIONS, ...MAFIA_STUDENT_ACTIONS, ...COMPLIMENT_STUDENT_ACTIONS, ...CATCHMIND_STUDENT_ACTIONS, ...SEAT_STUDENT_ACTIONS, ...MEMORY_STUDENT_ACTIONS]);
const HOST_ACTIONS = new Set([...QUIZ_HOST_ACTIONS, ...WORD_HOST_ACTIONS, ...BINGO_HOST_ACTIONS, ...LIAR_HOST_ACTIONS, ...MAFIA_HOST_ACTIONS, ...COMPLIMENT_HOST_ACTIONS, ...CATCHMIND_HOST_ACTIONS, ...SEAT_HOST_ACTIONS, ...MEMORY_HOST_ACTIONS, "switchMode", "lockEntry", "coverDisplay", "renameStudent", "removeStudent", "allowStudent", "issueRecovery"]);
const ALL_ACTIONS = new Set(["createRoom", "acquire", "renew", "release", "join", "joinDisplay", ...STUDENT_ACTIONS, ...HOST_ACTIONS]);
const MODE_INITIALIZERS = Object.freeze({ word: initialSecureWord, bingo: initialSecureBingo, liar: initialSecureLiar, mafia: initialSecureMafia, compliment: initialSecureCompliment, catchmind: initialSecureCatchmind, seat: initialSecureSeat, memory: initialSecureMemory });
const isKey = (value) => typeof value === "string" && /^[\w-]{1,128}$/.test(value) && value !== "prototype" && !Object.hasOwn(Object.prototype, value);
const isSecret = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const clean = (value, limit) => {
  const text = typeof value === "string" ? value.trim().replace(/\s+/gu, " ") : "";
  return text && text.length <= limit ? text : "";
};
const normalize = (value) => String(value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/gu, "");

function fail(code) { return { error: code }; }
function sameDigest(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false;
  const encode = new TextEncoder();
  return timingSafeEqual(encode.encode(a), encode.encode(b));
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}
function boundedInt(value, minimum, maximum) {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

export function prepareCommand(actor, request, now = Date.now(), random = (count) => randomBytes(count).toString("base64url")) {
  if (!isKey(actor?.uid)) return fail("unauthenticated");
  if (!request || request.protocol !== PROTOCOL) return fail("protocol");
  if (typeof request.roomCode !== "string" || !/^[A-Z0-9]{1,8}$/.test(request.roomCode)
    || !isKey(request.requestId) || !ALL_ACTIONS.has(request.action)) return fail("invalid");
  if (request.payload != null && (Array.isArray(request.payload) || typeof request.payload !== "object")) return fail("invalid");
  // Generated identifiers stay stable when RTDB retries a transaction.
  const seeds = { generation: random(18), id: random(18), gameId: random(18), order: random(32) };
  const key = digest(`${actor.uid}:request:${request.requestId}`);
  const fingerprint = digest(JSON.stringify(canonical(request)));
  return { command: { actor, request, now, seeds, key, fingerprint } };
}

function createState(owner, generation, mode) {
  return {
    access: { hostUid: owner },
    private: {
      generation, mode, phase: "waiting", revision: 0, controlRevision: 0, epoch: 0, gameId: "",
      options: { timeLimit: DEFAULT_LIMIT, quota: 3, randomOrder: true, allowOwn: true, autoReveal: true, policy: "normal" },
      displayCovered: false, locked: false, ...(MODE_INITIALIZERS[mode] ? { [mode]: MODE_INITIALIZERS[mode]() } : {})
    }
  };
}

function liveLease(state, now) {
  return state.lease?.expiresAt > now;
}

function verifyHost(room, command) {
  const { actor, request, now } = command;
  if (!actor.teacher || room.access.hostUid !== actor.uid) return "forbidden";
  const state = room.private;
  if (!liveLease(state, now)) return "expired";
  if (request.epoch !== state.epoch || !isSecret(request.leaseToken) || !sameDigest(digest(request.leaseToken), state.lease.hash)) return "stale-host";
  return "";
}

function expectedPhase(state, request) {
  return request.gameId === state.gameId && request.revision === state.revision;
}

function questionBody(payload) {
  const question = clean(payload.question, 160);
  if (!question) return null;
  if (payload.type === "short") {
    const correctAnswer = clean(payload.correctAnswer, 80);
    return correctAnswer ? { type: "short", question, correctAnswer } : null;
  }
  if (payload.type !== "choice" || !Array.isArray(payload.choices) || payload.choices.length !== 4 || !boundedInt(payload.correctIndex, 0, 3)) return null;
  const choices = payload.choices.map((value) => clean(value, 80));
  if (choices.some((value) => !value) || new Set(choices.map(normalize)).size !== 4) return null;
  return { type: "choice", question, choices, correctIndex: payload.correctIndex };
}

function activeQuestion(state) {
  return state.order?.[state.index];
}

function sortedRanking(state) {
  return Object.values(state.members || {}).filter((member) => isPlayingMember(state, member)).map(({ id, name, score }) => ({ id, name, score }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, "ko") || a.id.localeCompare(b.id));
}

function publicQuestion(question) {
  if (!question) return null;
  return { id: question.id, type: question.type, question: question.question, authorId: question.authorId, authorName: question.authorName,
    ...(question.type === "choice" ? { choices: question.choices } : {}) };
}

export function renderProjections(room) {
  renderGameProjections(room);
  const state = room.private;
  if (!state.rosterId) return;
  room.projections.students = Object.fromEntries(Object.entries(room.projections.students || {}).flatMap(([key, view]) => {
    const uid = studentUidOf(room, key);
    if (!uid || !canActAsStudent(room, key)) return [];
    const studentView = isPlayingMember(state, state.members[key]) ? view : {
      mode: state.mode, generation: state.generation, gameId: state.gameId, revision: state.revision,
      phase: state.phase, me: view.me, notInRound: true
    };
    return [[uid, studentView]];
  }));
}

function renderGameProjections(room) {
  const state = room.private;
  const members = Object.entries(state.members || {});
  const roster = members.map(([, { id, name, removed }]) => ({ id, name, removed: Boolean(removed) }));
  const scorePublic = state.options.policy === "normal" && ["result", "finished"].includes(state.phase);
  const question = state.questions?.[activeQuestion(state)];
  const revealed = state.phase === "result";
  const base = {
    protocol: PROTOCOL, generation: state.generation, mode: state.mode, gameId: state.gameId, phase: state.phase,
    revision: state.revision, policy: state.options.policy,
    studentCount: roster.filter((member) => isPlayingMember(state, member)).length, questionCount: Object.keys(state.questions || {}).length
  };
  const authority = { roster, epoch: state.epoch, controlRevision: state.controlRevision,
    leaseExpiresAt: state.lease?.expiresAt || 0, locked: state.locked, covered: state.displayCovered,
    ...(state.rosterId ? { rosterRestricted: true, ...(state.roundMembers ? { roundIds: Object.keys(state.roundMembers) } : {}) } : {}) };
  if (state.mode === "word") {
    room.projections = wordProjections(room, base, authority);
    return;
  }
  if (state.mode === "bingo") {
    room.projections = bingoProjections(room, base, authority);
    return;
  }
  if (state.mode === "liar") {
    room.projections = liarProjections(room, base, authority);
    return;
  }
  if (state.mode === "mafia") {
    room.projections = mafiaProjections(room, base, authority);
    return;
  }
  if (state.mode === "compliment") {
    room.projections = complimentProjections(room, base, authority);
    return;
  }
  if (state.mode === "catchmind") {
    room.projections = catchmindProjections(room, base, authority);
    return;
  }
  if (state.mode === "seat") {
    room.projections = seatProjections(room, base, authority);
    return;
  }
  if (state.mode === "memory") {
    room.projections = memoryProjections(room, base, authority);
    return;
  }
  let play = {};
  if (question && ["playing", "result"].includes(state.phase)) {
    play = { currentQuestion: publicQuestion(question), number: state.index + 1, deadline: state.deadline, timeLimit: state.options.timeLimit };
    if (revealed) {
      const answers = Object.values(state.answers?.[question.id] || {});
      play.answerCount = answers.length;
      if (question.type === "choice") {
        play.correctIndex = question.correctIndex;
        play.optionCounts = question.choices.map((_, index) => answers.filter((answer) => answer.selectedIndex === index).length);
      } else play.correctAnswer = question.correctAnswer;
      if (state.options.policy === "normal") {
        play.questionRanking = members.filter(([uid, member]) => !member.removed && state.answers?.[question.id]?.[uid])
          .map(([uid, { id, name }]) => ({ id, name, points: state.answers[question.id][uid].points, responseTime: state.answers[question.id][uid].responseTime }));
      }
    }
  }
  const shared = { ...base, ...play, ...(scorePublic ? { ranking: sortedRanking(state) } : {}) };
  const teacher = {
    ...shared, ...authority,
    options: state.options, submissions: Object.values(state.questions || {}), totals: sortedRanking(state),
    currentAnswers: question ? members.filter(([uid]) => state.answers?.[question.id]?.[uid])
      .map(([uid, { id, name }]) => ({ id, name, ...state.answers[question.id][uid] })) : []
  };
  const classroom = state.displayCovered ? { ...base, covered: true } : { ...shared, covered: false };
  const students = {};
  for (const [uid, member] of members) {
    if (member.removed || !canActAsStudent(room, uid)) continue;
    const answer = question && state.answers?.[question.id]?.[uid];
    const ownQuestions = Object.values(state.questions || {}).filter((item) => item.authorId === member.id);
    students[uid] = { ...shared, me: { id: member.id, name: member.name }, myQuestions: ownQuestions, quota: state.options.quota, allowOwn: state.options.allowOwn };
    if (answer) students[uid].myAnswer = revealed ? answer : { submitted: true };
    if (state.options.policy !== "participation" && ["result", "finished"].includes(state.phase)) students[uid].myScore = member.score;
    if (state.phase === "finished" && state.options.policy !== "participation") {
      students[uid].myReview = Object.keys(state.published || {}).flatMap((id) => {
        const item = state.questions?.[id];
        const chosen = state.answers?.[id]?.[uid];
        if (!item || !chosen || chosen.correct) return [];
        return [{ question: publicQuestion(item), answer: chosen,
          ...(item.type === "short" ? { correctAnswer: item.correctAnswer } : { correctIndex: item.correctIndex }) }];
      });
    }
  }
  room.projections = { classroom, teacher, students };
}

function remember(room, command, response) {
  const state = room.private;
  if (["waiting", "collecting", "memoryReady"].includes(state.phase)) delete state.roundMembers;
  state.receipts ||= {};
  state.receiptIndex = (state.receiptIndex || 0) + 1;
  state.receipts[command.key] = { fingerprint: command.fingerprint, response, sequence: state.receiptIndex };
  const ordered = Object.entries(state.receipts).sort((a, b) => b[1].sequence - a[1].sequence);
  state.receipts = Object.fromEntries(ordered.slice(0, MAX_RECEIPTS));
  renderProjections(room);
  addAvatarProjections(room);
  return { room, response };
}

function priorResponse(state, command) {
  const receipt = state.receipts?.[command.key];
  if (!receipt) return null;
  return receipt.fingerprint === command.fingerprint ? { response: receipt.response } : fail("request-conflict");
}

export function applyCommand(original, command) {
  const { actor, request, seeds, now } = command;
  const { action, payload = {} } = request;
  if (action === "createRoom") {
    const mode = payload?.mode ?? "quiz";
    if (!actor.teacher || !SECURE_MODES.includes(mode)) return fail("forbidden");
    if (original) return original.access.hostUid === actor.uid ? priorResponse(original.private, command) || fail("room-exists") : fail("room-exists");
    if (!isSecret(payload?.displaySecret)) return fail("invalid");
    if (command.rosters && !command.rosters.has(payload?.rosterId)) return fail("roster-selection");
    const room = createState(actor.uid, seeds.generation, mode);
    if (command.rosters) room.private.rosterId = payload.rosterId;
    room.private.displayHash = digest(payload.displaySecret);
    return remember(room, command, { generation: seeds.generation, gameId: "", revision: 0, controlRevision: 0 });
  }
  if (!original?.private || request.generation !== original.private.generation) return fail("room");
  const room = structuredClone(original);
  const state = room.private;
  const arguments_ = payload || {};
  const memberKey = memberKeyOf(room, actor.uid);
  const member = state.members?.[memberKey];
  if (member?.removed && (action === "join" || STUDENT_ACTIONS.has(action))) {
    return fail(action === "join" ? "entry-locked" : "forbidden");
  }

  if (action === "acquire") {
    if (!actor.teacher || room.access.hostUid !== actor.uid) return fail("forbidden");
    if (!isSecret(arguments_.leaseToken)) return fail("invalid");
    const receipt = priorResponse(state, command);
    if (receipt) return receipt.error ? receipt : receipt.response.epoch === state.epoch && liveLease(state, now) ? receipt : fail("stale-host");
    if (arguments_.expectedEpoch !== state.epoch) return fail("stale-host");
    const resumesCurrentLease = isSecret(arguments_.resumeToken) && sameDigest(digest(arguments_.resumeToken), state.lease?.hash);
    if (liveLease(state, now) && arguments_.takeover !== true && !resumesCurrentLease) return fail("host-busy");
    state.epoch += 1;
    state.lease = { hash: digest(arguments_.leaseToken), expiresAt: now + LEASE_MS };
    return remember(room, command, { epoch: state.epoch, expiresAt: state.lease.expiresAt });
  }

  if (action === "renew" || action === "release" || HOST_ACTIONS.has(action)) {
    const issue = verifyHost(room, command);
    if (issue) return fail(issue);
  }
  if (action === "join" && state.rosterId) {
    if (!actor.anonymous || actor.uid === room.access.hostUid || room.access.display?.[actor.uid]) return fail("forbidden");
    const enrolled = enrollRosterStudent(room, command);
    if (enrolled.error) return enrolled;
    const playerAdded = state.mode === "memory" && state.phase === "memoryReady"
      && prepareMemoryPlayer(state.memory, state.members[enrolled.response.studentId], seeds.order);
    return enrolled.updated || playerAdded ? remember(room, command, enrolled.response) : { response: enrolled.response };
  }
  if (STUDENT_ACTIONS.has(action) && state.rosterId) {
    const advances = ["advanceMemory", "advanceSeatTimer", "finishSeatTimer"].includes(action);
    const observing = advances && (room.access.hostUid === actor.uid || room.access.display?.[actor.uid] === true);
    if (!observing && (!member || !canActAsStudent(room, memberKey))) return fail("forbidden");
    if (member && !isPlayingMember(state, member) && action !== "reserveAvatar") return fail("not-in-round");
    if (member) command = { ...command, actor: { ...actor, uid: memberKey } };
  }
  const prior = priorResponse(state, command);
  if (prior) return prior;

  if (action === "renew") {
    state.lease.expiresAt = now + LEASE_MS;
    return remember(room, command, { epoch: state.epoch, expiresAt: state.lease.expiresAt });
  }
  if (action === "release") {
    delete state.lease;
    state.epoch += 1;
    return remember(room, command, { epoch: state.epoch });
  }
  if (action === "joinDisplay") {
    if (actor.uid === room.access.hostUid || member || !isSecret(arguments_.displaySecret)
      || !sameDigest(digest(arguments_.displaySecret), state.displayHash)) return fail("forbidden");
    if (room.access.display?.[actor.uid]) return { response: { role: "display" } };
    if (Object.keys(room.access.display || {}).length >= 8) return fail("capacity");
    room.access.display ||= {};
    room.access.display[actor.uid] = true;
    return remember(room, command, { role: "display" });
  }
  if (action === "join") {
    if (actor.uid === room.access.hostUid || room.access.display?.[actor.uid]) return fail("forbidden");
    state.members ||= {};
    const existing = state.members[actor.uid];
    if (existing) {
      if (existing.removed) return fail("entry-locked");
      const response = { studentId: existing.id, name: existing.name };
      if (room.access.studentIds?.[actor.uid] === existing.id) return { response };
      room.access.studentIds ||= {};
      room.access.studentIds[actor.uid] = existing.id;
      return remember(room, command, response);
    }
    if (state.locked) return fail("entry-locked");
    if (Object.keys(state.members).length >= MAX_MEMBERS) return fail("capacity");
    const name = safeName(arguments_.name);
    if (!name) return fail("name");
    state.claims ||= {};
    if (state.claims[name.key]) return fail("duplicate-name");
    state.claims[name.key] = actor.uid;
    state.members[actor.uid] = { id: seeds.id, name: name.name, score: 0 };
    room.access.students ||= {};
    room.access.students[actor.uid] = true;
    room.access.studentIds ||= {};
    room.access.studentIds[actor.uid] = seeds.id;
    return remember(room, command, { studentId: seeds.id, name: name.name });
  }

  // Live ghost actions belong to the game, not to the current day/night phase.
  if (MAFIA_GHOST_ACTIONS.has(action) ? request.gameId !== state.gameId : !expectedPhase(state, request)) return fail("phase");
  if (state.rosterId && rosterRoundStarts.get(action) === state.mode) {
    if (!Array.isArray(command.presentIds)) return fail("unavailable");
    let eligible = presentMembers(state, command);
    if (state.mode === "bingo") eligible = eligible.filter(({ id }) => state.bingo?.boards?.[id]);
    if (state.mode === "memory") eligible = eligible.filter(({ id }) => state.memory?.players?.[id]);
    if (!eligible.length) return fail("no-online-students");
    state.roundMembers = Object.fromEntries(eligible.map(({ id }) => [id, true]));
  }
  if (action === "reserveAvatar") {
    const reserved = reserveAvatar(room, command.actor.uid, arguments_.avatarId);
    return reserved.error ? reserved : remember(room, command, reserved);
  }
  if (WORD_HOST_ACTIONS.has(action) || action === "submitWord") {
    return state.mode === "word" ? applyWordAction(room, command, arguments_, remember) : fail("invalid");
  }
  if (BINGO_HOST_ACTIONS.has(action) || BINGO_STUDENT_ACTIONS.has(action)) {
    return state.mode === "bingo" ? applyBingoAction(room, command, arguments_, remember) : fail("invalid");
  }
  if (LIAR_HOST_ACTIONS.has(action) || LIAR_STUDENT_ACTIONS.has(action)) {
    return state.mode === "liar" ? applyLiarAction(room, command, arguments_, remember) : fail("invalid");
  }
  if (MAFIA_HOST_ACTIONS.has(action) || MAFIA_STUDENT_ACTIONS.has(action)) {
    return state.mode === "mafia" ? applyMafiaAction(room, command, arguments_, remember) : fail("invalid");
  }
  if (COMPLIMENT_HOST_ACTIONS.has(action) || COMPLIMENT_STUDENT_ACTIONS.has(action)) {
    return state.mode === "compliment" ? applyComplimentAction(room, command, arguments_, remember) : fail("invalid");
  }
  if (CATCHMIND_HOST_ACTIONS.has(action) || CATCHMIND_STUDENT_ACTIONS.has(action)) {
    return state.mode === "catchmind" ? applyCatchmindAction(room, command, arguments_, remember) : fail("invalid");
  }
  if (SEAT_HOST_ACTIONS.has(action) || SEAT_STUDENT_ACTIONS.has(action)) {
    return state.mode === "seat" ? applySeatAction(room, command, arguments_, remember) : fail("invalid");
  }
  if (MEMORY_HOST_ACTIONS.has(action) || MEMORY_STUDENT_ACTIONS.has(action)) {
    return state.mode === "memory" ? applyMemoryAction(room, command, arguments_, remember) : fail("invalid");
  }
  if (state.mode !== "quiz" && (QUIZ_HOST_ACTIONS.has(action) || ["submitQuestion", "answer"].includes(action))) return fail("invalid");
  if (HOST_ACTIONS.has(action)) return hostMutation(room, command, arguments_);
  if (action === "submitQuestion" || action === "answer") return studentMutation(room, command, arguments_);
  return fail("invalid");
}

function hostMutation(room, command, input) {
  const state = room.private;
  const { now, seeds, request: { action } } = command;
  if (action === "switchMode") {
    if (state.phase !== "waiting" || !SECURE_MODES.includes(input.mode)) return fail("phase");
    if (state.mode === input.mode) return { response: { mode: state.mode, revision: state.revision } };
    state.mode = input.mode;
    if (MODE_INITIALIZERS[input.mode]) state[input.mode] ||= MODE_INITIALIZERS[input.mode]();
    state.gameId = "";
    state.revision += 1;
    return remember(room, command, { mode: state.mode, phase: state.phase, revision: state.revision, gameId: "" });
  } else if (action === "settings") {
    if (state.phase !== "waiting") return fail("phase");
    if (!boundedInt(input.timeLimit, 5, 120) || !boundedInt(input.quota, 1, 10)
      || !DISPLAY_POLICIES.has(input.policy) || typeof input.randomOrder !== "boolean" || typeof input.allowOwn !== "boolean") return fail("invalid");
    if (input.autoReveal !== undefined && typeof input.autoReveal !== "boolean") return fail("invalid");
    state.options = { timeLimit: input.timeLimit, quota: input.quota, randomOrder: input.randomOrder,
      allowOwn: input.allowOwn, autoReveal: input.autoReveal ?? true, policy: input.policy };
  } else if (action === "deleteQuestion") {
    if (state.phase !== "waiting" || !isKey(input.questionId) || !state.questions?.[input.questionId]) return fail("phase");
    delete state.questions[input.questionId];
    return remember(room, command, { revision: state.revision, gameId: state.gameId });
  } else if (action === "lockEntry" || action === "coverDisplay") {
    if (typeof input.enabled !== "boolean") return fail("invalid");
    if (command.request.controlRevision !== state.controlRevision) return fail("stale-control");
    state[action === "lockEntry" ? "locked" : "displayCovered"] = input.enabled;
    state.controlRevision += 1;
    return remember(room, command, { revision: state.revision, controlRevision: state.controlRevision, gameId: state.gameId });
  } else if (action === "issueRecovery") {
    if (!state.rosterId || command.request.controlRevision !== state.controlRevision) return fail("stale-control");
    const member = Object.values(state.members || {}).find(({ id, removed }) => id === input.studentId && !removed);
    if (!member || !replaceRecoveryCode(state, member, input.code)) return fail("invalid");
    state.controlRevision += 1;
    return remember(room, command, { issued: true, controlRevision: state.controlRevision });
  } else if (["renameStudent", "removeStudent", "allowStudent"].includes(action)) {
    if (state.phase !== "waiting") return fail("phase");
    if (command.request.controlRevision !== state.controlRevision) return fail("stale-control");
    const target = Object.entries(state.members || {}).find(([, member]) => member.id === input.studentId);
    if (!target) return fail("invalid");
    const [uid, member] = target;
    if (action === "renameStudent") {
      if (state.rosterId) return fail("fixed-name");
      const name = safeName(input.name);
      if (!name) return fail("name");
      const owner = state.claims?.[name.key];
      if (owner && owner !== uid) return fail("duplicate-name");
      const oldKey = safeName(member.name)?.key;
      if (oldKey && oldKey !== name.key) delete state.claims[oldKey];
      state.claims[name.key] = uid;
      member.name = name.name;
    } else {
      member.removed = action === "removeStudent";
      setStudentAccess(room, uid, member);
      if (member.removed) delete member.avatarId;
    }
    state.controlRevision += 1;
    return remember(room, command, { revision: state.revision, controlRevision: state.controlRevision, gameId: state.gameId });
  } else if (action === "resetQuiz") {
    if (input.confirmed !== true) return fail("invalid");
    for (const member of Object.values(state.members || {})) member.score = 0;
    for (const key of ["index", "order", "startedAt", "deadline", "answers", "published"]) delete state[key];
    Object.assign(state, { gameId: "", phase: "waiting" });
  } else if (action === "startQuiz") {
    if (state.phase !== "waiting") return fail("phase");
    const questions = Object.values(state.questions || {});
    if (!questions.length) return fail("empty");
    const orderValue = (id) => digest(`${seeds.order}:${id}`);
    questions.sort(state.options.randomOrder
      ? (a, b) => orderValue(a.id).localeCompare(orderValue(b.id))
      : (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    for (const member of Object.values(state.members || {})) member.score = 0;
    Object.assign(state, { gameId: seeds.gameId, phase: "playing", index: 0, order: questions.map(({ id }) => id), startedAt: now, deadline: now + state.options.timeLimit * 1000 });
    delete state.answers;
    delete state.published;
  } else if (action === "restartQuestion") {
    if (!["playing", "result"].includes(state.phase)) return fail("phase");
    Object.assign(state, { phase: "playing", startedAt: now, deadline: now + state.options.timeLimit * 1000 });
  } else if (action === "finishQuiz") {
    if (state.phase === "finished") return fail("phase");
    state.phase = "finished";
  } else if (action === "reveal") {
    if (state.phase !== "playing") return fail("phase");
    if (input.automatic === true && (!state.options.autoReveal || now < state.deadline)) return fail("phase");
    state.phase = "result";
    state.published ||= {};
    state.published[activeQuestion(state)] = true;
  } else if (action === "next") {
    if (state.phase !== "result") return fail("phase");
    if (state.index + 1 >= state.order.length) state.phase = "finished";
    else Object.assign(state, { phase: "playing", index: state.index + 1, startedAt: now, deadline: now + state.options.timeLimit * 1000 });
  } else return fail("invalid");
  state.revision += 1;
  return remember(room, command, { revision: state.revision, gameId: state.gameId, phase: state.phase });
}

function studentMutation(room, command, input) {
  const state = room.private;
  const { actor, now, receivedAt = now, seeds, request: { action } } = command;
  const member = state.members?.[actor.uid];
  if (!member || !canActAsStudent(room, actor.uid)) return fail("forbidden");
  if (action === "submitQuestion") {
    if (state.phase !== "waiting") return fail("phase");
    const data = questionBody(input);
    if (!data) return fail("invalid");
    state.questions ||= {};
    const editing = input.id != null;
    if (editing && !isKey(input.id)) return fail("invalid");
    const old = editing ? state.questions[input.id] : null;
    if (editing && old?.authorId !== member.id) return fail("forbidden");
    const owned = Object.values(state.questions).filter((question) => question.authorId === member.id).length;
    if (!editing && owned >= state.options.quota) return fail("quota");
    const id = old?.id || digest(`question:${state.generation}:${command.key}`).slice(0, 32);
    if (!editing && state.questions[id]) return fail("request-conflict");
    state.questions[id] = { ...data, id, authorId: member.id, authorName: member.name, createdAt: old?.createdAt ?? now };
    return remember(room, command, { questionId: id });
  }
  const arrival = Math.min(receivedAt, now);
  if (state.phase !== "playing" || arrival >= state.deadline || arrival < state.startedAt) return fail("closed");
  const id = activeQuestion(state);
  if (input.questionId !== id) return fail("phase");
  const question = state.questions[id];
  if (state.answers?.[id]?.[actor.uid]) return fail("already-answered");
  const text = question.type === "short" ? clean(input.text, 80) : "";
  if (question.type === "short" ? !text : !boundedInt(input.selectedIndex, 0, 3)) return fail("invalid");
  const own = question.authorId === member.id;
  const correct = (state.options.allowOwn || !own) && (question.type === "short" ? normalize(text) === normalize(question.correctAnswer) : input.selectedIndex === question.correctIndex);
  const elapsed = arrival - state.startedAt;
  const points = correct ? Math.round(500 + (1 - elapsed / (state.options.timeLimit * 1000)) * 500) : 0;
  state.answers ||= {};
  state.answers[id] ||= {};
  state.answers[id][actor.uid] = { correct, points, responseTime: Math.round(elapsed / 100) / 10, ...(question.type === "short" ? { text } : { selectedIndex: input.selectedIndex }) };
  member.score += points;
  // A receipt confirms submission, not grading: checking its body cannot reveal the answer.
  return remember(room, command, { submitted: true });
}
