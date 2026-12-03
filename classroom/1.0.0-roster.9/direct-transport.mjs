import { get, onValue, ref, serverTimestamp, set } from "https://www.gstatic.com/firebasejs/12.15.0/firebase-database.js";

const dir = "directV1";
const read = async (database, path) => (await get(ref(database, `${dir}/${path}`))).val();
const modes = Object.freeze(["quiz", "word", "bingo", "liar", "mafia", "compliment", "catchmind", "seat", "memory"]);

async function mailbox(source, request) {
  const { user, database } = source;
  const node = ref(database, `${dir}/mail/${request.roomCode}/${user.uid}`);
  let stop, timer;
  try {
    const reply = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ error: ["join", "joinDisplay"].includes(request.action) ? "host-offline" : "submission-timeout" }), 8500);
      stop = onValue(node, (snapshot) => {
        const row = snapshot.val();
        if (row?.id === request.requestId && row.response) {
          try { resolve(JSON.parse(row.response)); }
          catch { resolve({ error: "unavailable" }); }
        }
      }, () => resolve({ error: "unavailable" }));
    });
    const submission = set(node, {
      id: request.requestId, body: JSON.stringify(request), action: request.action, receivedAt: serverTimestamp()
    }).catch(() => ({ error: ["join", "joinDisplay"].includes(request.action) ? "host-offline" : "unavailable" }));
    return await Promise.race([reply, submission.then((result) => result || reply)]);
  } finally { clearTimeout(timer); stop?.(); }
}

export function createDirectTransport({ now, currentView }) {
  const seatHistory = new Map();
  const mailQueues = new Map();
  async function sendInOrder(source, request) {
    const key = `${request.roomCode}/${source.user.uid}`;
    const queue = mailQueues.get(key) || { tail: Promise.resolve({}), pending: 0 };
    if (queue.pending >= 8) return { error: "submission-timeout" };
    queue.pending += 1;
    // The database accepts only one pending request per account in each room.
    const job = queue.tail.then((prior) => {
      if (prior.error === "submission-timeout" || prior.error === "host-offline") return prior;
      if (source.auth.currentUser?.uid !== source.user.uid) return { error: "unauthenticated" };
      return mailbox(source, request);
    }).catch(() => ({ error: "unavailable" }));
    queue.tail = job;
    mailQueues.set(key, queue);
    try { return await job; }
    finally {
      queue.pending -= 1;
      if (!queue.pending) mailQueues.delete(key);
    }
  }
  async function timed(source, room, role) {
    const view = currentView();
    if (!view) return {};
    const { mode, phase, generation, revision, gameId } = view;
    const context = { mode, phase, generation, revision, gameId };
    const base = `rooms/${room}/projections`;
    const { database, user } = source;
    const stamp = now();
    if (mode === "memory" && role === "student") {
      const memory = await read(database, `${base}/directTimed/memory/${user.uid}`);
      return { ...context, board: memory?.board };
    }
    if (mode === "catchmind" && phase === "playing" && role === "student") {
      const { roundId, roundEndsAt } = view.catchmind.currentRound;
      const hint = (key) => read(database, `${base}/catchmindHints/${roundId}/${key}`).catch(() => null);
      const [length, initials] = await Promise.all([hint("length"), stamp >= roundEndsAt - 10000 ? hint("initials") : null]);
      return { ...context, roundId, hints: { length, initials } };
    }
    if (mode === "seat" && phase === "finalReveal" && role !== "teacher") {
      const { finalRevealOrder, finalRevealStartedAt } = view.seat;
      const seen = seatHistory.get(gameId) || {};
      seatHistory.clear();
      seatHistory.set(gameId, seen);
      const count = Math.min(finalRevealOrder.length, Math.max(0, 1 + Math.floor((stamp - finalRevealStartedAt - 5000) / 260)));
      await Promise.all(Array.from({ length: count }, async (_, i) => {
        if (seen[i]) return;
        const next = await read(database, `${base}/directTimed/seats/${i}`).catch(() => null);
        if (next) seen[i] = next;
      }));
      return { ...context, assignments: Object.fromEntries(Object.values(seen).map(({ key, id }) => [key, id])) };
    }
    return context;
  }

  return {
    async api(path, payload, source) {
      if (path === "/api/capabilities") return { protocol: 2, modes, requiresRoster: true };
      if (!source) return { error: "unauthenticated" };
      try {
        const { database, user } = source;
        if (path === "/api/command") {
          if (user.isAnonymous) return await sendInOrder(source, payload);
          const { directTeacherCommand } = await import("./direct-coordinator.mjs");
          return await directTeacherCommand(source, payload, now);
        }
        const presence = /^\/api\/presence\/([A-Z0-9]{1,8})$/.exec(path);
        if (presence) {
          const [, room] = presence;
          const id = await read(database, `rooms/${room}/access/studentIds/${user.uid}`);
          if (typeof id !== "string" || !/^[\w-]{24}$/.test(id)) return { error: "forbidden" };
          await set(ref(database, `${dir}/presence/${room}/${id}`), serverTimestamp());
          return { active: true };
        }
        const media = /^\/api\/memory\/images\/([A-Z0-9]{1,8})(?:\/([\w-]{24}))?$/.exec(path);
        if (media) {
          const [, room, id] = media;
          if (id) return (await read(database, `memoryImages/${room}/${id}`)) || { error: "room" };
          if (user.isAnonymous) return { error: "forbidden" };
          const { directUpload } = await import("./direct-coordinator.mjs");
          return await directUpload(source, room, payload, now);
        }
        const timing = /^\/api\/timed\/([A-Z0-9]{1,8})\/(teacher|student|display)$/.exec(path);
        if (timing) return await timed(source, timing[1], timing[2]);
      } catch {}
      return { error: "unavailable" };
    },
    observe(source, leaseFor) {
      let stopped = false, stop;
      import("./direct-coordinator.mjs").then(({ observeDirectInbox }) => {
        if (!stopped) stop = observeDirectInbox(source, source.code, now, leaseFor);
      }).catch(() => {});
      return () => { stopped = true; stop?.(); };
    }
  };
}
