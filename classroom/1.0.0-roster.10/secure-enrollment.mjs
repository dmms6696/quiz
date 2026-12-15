import { createHash, timingSafeEqual } from "./direct-crypto.mjs";

export const MAX_MEMBERS = 30;
export const ALL_STUDENTS_ROSTER = "all-students";
const MAX_COMBINED_ROSTER_NAMES = 120;

export function safeName(value) {
  const name = typeof value === "string" ? value.normalize("NFKC").trim() : "";
  const length = [...name].length;
  if (length < 2 || length > 5 || !/^[\p{L}\p{N}]+$/u.test(name)) return null;
  const key = `n_${Array.from(name.toLowerCase(), (ch) => ch.codePointAt(0).toString(16)).join("_")}`;
  return { name, key };
}

export function parseRosters(source) {
  const invalid = () => { throw new Error("Invalid private classroom roster configuration."); };
  const classes = JSON.parse(source)?.classes;
  if (!Array.isArray(classes) || !classes.length || classes.length > 100) invalid();
  const rosters = new Map();
  for (const entry of classes) {
    if (!entry || !/^[a-z0-9-]{1,40}$/.test(entry.id || "") || rosters.has(entry.id)
      || typeof entry.label !== "string" || !entry.label.trim() || entry.label.length > 40
      || !Array.isArray(entry.names) || !entry.names.length
      || entry.names.length > (entry.id === ALL_STUDENTS_ROSTER ? MAX_COMBINED_ROSTER_NAMES : MAX_MEMBERS)) invalid();
    const names = new Map();
    for (const value of entry.names) {
      const name = safeName(value);
      if (!name || names.has(name.key)) invalid();
      names.set(name.key, name.name);
    }
    rosters.set(entry.id, { id: entry.id, label: entry.label.trim(), names });
  }
  return rosters;
}

export const rosterCatalog = (rosters) => Array.from(rosters?.values() || [],
  ({ id, label, names }) => ({ id, label, count: names.size }));

export function memberKeyOf(room, authUid) {
  if (!room.private.rosterId) return authUid;
  const key = room.access.memberKeys?.[authUid];
  return room.private.members?.[key]?.authUid === authUid ? key : undefined;
}
export const studentUidOf = (room, key) => room.private.rosterId ? room.private.members?.[key]?.authUid : key;
export const canActAsStudent = (room, key) => room.access.students?.[studentUidOf(room, key)] === true;
export const isPlayingMember = (state, member) => !member.removed && (!state.roundMembers || state.roundMembers[member.id] === true);
export const presentMembers = (state, command) => Object.values(state.members || {}).filter((member) =>
  !member.removed && (!command.presentIds || command.presentIds.includes(member.id)));

export const rosterRoundStarts = new Map(Object.entries({
  startQuiz: "quiz", startWord: "word", startBingo: "bingo", startLiar: "liar", assignMafia: "mafia",
  startCompliment: "compliment", startCatchmind: "catchmind", startSeat: "seat", startMemory: "memory"
}));

export function setStudentAccess(room, key, member) {
  const uid = studentUidOf(room, key);
  room.access.students ||= {};
  room.access.studentIds ||= {};
  if (member.removed) {
    delete room.access.students[uid];
    delete room.access.studentIds[uid];
  } else {
    room.access.students[uid] = true;
    room.access.studentIds[uid] = member.id;
  }
  if (room.private.rosterId) {
    room.access.memberKeys ||= {};
    // Keep the binding for removed accounts so that they cannot re-enroll.
    room.access.memberKeys[uid] = key;
  }
}

function recoveryDigest(state, member, input) {
  const code = typeof input === "string" ? input.trim().toUpperCase().replace(/-/g, "") : "";
  if (!/^[0-9A-HJKMNP-TV-Z]{12}$/.test(code)) return "";
  return createHash("sha256").update(`recovery:${state.generation}:${member.id}:${code}`).digest("hex");
}

export function replaceRecoveryCode(state, member, code) {
  const hash = recoveryDigest(state, member, code);
  if (!hash) return false;
  member.recoveryHash = hash;
  return true;
}

export function enrollRosterStudent(room, command) {
  const { actor, request, seeds, rosters, now } = command;
  const { private: state, access } = room;
  const payload = request.payload || {};
  const error = (code) => ({ error: code });
  const existingKey = memberKeyOf(room, actor.uid);
  const existing = state.members?.[existingKey];
  const name = safeName(payload.name);
  if (!name) return error("name");
  const respond = (member, saved, updated = false) => ({ response: {
    studentId: member.id, name: member.name, recoverySaved: saved
  }, updated });
  if (existing) {
    if (existing.removed) return error("entry-locked");
    if (safeName(existing.name).key !== name.key) return error("fixed-name");
    const proposed = recoveryDigest(state, existing, payload.newRecoveryCode);
    return respond(existing, Boolean(proposed && proposed === existing.recoveryHash));
  }
  const deviceMember = state.members?.[access.memberKeys?.[actor.uid]];
  if (deviceMember && safeName(deviceMember.name).key !== name.key) return error("fixed-name");
  if (payload.resumeOnly === true) return error("session");
  const known = rosters?.get(state.rosterId)?.names;
  if (!known) return error("roster-unavailable");
  if (!known.has(name.key)) return error("roster-name");
  state.members ||= {};
  state.claims ||= {};
  const memberKey = state.claims[name.key];
  const owner = state.members[memberKey];
  if (owner) {
    if (owner.removed) return error("entry-locked");
    if (!payload.recoveryCode) return error("recovery-required");
    const proposed = recoveryDigest(state, owner, payload.recoveryCode);
    const next = recoveryDigest(state, owner, payload.newRecoveryCode);
    const encode = new TextEncoder();
    if (!proposed || !owner.recoveryHash || !timingSafeEqual(encode.encode(proposed), encode.encode(owner.recoveryHash))) return error("recovery-invalid");
    if (!next || next === proposed) return error("recovery-invalid");
    delete access.students?.[owner.authUid];
    delete access.studentIds?.[owner.authUid];
    owner.authUid = actor.uid;
    owner.recoveryHash = next;
    setStudentAccess(room, memberKey, owner);
    return respond(owner, true, true);
  }
  if (state.locked || !["waiting", "collecting", "memoryReady"].includes(state.phase)) return error("entry-locked");
  if (payload.recoveryCode) return error("recovery-invalid");
  const member = { id: seeds.id, name: known.get(name.key), score: 0, authUid: actor.uid, joinedAt: now };
  member.recoveryHash = recoveryDigest(state, member, payload.newRecoveryCode);
  if (!member.recoveryHash) return error("recovery-invalid");
  state.claims[name.key] = seeds.id;
  state.members[seeds.id] = member;
  setStudentAccess(room, seeds.id, member);
  return respond(member, true, true);
}
