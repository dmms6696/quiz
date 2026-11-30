import { createHash } from "./direct-crypto.mjs";
import { canActAsStudent, isPlayingMember } from "./secure-enrollment.mjs";

const fail = (error) => ({ error });
const clean = (value) => {
  const text = typeof value === "string" ? value.trim().replace(/\s+/gu, " ") : "";
  return text.length <= 30 ? text : "";
};
const ordered = (seed, text) => createHash("sha256").update(seed + ":" + text).digest("hex");
export const LIAR_HOST_ACTIONS = new Set(["liarSettings", "startLiar", "openLiarVoting", "revealLiarVotes", "revealLiarRoles", "resetLiar"]);
export const LIAR_STUDENT_ACTIONS = new Set(["confirmLiarWord", "voteLiar"]);
export function initialSecureLiar(settings = { wordA: "", wordB: "", liarCount: 1 }) { return { settings }; }

export function applyLiarAction(room, command, input, remember) {
  const { actor, now, seeds, request: { action } } = command;
  const state = room.private;
  const liar = state.liar;
  const members = Object.values(state.members || {}).filter((member) => isPlayingMember(state, member));
  const member = state.members?.[actor.uid];
  const participantId = member?.id;
  const makeSettings = (source) => {
    const wordA = clean(source.wordA), wordB = clean(source.wordB), liarCount = source.liarCount;
    if (!wordA || !wordB || wordA === wordB || !Number.isSafeInteger(liarCount) || liarCount < 1 || liarCount > Math.max(1, members.length - 1)) return null;
    return { wordA, wordB, liarCount };
  };
  const write = (body = {}) => remember(room, command, body);
  if (LIAR_STUDENT_ACTIONS.has(action) && (!member || member.removed || !canActAsStudent(room, actor.uid) || !liar.assignments?.[participantId])) return fail("forbidden");

  if (action === "confirmLiarWord") {
    if (state.phase !== "playing") return fail("phase");
    liar.confirmations ||= {};
    liar.confirmations[participantId] ||= { name: member.name, confirmedAt: now };
    return write({ confirmed: true });
  }
  if (action === "voteLiar") {
    if (state.phase !== "voting") return fail("phase");
    const target = typeof input.targetStudentId === "string" && Object.hasOwn(liar.assignments, input.targetStudentId)
      ? liar.assignments[input.targetStudentId] : null;
    if (!target || input.targetStudentId === participantId) return fail("liar-target");
    liar.votes ||= {};
    if (liar.votes[participantId]) return fail("already-voted");
    liar.votes[participantId] = { targetStudentId: input.targetStudentId, targetName: target.name, votedAt: now };
    return write({ submitted: true });
  }
  if (action === "liarSettings") {
    if (state.phase !== "waiting") return fail("phase");
    const settings = makeSettings(input);
    if (!settings) return fail("liar-settings");
    liar.settings = settings;
  } else if (action === "startLiar") {
    if (state.phase !== "waiting" && !(state.phase === "result" && input.reuse === true)) return fail("phase");
    const settings = makeSettings(input.reuse ? liar.settings : input);
    if (members.length < 2 || !settings) return fail("liar-settings");
    const sorted = members.slice().sort((a, b) => ordered(seeds.order, a.id).localeCompare(ordered(seeds.order, b.id)));
    const liarStudentIds = sorted.slice(0, settings.liarCount).map(({ id }) => id);
    const swap = parseInt(ordered(seeds.order, "word").slice(0, 2), 16) % 2;
    const [majorityWord, liarWord] = swap ? [settings.wordB, settings.wordA] : [settings.wordA, settings.wordB];
    const assignments = Object.fromEntries(members.map(({ id, name }) => [id, { name, word: liarStudentIds.includes(id) ? liarWord : majorityWord }]));
    state.liar = { settings, assignments, liarStudentIds, majorityWord, liarWord, startedAt: now };
    state.phase = "playing";
    state.gameId = seeds.gameId;
  } else if (action === "openLiarVoting") {
    if (state.phase !== "playing" || !Object.keys(liar.assignments || {}).length) return fail("phase");
    state.phase = "voting";
  } else if (action === "revealLiarVotes") {
    if (state.phase !== "voting") return fail("phase");
    if (!input.force && Object.keys(liar.votes || {}).length !== Object.keys(liar.assignments || {}).length) return fail("liar-pending");
    state.phase = "voteResult";
  } else if (action === "revealLiarRoles") {
    if (state.phase !== "voteResult") return fail("phase");
    state.phase = "result";
    liar.revealedAt = now;
  } else if (action === "resetLiar") {
    if (input.confirmed !== true) return fail("invalid");
    state.liar = initialSecureLiar(liar.settings);
    state.phase = "waiting";
    state.gameId = "";
  } else return fail("invalid");
  state.revision += 1;
  return write({ phase: state.phase, gameId: state.gameId, revision: state.revision });
}

export function liarProjections(room, base, authority) {
  const state = room.private;
  const liar = state.liar;
  const showRoles = state.phase === "result";
  const showTally = ["voteResult", "result"].includes(state.phase);
  const assignments = Object.fromEntries(Object.entries(liar.assignments || {}).map(([id, item]) => [id, { name: item.name }]));
  const voters = Object.fromEntries(Object.keys(liar.votes || {}).map((id) => [id, { submitted: true }]));
  const counts = {};
  if (showTally) for (const vote of Object.values(liar.votes || {})) counts[vote.targetStudentId] = (counts[vote.targetStudentId] || 0) + 1;
  const share = { assignments, startedAt: liar.startedAt || null, voteCount: Object.keys(voters).length,
    confirmations: liar.confirmations || {}, ...(showTally ? { counts } : {}),
    ...(showRoles ? { liarStudentIds: liar.liarStudentIds, majorityWord: liar.majorityWord, liarWord: liar.liarWord, revealedAt: liar.revealedAt } : {}) };
  const participants = authority.roster.filter((item) => isPlayingMember(state, item));
  return {
    classroom: state.displayCovered ? { ...base, covered: true } : { ...base, participants, covered: false, liar: share },
    teacher: { ...base, ...authority, liar: { ...share, settings: liar.settings, votes: voters } },
    students: Object.fromEntries(Object.entries(state.members || {}).flatMap(([uid, member]) => {
      if (member.removed || !canActAsStudent(room, uid)) return [];
      const own = liar.assignments?.[member.id];
      const vote = liar.votes?.[member.id];
      return [[uid, { ...base, participants, me: { id: member.id, name: member.name }, liar: { ...share,
        ...(own ? { assignments: { ...assignments, [member.id]: own } } : {}), ...(vote ? { votes: { [member.id]: vote } } : {}) } }]];
    }))
  };
}
