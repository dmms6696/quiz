import { get, onValue, ref, remove, runTransaction, set } from "https://www.gstatic.com/firebasejs/12.15.0/firebase-database.js";
import { createHash } from "./direct-crypto.mjs";
import { applyCommand, prepareCommand, PROTOCOL } from "./secure-engine.mjs";
import { ALL_STUDENTS_ROSTER, parseRosters, rosterRoundStarts } from "./secure-enrollment.mjs";
import { visibleMemoryBoard } from "./secure-memory.mjs";
import { onlineStudents } from "./host-presence.mjs";

const dir = "directV1";
const proof = (token) => createHash("sha256").update(token).digest("hex");
const isEntry = (action) => action === "join" || action === "joinDisplay";
const needsPresence = (action) => rosterRoundStarts.has(action) || ["createMemory", "restartMemory"].includes(action);
const read = async (database, path) => (await get(ref(database, `${dir}/${path}`))).val();

async function teacherRosters({ database, user }) {
  const classes = await read(database, `rosters/${user.uid}`);
  return parseRosters(JSON.stringify({ classes: Object.entries(classes || {}).map(([id, entry]) => ({
    id, label: entry.label, names: Object.keys(entry.names || {}).filter((key) => entry.names[key] === true)
  })) }));
}

function makeTimed(room, now) {
  const state = room.private;
  delete room.projections.directTimed;
  if (state.mode === "seat" && state.phase === "finalReveal") {
    const { finalRevealOrder, finalRevealStartedAt, assignments } = state.seat;
    room.projections.directTimed = { seats: Object.fromEntries(finalRevealOrder.map((seat, i) => {
      const key = `seat_${seat}`;
      return [String(i), { key, id: assignments[key], opensAt: finalRevealStartedAt + 5000 + i * 260 }];
    })) };
  } else if (state.mode === "memory" && ["memoryCountdown", "memoryPlaying"].includes(state.phase)) {
    const memory = {};
    for (const uid of Object.keys(room.access.students || {})) {
      const board = visibleMemoryBoard(room, { uid, generation: state.generation, gameId: state.gameId, now });
      if (board) memory[uid] = { board, expiresAt: state.phase === "memoryCountdown" ? state.memory.gameStartedAt : board.mismatchUntil };
    }
    if (Object.keys(memory).length) room.projections.directTimed = { memory };
  }
}

async function execute(source, request, { actor, now, leaseFor, receivedAt, media }) {
  const { database, user } = source;
  const teacher = { uid: user.uid, teacher: true };
  const identity = actor || teacher;
  if (!request?.action || new TextEncoder().encode(JSON.stringify(request)).length > 12288) return { error: "invalid" };
  const prepared = prepareCommand(identity, request, receivedAt ?? now());
  if (prepared.error) return prepared;
  const { roomCode, action } = request;
  const rosters = action === "createRoom" || action === "join" ? await teacherRosters(source) : undefined;
  if (action === "createRoom" && !rosters?.has(ALL_STUDENTS_ROSTER)) return { error: "roster-unavailable" };
  const presentIds = needsPresence(action) ? onlineStudents(await read(database, `presence/${roomCode}`), now()) : undefined;
  const roomRef = ref(database, `${dir}/rooms/${roomCode}`);
  // Warm the SDK snapshot before returning undefined for a rejected transaction.
  await get(roomRef);
  let result;
  const committed = await runTransaction(roomRef, (room) => {
    const stamp = now();
    if (room === null && action !== "createRoom") { result = { error: "room" }; return null; }
    if (actor) {
      const held = leaseFor?.();
      if (!held || held.epoch !== room.private.epoch || !(room.private.lease?.expiresAt > stamp)
        || proof(held.token) !== room.private.lease.hash) { result = { error: "host-offline" }; return; }
    }
    const bound = isEntry(action) && request.generation === undefined ? { ...request, generation: room?.private.generation } : request;
    result = applyCommand(room, { ...prepared.command, now: stamp, receivedAt, request: bound, rosters, presentIds, memoryUpload: media });
    if (!result.room) return;
    makeTimed(result.room, stamp);
    return result.room;
  }, { applyLocally: false });
  if (result?.error) return result;
  if (!result?.response || (result.room && !committed.committed)) return { error: "unavailable" };
  const { retiredImageSetId, ...response } = result.response;
  if (retiredImageSetId) void remove(ref(database, `${dir}/memoryImages/${roomCode}/${retiredImageSetId}`)).catch(() => {});
  if (action === "removeStudent" && request.payload?.studentId) {
    void remove(ref(database, `${dir}/presence/${roomCode}/${request.payload.studentId}`)).catch(() => {});
  }
  return response;
}

export async function directTeacherCommand(source, request, now) {
  const bound = request?.action === "createRoom"
    ? { ...request, payload: { ...request.payload, rosterId: ALL_STUDENTS_ROSTER } } : request;
  try { return await execute(source, bound, { now }); }
  catch { return { error: "unavailable" }; }
}

const batchable = (action) => typeof action === "string" && !isEntry(action);

async function executeStudentBatch(source, code, entries, now, leaseFor) {
  const commands = entries.map(([uid, message]) => {
    try {
      const request = JSON.parse(message.body);
      if (request.action !== message.action || request.roomCode !== code || request.requestId !== message.id
        || new TextEncoder().encode(JSON.stringify(request)).length > 12288) return { error: "invalid" };
      return prepareCommand({ uid, anonymous: true }, request, message.receivedAt);
    } catch { return { error: "invalid" }; }
  });
  const roomRef = ref(source.database, `${dir}/rooms/${code}`);
  await get(roomRef);
  let replies;
  let changed;
  const transaction = await runTransaction(roomRef, (room) => {
    changed = false;
    // The SDK may first call this with an empty local cache. Let the server retry.
    if (room === null) {
      replies = entries.map(() => ({ error: "room" }));
      return null;
    }
    const stamp = now();
    const held = leaseFor();
    if (!held || (room && (held.epoch !== room.private.epoch || !(room.private.lease?.expiresAt > stamp)
      || proof(held.token) !== room.private.lease.hash))) {
      replies = entries.map(() => ({ error: "host-offline" }));
      return;
    }
    replies = commands.map((prepared, index) => {
      if (prepared.error) return prepared;
      const receivedAt = entries[index][1].receivedAt;
      const result = applyCommand(room, { ...prepared.command, now: stamp, receivedAt });
      if (result.room) {
        changed = true;
        room = result.room;
      }
      return result.response || result;
    });
    if (changed) {
      makeTimed(room, stamp);
      return room;
    }
  }, { applyLocally: false });
  return replies && (!changed || transaction.committed) ? replies : entries.map(() => ({ error: "unavailable" }));
}

export function observeDirectInbox(source, code, now, leaseFor) {
  const inbox = ref(source.database, `${dir}/mail/${code}`);
  let rows = {}, processing = false, closed = false;
  const answer = ([uid, message], reply) =>
    runTransaction(ref(source.database, `${dir}/mail/${code}/${uid}`), (current) =>
      current?.id === message.id && current.body ? { id: current.id, response: JSON.stringify(reply) } : undefined,
    { applyLocally: false }).catch(() => {});
  async function drain() {
    if (closed || processing || !leaseFor()) return;
    processing = true;
    try {
      const pending = Object.entries(rows).filter(([, message]) => message?.body
        && Number.isFinite(message.receivedAt) && now() - message.receivedAt <= 25000)
        .sort(([, a], [, b]) => a.receivedAt - b.receivedAt);
      for (let i = 0; i < pending.length; i += 1) {
        const [uid, message] = pending[i];
        if (closed || !leaseFor()) break;
        if (rows[uid]?.id !== message.id || !rows[uid]?.body) continue;
        if (batchable(message.action)) {
          const batch = [pending[i]];
          while (batch.length < 24 && batchable(pending[i + 1]?.[1]?.action)) {
            const entry = pending[++i];
            if (rows[entry[0]]?.id === entry[1].id && rows[entry[0]]?.body) batch.push(entry);
          }
          const replies = await executeStudentBatch(source, code, batch, now, leaseFor)
            .catch(() => batch.map(() => ({ error: "unavailable" })));
          if (!leaseFor() || closed || replies.some((reply) => reply.error === "host-offline")) break;
          await Promise.all(batch.map((entry, j) => answer(entry, replies[j])));
          continue;
        }
        let reply;
        try {
          const request = JSON.parse(message.body);
          if (request.roomCode !== code || request.requestId !== message.id) reply = { error: "invalid" };
          else reply = await execute(source, request, {
            actor: { uid, anonymous: true }, now, leaseFor, receivedAt: message.receivedAt
          });
        } catch { reply = { error: "unavailable" }; }
        if (reply.error === "host-offline" || !leaseFor() || closed) break;
        await answer([uid, message], reply);
      }
    } finally { processing = false; }
  }
  const unwatch = onValue(inbox, (snapshot) => { rows = snapshot.val() || {}; void drain(); }, () => {});
  const timer = setInterval(() => void drain(), 300);
  return () => { closed = true; unwatch(); clearInterval(timer); };
}

export async function directUpload(source, code, { context, boardSize, previewSeconds, images }, now) {
  if (![2, 4, 6].includes(boardSize) || !Array.isArray(images) || images.length !== boardSize * boardSize / 2
    || images.some((url) => typeof url !== "string" || url.length > 192000 || !/^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(url))) {
    return { error: "memory-images" };
  }
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  const files = images.map((dataUrl, index) => ({ id: `image_${index + 1}`, dataUrl }));
  const mediaRef = ref(source.database, `${dir}/memoryImages/${code}/${id}`);
  try {
    await set(mediaRef, { files });
    const result = await execute(source, { ...context, protocol: PROTOCOL, action: "createMemory", roomCode: code,
      payload: { boardSize, previewSeconds, digest: proof(JSON.stringify(images)) } },
    { now, media: { id, imageList: files.map(({ id }) => ({ id })) } });
    if (result.error && result.error !== "unavailable") await remove(mediaRef).catch(() => {});
    return result;
  } catch { return { error: "unavailable" }; }
}
