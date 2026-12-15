import { createHash } from "./direct-crypto.mjs";
import { canActAsStudent, memberKeyOf } from "./secure-enrollment.mjs";

export const MEMORY_HOST_ACTIONS = new Set(["createMemory", "startMemory", "endMemory", "publishMemory", "restartMemory", "resetMemory", "clearMemoryHistory"]);
export const MEMORY_STUDENT_ACTIONS = new Set(["readyMemory", "advanceMemory", "flipMemory"]);
const SIZES = new Set([2, 4, 6]);
const MISMATCH_MS = 850;
const MAX_HISTORY = 150;
const fail = (error) => ({ error });
const keyOf = (size) => `${size}x${size}`;
const values = (object) => Object.values(object || {});
const recorded = (a, b) => a.completionTimeMs - b.completionTimeMs || a.attempts - b.attempts || (a.achievedAt ?? a.completedAt) - (b.achievedAt ?? b.completedAt);
const take = (object, key) => Object.hasOwn(object || {}, key) ? object[key] : undefined;

export function initialSecureMemory(settings = { boardSize: 4, previewSeconds: 4 }) { return { settings }; }

function participant(room, uid) {
  const member = room.private.members?.[uid];
  return member && canActAsStudent(room, uid) && take(room.private.memory.players, member.id) ? member : null;
}

export function prepareMemoryPlayer(game, { id, name }, order) {
  if (game.players?.[id]) return false;
  game.participants ||= {};
  game.players ||= {};
  const pairs = game.imageList.flatMap(({ id: image }) => [`${image}_0`, `${image}_1`]);
  const deck = pairs.map((card) => [createHash("sha256").update(`${order}:${id}:${card}`).digest("hex"), card])
    .sort(([a], [b]) => a.localeCompare(b)).map(([, card]) => card.slice(0, -2));
  game.participants[id] = { name };
  game.players[id] = { deck, attempts: 0, matchedCount: 0, ready: false, completed: false };
  return true;
}

function newRound(room, command, settings, imageSetId, imageList) {
  const members = values(room.private.members).filter((member) => !member.removed);
  if (!members.length) return fail("memory-members");
  const game = { settings, imageSetId, imageList, participants: {}, players: {} };
  for (const member of members) prepareMemoryPlayer(game, member, command.seeds.order);
  room.private.memory = game;
  return {};
}

function summary(game, id) {
  const player = game.players[id];
  return { name: game.participants[id].name, ready: player.ready, attempts: player.attempts, matchedCount: player.matchedCount, completed: player.completed,
    ...(player.completed ? { completionTimeMs: player.completionTimeMs, completedAt: player.completedAt } : {}) };
}

function results(game) {
  return Object.entries(game.players).filter(([, player]) => player.completed).map(([id, player]) => ({
    playerId: id, playerName: game.participants[id].name, completionTimeMs: player.completionTimeMs, attempts: player.attempts, completedAt: player.completedAt
  })).sort(recorded);
}

function publish(state, game, now) {
  const boardSize = keyOf(game.settings.boardSize);
  state.memoryRecords ||= {};
  const previous = state.memoryRecords[boardSize] || {};
  const combined = { ...previous };
  const finalResults = results(game);
  const beforeRanks = new Map(values(previous).sort(recorded).map(({ playerId }, index) => [playerId, index + 1]));
  for (const result of finalResults) {
    const saved = previous[result.playerId];
    if (!saved || recorded(result, saved) < 0) combined[result.playerId] = { ...result, boardSize, achievedAt: result.completedAt, gameId: state.gameId };
  }
  const after = values(combined).sort(recorded).slice(0, MAX_HISTORY);
  state.memoryRecords[boardSize] = Object.fromEntries(after.map((record) => [record.playerId, record]));
  const afterRanks = new Map(after.map(({ playerId }, index) => [playerId, index + 1]));
  game.resultInsights = Object.fromEntries(finalResults.map((result) => {
    const id = result.playerId;
    const old = previous[id];
    const beforeRank = beforeRanks.get(id) || 0;
    const afterRank = afterRanks.get(id) || 0;
    const improved = !old || recorded(result, old) < 0;
    return [id, { firstRecord: !old, personalBest: Boolean(old && improved), previousTimeMs: old?.completionTimeMs ?? 0,
      savedTimeMs: old && improved ? Math.max(0, old.completionTimeMs - result.completionTimeMs) : 0, beforeRank, afterRank,
      topTenEntry: (!beforeRank || beforeRank > 10) && afterRank > 0 && afterRank <= 10,
      rankUp: beforeRank > 0 && beforeRank <= 10 && afterRank > 0 && afterRank < beforeRank,
      allTimeChampion: improved && afterRank === 1 }];
  }));
  Object.assign(game, { finalResults, hallOfFame: after.slice(0, 10), resultsPublishedAt: now });
}

export function applyMemoryAction(room, command, input, remember) {
  const state = room.private;
  const game = state.memory;
  const { now, actor, seeds, request: { action } } = command;
  const phase = state.phase;
  if (action === "createMemory") {
    const package_ = command.memoryUpload;
    const { boardSize, previewSeconds } = input;
    if (phase !== "waiting") return fail("phase");
    if (!package_ || !SIZES.has(boardSize) || !Number.isSafeInteger(previewSeconds) || previewSeconds < 2 || previewSeconds > 12
      || package_.imageList.length !== boardSize * boardSize / 2) return fail("memory-images");
    const created = newRound(room, command, { boardSize, previewSeconds }, package_.id, package_.imageList);
    if (created.error) return created;
    state.phase = "memoryReady";
    state.gameId = seeds.gameId;
  } else if (action === "restartMemory" && phase === "finished" && game.imageSetId) {
    const created = newRound(room, command, game.settings, game.imageSetId, game.imageList);
    if (created.error) return created;
    state.phase = "memoryReady";
    state.gameId = seeds.gameId;
  } else if (action === "startMemory" && phase === "memoryReady") {
    if (state.roundMembers) {
      game.players = Object.fromEntries(Object.entries(game.players).filter(([id]) => state.roundMembers[id] === true));
      game.participants = Object.fromEntries(Object.entries(game.participants).filter(([id]) => state.roundMembers[id] === true));
    }
    if (values(game.players).some((player) => !player.ready) && input.force !== true) return fail("memory-unready");
    state.phase = "memoryCountdown";
    game.gameStartedAt = now + game.settings.previewSeconds * 1000;
  } else if (action === "readyMemory") {
    const member = participant(room, actor.uid);
    if (!member) return fail("forbidden");
    if (phase !== "memoryReady") return fail("phase");
    game.players[member.id].ready = true;
    return remember(room, command, { submitted: true });
  } else if (action === "advanceMemory" && phase === "memoryCountdown") {
    if (!(participant(room, actor.uid) || room.access.hostUid === actor.uid || room.access.display?.[actor.uid] === true)) return fail("forbidden");
    if (now < game.gameStartedAt) return fail("phase");
    state.phase = "memoryPlaying";
  } else if (action === "flipMemory") {
    const member = participant(room, actor.uid);
    if (!member) return fail("forbidden");
    if (phase !== "memoryPlaying" || now < game.gameStartedAt) return fail("closed");
    const player = game.players[member.id];
    const index = input.index;
    if (player.completed || !Number.isSafeInteger(index) || index < 0 || index >= player.deck.length) return fail("invalid");
    if (player.mismatchUntil > now) return fail("memory-flip-wait");
    const image = player.deck[index];
    if (player.matchedPairs?.[image] || index === player.open) return fail("memory-flip-used");
    delete player.mismatch;
    delete player.mismatchUntil;
    if (player.open === undefined) {
      player.open = index;
      return remember(room, command, { submitted: true });
    }
    const first = player.open;
    delete player.open;
    player.attempts += 1;
    const matched = player.deck[first] === image;
    if (matched) {
      player.matchedPairs ||= {};
      player.matchedPairs[image] = true;
      player.matchedCount += 1;
      if (player.matchedCount * 2 === player.deck.length) {
        const completedAt = Math.max(game.gameStartedAt, Math.min(command.receivedAt ?? now, now));
        Object.assign(player, { completed: true, completedAt, completionTimeMs: completedAt - game.gameStartedAt });
        if (values(game.players).every((item) => item.completed)) {
          state.phase = "memoryAwaitingResults";
          state.revision += 1;
          game.endedAt = now;
        }
      }
    } else {
      player.mismatch = [first, index];
      player.mismatchUntil = now + MISMATCH_MS;
    }
    return remember(room, command, { submitted: true, matched });
  } else if (action === "endMemory" && ["memoryCountdown", "memoryPlaying"].includes(phase) && input.confirmed === true) {
    game.endedAt = now;
    state.phase = "memoryAwaitingResults";
  } else if (action === "publishMemory" && phase === "memoryAwaitingResults") {
    publish(state, game, now);
    state.phase = "finished";
  } else if (action === "resetMemory" && input.confirmed === true) {
    state.memory = initialSecureMemory(game.settings);
    state.phase = "waiting";
    state.gameId = "";
  } else if (action === "clearMemoryHistory" && phase === "waiting" && SIZES.has(input.boardSize) && input.confirmed === true) {
    delete (state.memoryRecords || {})[keyOf(input.boardSize)];
    return remember(room, command, { submitted: true });
  } else return fail("phase");
  state.revision += 1;
  return remember(room, command, { phase: state.phase, revision: state.revision, gameId: state.gameId,
    ...(action === "createMemory" ? { imageSetId: state.memory.imageSetId } : action === "resetMemory" && game.imageSetId ? { retiredImageSetId: game.imageSetId } : {}) });
}

function playerView(player, visible = new Set()) {
  const { attempts, matchedPairs, completed, completionTimeMs, matchedCount, mismatchUntil } = player;
  return { attempts, matchedCount, matchedPairs: matchedPairs || {}, completed, ...(completed ? { completionTimeMs } : {}),
    cards: player.deck.map((imageId, index) => ({ cardId: `slot_${index}`, ...(visible.has(index) || matchedPairs?.[imageId] ? { imageId } : {}) })),
    openIndices: [...visible], ...(mismatchUntil ? { mismatchUntil } : {}) };
}

export function memoryProjections(room, base, authority) {
  const state = room.private;
  const game = state.memory;
  const { phase, gameId } = state;
  const summaries = Object.fromEntries(Object.keys(game.players || {}).map((id) => [id, summary(game, id)]));
  const originalScores = state.options.policy === "normal";
  const final = phase === "finished";
  const common = { settings: game.settings, gameId, gameStartedAt: game.gameStartedAt || 0, participantCount: Object.keys(summaries).length,
    readyCount: values(summaries).filter((row) => row.ready).length, completedCount: values(summaries).filter((row) => row.completed).length,
    ...(final && originalScores ? { finalResults: game.finalResults, hallOfFame: game.hallOfFame, resultsPublishedAt: game.resultsPublishedAt } : {}) };
  const teacher = { ...base, ...authority, memory: { ...common, ...(game.imageSetId ? { imageSetId: game.imageSetId, imageList: game.imageList } : {}),
    participants: game.participants || {}, players: summaries, records: state.memoryRecords || {}, ...(final ? {
      finalResults: game.finalResults, hallOfFame: game.hallOfFame, resultInsights: game.resultInsights, resultsPublishedAt: game.resultsPublishedAt
    } : {}) } };
  const classroom = state.displayCovered ? { ...base, covered: true } : { ...base, covered: false, memory: common };
  const students = {};
  for (const [uid, member] of Object.entries(state.members || {})) {
    if (!canActAsStudent(room, uid)) continue;
    const { id, name } = member;
    const player = game.players?.[id];
    const memory = { ...common };
    if (player) {
      Object.assign(memory, { imageList: game.imageList, imageSetId: game.imageSetId, players: { [id]: summaries[id] },
        participants: final && originalScores ? game.participants : { [id]: game.participants[id] },
        ...(final && state.options.policy !== "participation" ? { resultInsights: game.resultInsights?.[id] ? { [id]: game.resultInsights[id] } : {},
          ownResult: game.finalResults?.find((result) => result.playerId === id) || null } : {}) });
      if (["memoryReady", "memoryCountdown", "memoryPlaying", "memoryAwaitingResults"].includes(phase)) {
        memory.board = playerView(player, phase === "memoryPlaying" && player.open !== undefined ? new Set([player.open]) : new Set());
      }
    }
    students[uid] = { ...base, me: { id, name }, memory };
  }
  return { teacher, classroom, students };
}

export function visibleMemoryBoard(room, { uid, gameId, generation, now }) {
  const state = room?.private;
  if (!state || state.mode !== "memory" || state.generation !== generation || state.gameId !== gameId) return null;
  const member = participant(room, memberKeyOf(room, uid));
  if (!member) return null;
  const game = state.memory;
  const player = game.players[member.id];
  if (state.phase === "memoryCountdown" && now < game.gameStartedAt) return playerView(player, new Set(player.deck.keys()));
  if (state.phase === "memoryPlaying" && now < player.mismatchUntil) return playerView(player, new Set(player.mismatch));
  return null;
}

export function canReadMemoryImages(room, uid, setId) {
  return room?.private?.mode === "memory" && room.private.memory?.imageSetId === setId
    && Boolean(room.access.hostUid === uid || participant(room, memberKeyOf(room, uid)));
}
