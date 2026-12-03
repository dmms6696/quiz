import { createHash } from "./direct-crypto.mjs";
import { canActAsStudent, isPlayingMember } from "./secure-enrollment.mjs";

const fail = (error) => ({ error });
const integer = (value, low, high) => Number.isSafeInteger(value) && value >= low && value <= high;
const clean = (value, limit) => {
  const text = typeof value === "string" ? value.trim().replace(/\s+/gu, " ") : "";
  return text.length <= limit ? text : "";
};
const canonical = (value) => value.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
const stableOrder = (seed, id) => createHash("sha256").update(seed + ":" + id).digest("hex");
const turn = (bingo) => bingo.turnOrder?.[bingo.currentTurnIndex];
const clearMarks = (bingo) => { for (const board of Object.values(bingo.boards || {})) delete board.marks; };

export const BINGO_HOST_ACTIONS = new Set(["bingoSettings", "startBingo", "reviewBingoCall", "bingoNextTurn", "bingoUnmark", "reviewBingoClaim", "finishBingo", "resetBingo"]);
export const BINGO_STUDENT_ACTIONS = new Set(["submitBingoBoard", "submitBingoCall", "setBingoMark", "claimBingo"]);
export function initialSecureBingo() { return { settings: { size: 3 } }; }

function completedLines(board) {
  if (!board) return 0;
  const size = board.size;
  const row = (n) => Array.from({ length: size }, (_, i) => n * size + i);
  const column = (n) => Array.from({ length: size }, (_, i) => i * size + n);
  const marked = (line) => line.every((index) => board.marks?.[index] === true);
  let count = Number(marked(Array.from({ length: size }, (_, i) => i * (size + 1))))
    + Number(marked(Array.from({ length: size }, (_, i) => (i + 1) * (size - 1))));
  for (let i = 0; i < size; ++i) count += Number(marked(row(i))) + Number(marked(column(i)));
  return count;
}

export function applyBingoAction(room, command, input, remember) {
  const { actor, now, seeds, request: { action } } = command;
  const state = room.private;
  const bingo = state.bingo;
  const size = bingo.settings.size;
  const member = state.members?.[actor.uid];
  const id = member?.id;
  const board = bingo.boards?.[id];
  const call = bingo.currentCall;
  const playing = state.phase === "bingoPlaying";
  const waiting = state.phase === "waiting";
  const validMember = member && !member.removed && canActAsStudent(room, actor.uid);
  const write = (body = {}) => remember(room, command, body);
  if (BINGO_STUDENT_ACTIONS.has(action) && !validMember) return fail("forbidden");

  if (action === "submitBingoBoard") {
    if (!waiting || input.size !== size) return fail("phase");
    if (!Array.isArray(input.cells) || input.cells.length !== size * size) return fail("invalid");
    const cells = input.cells.map((value) => clean(value, 40));
    if (cells.some((cell) => !cell) || new Set(cells.map(canonical)).size !== cells.length) return fail("invalid");
    bingo.boards ||= {};
    bingo.boards[id] = { studentId: id, name: member.name, size, cells, submittedAt: board?.submittedAt || now, updatedAt: now };
    return write({ submitted: true });
  }
  if (action === "submitBingoCall") {
    if (!playing || turn(bingo) !== id || call) return fail("phase");
    const concept = clean(input.concept, 60);
    const explanation = clean(input.explanation, 300);
    if (!concept || !explanation) return fail("invalid");
    bingo.currentCall = { callId: seeds.id, studentId: id, name: member.name, concept, explanation, submittedAt: now };
  } else if (action === "setBingoMark") {
    if (!playing || !board || !bingo.turnOrder?.includes(id) || bingo.winners?.[id]) return fail("phase");
    if (!integer(input.index, 0, size * size - 1) || typeof input.marked !== "boolean") return fail("invalid");
    if (input.marked && !call?.approvedAt) return fail("bingo-approval");
    board.marks = Object.fromEntries(Object.entries(board.marks || {}));
    if (input.marked) board.marks[input.index] = true;
    else delete board.marks[input.index];
    return write({ marked: input.marked });
  } else if (action === "claimBingo") {
    if (!playing || !board || !bingo.turnOrder?.includes(id) || bingo.claims?.[id] || bingo.winners?.[id]) return fail("phase");
    const lineCount = completedLines(board);
    if (!lineCount) return fail("bingo-line");
    bingo.claims ||= {};
    bingo.claims[id] = { studentId: id, name: member.name, lineCount, claimedAt: now };
    return write({ submitted: true });
  } else if (action === "bingoSettings") {
    if (!waiting) return fail("phase");
    if (!integer(input.size, 3, 6) || !Array.isArray(input.concepts) || input.concepts.length > 80) return fail("invalid");
    const concepts = input.concepts.map((value) => clean(value, 40));
    if (concepts.some((concept) => !concept) || new Set(concepts.map(canonical)).size !== concepts.length) return fail("invalid");
    if (input.size !== size && Object.keys(bingo.boards || {}).length) {
      if (input.confirmed !== true || input.boardCount !== Object.keys(bingo.boards).length) return fail("phase");
      delete bingo.boards;
    }
    bingo.settings = { size: input.size, concepts };
  } else if (action === "startBingo") {
    if (!waiting) return fail("phase");
    const players = Object.values(state.members || {}).filter((item) => isPlayingMember(state, item) && bingo.boards?.[item.id]).map((item) => item.id);
    if (!players.length) return fail("empty");
    state.phase = "bingoPlaying";
    state.gameId = seeds.gameId;
    bingo.turnOrder = players.sort((a, b) => stableOrder(seeds.order, a).localeCompare(stableOrder(seeds.order, b)));
    bingo.currentTurnIndex = 0;
    bingo.startedAt = now;
    clearMarks(bingo);
  } else if (action === "reviewBingoCall") {
    if (!playing || !call || call.approvedAt || call.callId !== input.callId) return fail("phase");
    if (typeof input.approved !== "boolean") return fail("invalid");
    if (input.approved) {
      call.approvedAt = now;
      bingo.calls ||= {};
      bingo.calls[call.callId] = { ...call };
    } else delete bingo.currentCall;
  } else if (action === "bingoNextTurn") {
    if (!playing || (!call?.approvedAt && input.skip !== true)) return fail("bingo-approval");
    bingo.currentTurnIndex = (bingo.currentTurnIndex + 1) % bingo.turnOrder.length;
    delete bingo.currentCall;
  } else if (action === "bingoUnmark") {
    const target = Object.values(bingo.boards || {}).find((item) => item.studentId === input.studentId);
    if (!playing || !target || !integer(input.index, 0, size * size - 1) || !target.marks?.[input.index]) return fail("invalid");
    target.marks = Object.fromEntries(Object.entries(target.marks));
    delete target.marks[input.index];
    if (bingo.claims) delete bingo.claims[input.studentId];
    if (bingo.winners) delete bingo.winners[input.studentId];
    return write({ marked: false });
  } else if (action === "reviewBingoClaim") {
    const target = Object.values(bingo.boards || {}).find((item) => item.studentId === input.studentId);
    const claim = target && bingo.claims?.[target.studentId];
    if (!playing || !claim || typeof input.approved !== "boolean") return fail("phase");
    if (input.approved) {
      const lineCount = completedLines(target);
      if (!lineCount) return fail("bingo-line");
      bingo.winners ||= {};
      const rank = Math.max(0, ...Object.values(bingo.winners).map((item) => item.rank)) + 1;
      bingo.winners[target.studentId] = { studentId: target.studentId, name: target.name, rank, lineCount, approvedAt: now };
    }
    delete bingo.claims[target.studentId];
    return write({ approved: input.approved });
  } else if (action === "finishBingo") {
    if (!playing || input.confirmed !== true) return fail("phase");
    state.phase = "finished";
    bingo.finishedAt = now;
  } else if (action === "resetBingo") {
    if (input.confirmed !== true) return fail("invalid");
    clearMarks(bingo);
    state.bingo = { settings: bingo.settings, ...(bingo.boards ? { boards: bingo.boards } : {}) };
    state.phase = "waiting";
    state.gameId = "";
  } else return fail("invalid");
  state.revision += 1;
  return write({ phase: state.phase, revision: state.revision, gameId: state.gameId });
}

export function bingoProjections(room, base, authority) {
  const state = room.private;
  const bingo = state.bingo;
  const call = bingo.currentCall;
  const publicCall = !call || call.approvedAt ? call : { callId: call.callId, studentId: call.studentId, name: call.name };
  const participants = authority.roster.filter((item) => isPlayingMember(state, item));
  const shared = { settings: bingo.settings, gameId: state.gameId, turnOrder: bingo.turnOrder,
    currentTurnIndex: bingo.currentTurnIndex, currentCall: publicCall, calls: bingo.calls, winners: bingo.winners,
    boardCount: Object.keys(bingo.boards || {}).length };
  const cleaned = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
  return {
    classroom: state.displayCovered ? { ...base, covered: true } : { ...base, participants, covered: false, bingo: cleaned(shared) },
    teacher: { ...base, ...authority, bingo: cleaned({ ...shared, boards: bingo.boards, claims: bingo.claims, currentCall: call }) },
    students: Object.fromEntries(Object.entries(state.members || {}).flatMap(([uid, member]) => {
      if (member.removed || !canActAsStudent(room, uid)) return [];
      const board = bingo.boards?.[member.id];
      const claim = bingo.claims?.[member.id];
      return [[uid, { ...base, participants, me: { id: member.id, name: member.name },
        bingo: cleaned({ ...shared, currentCall: call?.studentId === member.id ? call : publicCall,
          ...(board ? { boards: { [member.id]: board } } : {}), ...(claim ? { claims: { [member.id]: claim } } : {}) }) }]];
    }))
  };
}
