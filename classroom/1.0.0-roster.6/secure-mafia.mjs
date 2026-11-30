import { createHash } from "./direct-crypto.mjs";
import { canActAsStudent, isPlayingMember } from "./secure-enrollment.mjs";

export const MAFIA_HOST_ACTIONS = new Set([
  "mafiaSettings", "assignMafia", "openMafiaRoles", "openMafiaNight", "calculateMafiaNight", "publishMafiaNight",
  "openMafiaDiscussion", "openMafiaVoting", "publishMafiaVotes", "revealMafiaRole", "nextMafiaNight", "finishMafia", "resetMafia"
]);
export const MAFIA_STUDENT_ACTIONS = new Set(["mafiaNightChoice", "mafiaVote", "confirmGhostBingo", "sendGhostChat"]);
export const MAFIA_GHOST_ACTIONS = new Set(["confirmGhostBingo", "sendGhostChat"]);
const DEFAULTS = Object.freeze({ mafiaCount: 2, policeCount: 1, doctorCount: 1, discussionSeconds: 180 });
const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
const CONDITIONS = new Set([
  "vote_tie", "vote_majority", "vote_one_margin", "vote_four_candidates", "vote_no_execution", "consecutive_top",
  "same_target_voted_twice", "new_ghost", "police_died", "doctor_died", "mafia_died", "citizen_team_died", "alive_five_or_less",
  "citizen_team_two_deaths", "mafia_executed", "night_death", "no_night_death", "five_votes", "three_single_votes", "top_margin_three"
]);
const orderKey = (seed, value) => createHash("sha256").update(`${seed}:${value}`).digest("hex");
const values = (object) => Object.values(object || {});
const count = (object) => Object.keys(object || {}).length;
const pickPlayer = (game, id) => typeof id === "string" && Object.hasOwn(game.students || {}, id) ? game.students[id] : null;
const actionCount = (round) => values(round.nightActions).reduce((total, actions) => total + count(actions), 0);
const fail = (error) => ({ error });
const currentRound = (game) => game.rounds?.[game.round] || {};

export function initialSecureMafia(settings = { ...DEFAULTS }) { return { settings, round: 1 }; }

function validateSettings(input) {
  const valid = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
  const { mafiaCount, policeCount, doctorCount, discussionSeconds } = input;
  return valid(mafiaCount, 1, 10) && valid(policeCount, 0, 5) && valid(doctorCount, 0, 5) && valid(discussionSeconds, 30, 900)
    ? { mafiaCount, policeCount, doctorCount, discussionSeconds } : null;
}

function selections(actions) {
  const counts = {};
  for (const { selectedStudentId: id } of values(actions)) counts[id] = (counts[id] || 0) + 1;
  const maximum = Math.max(0, ...Object.values(counts));
  return { counts, top: Object.keys(counts).sort().filter((id) => counts[id] === maximum) };
}

function calculateNight(game, round, now, seed) {
  const { top } = selections(round.nightActions?.mafia);
  const targetId = top.sort((a, b) => orderKey(seed, a).localeCompare(orderKey(seed, b)))[0];
  const target = pickPlayer(game, targetId);
  const protectedNames = values(round.nightActions?.doctor).map((action) => action.selectedName);
  const savedByDoctor = Boolean(target && values(round.nightActions?.doctor).some((action) => action.selectedStudentId === targetId));
  const eliminated = target && !savedByDoctor ? target : null;
  return { mafiaAttackTargetName: target?.name || "", mafiaAttackResolvedBy: top.length > 1 ? "random" : top.length ? "majority" : "none",
    doctorProtectedNames: protectedNames, eliminatedStudentId: eliminated?.id || "", eliminatedName: eliminated?.name || "", savedByDoctor, calculatedAt: now };
}

function calculateVotes(game, round, now) {
  const { counts, top } = selections(round.votes);
  const attempt = round.voteAttempt || 1;
  const tied = top.length > 1;
  return { topVotedStudentId: top[0] || "", topVotedName: game.students?.[top[0]]?.name || "", tiedStudentIds: tied ? top : [],
    tiedNames: tied ? top.map((id) => game.students[id].name) : [], voteCounts: counts, voteAttempt: attempt,
    revotedTieRequired: tied && attempt === 1, revotedTieSkipped: tied && attempt > 1,
    eliminatedStudentId: tied ? "" : top[0] || "", eliminatedName: tied ? "" : game.students?.[top[0]]?.name || "", calculatedAt: now };
}

function eliminate(game, id, source, now) {
  const player = pickPlayer(game, id);
  delete game.lastElimination;
  if (!player?.alive) return;
  player.alive = false;
  game.lastElimination = { studentId: id, name: player.name, role: player.role, source, round: game.round };
  game.ghosts ||= {};
  game.ghosts[id] = { name: player.name, playerId: id, joinedAt: now, joinedAfter: game.chatSequence || 0, source, round: game.round };
  appendChat(game, { id: `join_${id}`, player, content: `${player.name}\ub2d8\uc774 \uc720\ub839 \ubaa8\ub4dc\uc5d0 \uc785\uc7a5\ud588\uc2b5\ub2c8\ub2e4.`, now, messageType: "system" });
  const alive = values(game.students).filter((item) => item.alive);
  const mafiaCount = alive.filter((item) => item.role === "mafia").length;
  if (!mafiaCount) game.winner = "citizen";
  else if (mafiaCount >= alive.length - mafiaCount) game.winner = "mafia";
}

function appendChat(game, { id, player, content, now, messageType }) {
  game.ghostChat ||= {};
  game.chatSequence = (game.chatSequence || 0) + 1;
  game.ghostChat[id] = { messageId: id, playerId: player.id, playerName: player.name, content, createdAt: now, round: game.round, messageType, sequence: game.chatSequence };
  game.ghostChat = Object.fromEntries(Object.entries(game.ghostChat).sort(([, first], [, second]) => first.sequence - second.sequence).slice(-150));
}

function event(game, type, result, now) {
  game.events ||= [];
  game.events.push({ ...result, type, at: now, eliminatedRole: pickPlayer(game, result.eliminatedStudentId)?.role || "",
    alive: values(game.students).filter((player) => player.alive).length });
}

function startNight(game, next = false) {
  if (next) game.round += 1;
  delete game.lastElimination;
  delete game.discussionStartedAt;
}

export function applyMafiaAction(room, command, input, remember) {
  const state = room.private;
  const game = state.mafia;
  const { now, seeds, actor, request: { action } } = command;
  const phase = state.phase;
  if (MAFIA_STUDENT_ACTIONS.has(action)) {
    const member = state.members?.[actor.uid];
    const player = pickPlayer(game, member?.id);
    if (!player || !canActAsStudent(room, actor.uid)) return fail("forbidden");
    if (MAFIA_GHOST_ACTIONS.has(action)) {
      const ghost = game.ghosts?.[player.id];
      if (player.alive || !ghost) return fail("forbidden");
      if (phase === "finished") return fail("phase");
      if (action === "confirmGhostBingo") {
        if (ghost.bingoConfirmed) return fail("phase");
        if (!Array.isArray(input.board) || input.board.length !== 9 || input.board[4] !== "FREE") return fail("invalid");
        const selectedIds = input.board.filter((_, index) => index !== 4);
        if (new Set(selectedIds).size !== 8 || !selectedIds.every((id) => CONDITIONS.has(id))) return fail("invalid");
        Object.assign(ghost, { board: input.board, selectedIds, bingoConfirmed: true, confirmedAt: now, confirmedAfter: game.events?.length || 0 });
      } else {
        const content = typeof input.content === "string" ? input.content.trim() : "";
        if (!content || content.length > 100) return fail("invalid");
        if (ghost.lastChatAt && now - ghost.lastChatAt < 1000) return fail("mafia-chat-rate");
        ghost.lastChatAt = now;
        appendChat(game, { id: `chat_${command.key}`, player, content, now, messageType: "user" });
      }
      return remember(room, command, { submitted: true });
    }
    if (!player.alive) return fail("forbidden");
    const night = action === "mafiaNightChoice";
    if (phase !== (night ? "nightAction" : "voting")) return fail("phase");
    const target = pickPlayer(game, input.targetStudentId);
    if (!target?.alive || (target.id === player.id && !(night && player.role === "doctor"))) return fail("mafia-target");
    game.rounds ||= {};
    const round = game.rounds[game.round] ||= {};
    if (night && round.nightResult) return fail("phase");
    const record = { selectedStudentId: target.id, selectedName: target.name, submittedAt: now };
    let actions;
    if (night) {
      round.nightActions ||= {};
      actions = round.nightActions[player.role] ||= {};
      if (player.role === "police") record.result = target.role === "mafia" ? "mafia" : "not_mafia";
    } else actions = round.votes ||= {};
    if (actions[player.id]) return fail("already-voted");
    actions[player.id] = record;
    if (night && actionCount(round) === values(game.students).filter((item) => item.alive).length) {
      round.nightResult = calculateNight(game, round, now, seeds.order);
    }
    return remember(room, command, { submitted: true });
  }

  if (action === "mafiaSettings" || action === "assignMafia") {
    if (phase !== "waiting") return fail("phase");
    const settings = validateSettings(input);
    if (!settings) return fail("mafia-settings");
    if (action === "mafiaSettings") {
      game.settings = settings;
      return remember(room, command, { phase, revision: state.revision });
    }
    const players = values(state.members).filter((item) => isPlayingMember(state, item));
    const { mafiaCount, policeCount, doctorCount } = settings;
    const special = mafiaCount + policeCount + doctorCount;
    if (special > players.length || mafiaCount * 2 >= players.length) return fail("mafia-settings");
    const roles = [...Array(mafiaCount).fill("mafia"), ...Array(policeCount).fill("police"), ...Array(doctorCount).fill("doctor"), ...Array(players.length - special).fill("citizen")];
    players.sort((a, b) => orderKey(seeds.order, a.id).localeCompare(orderKey(seeds.order, b.id)));
    state.mafia = { ...initialSecureMafia(settings), students: Object.fromEntries(players.map(({ id, name }, i) => [id, { id, name, alive: true, role: roles[i] }])) };
    state.gameId = seeds.gameId;
    state.phase = "roleAssigned";
  } else if (action === "resetMafia" && input.confirmed === true) {
    state.mafia = initialSecureMafia(game.settings);
    state.phase = "waiting";
    state.gameId = "";
  } else if (action === "openMafiaRoles" && phase === "roleAssigned") state.phase = "roleReveal";
  else if (action === "openMafiaNight" && ["roleAssigned", "roleReveal"].includes(phase)) {
    startNight(game);
    state.phase = "nightAction";
  } else if (["calculateMafiaNight", "publishMafiaNight"].includes(action) && phase === "nightAction") {
    game.rounds ||= {};
    const round = game.rounds[game.round] ||= {};
    round.nightResult ||= calculateNight(game, round, now, seeds.order);
    if (action === "calculateMafiaNight") return remember(room, command, { phase, revision: state.revision });
    round.nightResult.publishedAt = now;
    eliminate(game, round.nightResult.eliminatedStudentId, "night", now);
    event(game, "night", round.nightResult, now);
    state.phase = "nightResult";
  } else if (action === "openMafiaDiscussion" && phase === "nightResult" && !game.winner) {
    game.discussionStartedAt = now;
    state.phase = "discussion";
  } else if (action === "openMafiaVoting" && !game.winner && (phase === "discussion" || (phase === "voteResult" && currentRound(game).voteResult?.revotedTieRequired))) {
    const round = currentRound(game);
    round.voteAttempt = phase === "voteResult" ? 2 : 1;
    delete round.votes;
    delete round.voteResult;
    state.phase = "voting";
  } else if (action === "publishMafiaVotes" && phase === "voting") {
    const round = currentRound(game);
    round.voteResult = calculateVotes(game, round, now);
    eliminate(game, round.voteResult.eliminatedStudentId, "vote", now);
    event(game, "vote", round.voteResult, now);
    state.phase = "voteResult";
  } else if (action === "revealMafiaRole" && phase === "voteResult" && !currentRound(game).voteResult?.revotedTieRequired) {
    const last = game.events?.at(-1);
    if (last?.type === "vote" && last.eliminatedStudentId) last.rolePublishedAt = now;
    state.phase = "roleRevealDead";
  } else if (action === "nextMafiaNight" && !game.winner && (phase === "roleRevealDead" || (phase === "voteResult" && !currentRound(game).voteResult?.eliminatedStudentId && !currentRound(game).voteResult?.revotedTieRequired))) {
    startNight(game, true);
    state.phase = "nightAction";
  } else if (action === "finishMafia" && game.winner && phase !== "finished") state.phase = "finished";
  else return fail("phase");
  state.revision += 1;
  return remember(room, command, { phase: state.phase, revision: state.revision, gameId: state.gameId });
}

function ghostProgress(ghost, events, finished) {
  const matches = {};
  const hit = (id, at) => { matches[id] ||= at; };
  let previousVote;
  let previousDeath;
  for (const item of (events || []).slice(ghost.confirmedAfter || 0)) {
    const { at, eliminatedRole: role, eliminatedStudentId, type } = item;
    if (type === "vote") {
      const targets = Object.keys(item.voteCounts || {});
      const counts = Object.values(item.voteCounts || {}).sort((a, b) => b - a);
      const [top = 0, second = 0] = counts;
      const tied = item.tiedStudentIds?.length >= 2;
      if (tied) hit("vote_tie", at);
      if (top > counts.reduce((sum, n) => sum + n, 0) / 2) hit("vote_majority", at);
      if (!tied && top - second === 1) hit("vote_one_margin", at);
      if (targets.length >= 4) hit("vote_four_candidates", at);
      if (!eliminatedStudentId && !item.revotedTieRequired) hit("vote_no_execution", at);
      if (item.topVotedStudentId && item.topVotedStudentId === previousVote?.topVotedStudentId) hit("consecutive_top", at);
      if (targets.some((id) => Object.hasOwn(previousVote?.voteCounts || {}, id))) hit("same_target_voted_twice", at);
      if (top >= 5) hit("five_votes", at);
      if (counts.filter((n) => n === 1).length >= 3) hit("three_single_votes", at);
      if (!tied && top - second >= 3) hit("top_margin_three", at);
      previousVote = item;
    } else hit(eliminatedStudentId ? "night_death" : "no_night_death", at);
    if (!eliminatedStudentId) continue;
    hit("new_ghost", at);
    if (item.alive <= 5) hit("alive_five_or_less", at);
    if (finished || item.rolePublishedAt) {
      hit(role === "mafia" ? "mafia_died" : "citizen_team_died", at);
      if (role === "mafia" && type === "vote") hit("mafia_executed", at);
      if (role !== "mafia" && previousDeath && previousDeath.eliminatedRole !== "mafia" && (finished || previousDeath.rolePublishedAt)) hit("citizen_team_two_deaths", at);
    }
    // Exact special roles cannot be inferred from bingo during a live game.
    if (finished && (role === "police" || role === "doctor")) hit(`${role}_died`, at);
    previousDeath = item;
  }
  const checked = Object.fromEntries(ghost.selectedIds.filter((id) => matches[id]).map((id) => [id, true]));
  const lineTimes = LINES.map((line) => line.map((index) => index === 4 ? ghost.confirmedAt : matches[ghost.board[index]] || 0))
    .filter((times) => times.every(Boolean)).map((times) => Math.max(...times));
  return { checked, checkedCount: count(checked), bingoLines: lineTimes.length, firstBingoAt: lineTimes.length ? Math.min(...lineTimes) : 0 };
}

export function mafiaProjections(room, base, authority) {
  const state = room.private;
  const game = state.mafia;
  const round = currentRound(game);
  const finished = state.phase === "finished";
  const participants = authority.roster.filter((member) => isPlayingMember(state, member)).map(({ id, name }) => ({ id, name }));
  const roster = values(game.students).map(({ id, name, alive, role }) => [id, { name, alive, ...(finished ? { role } : {}) }]);
  const voteResult = round.voteResult;
  const nightResult = round.nightResult;
  const publicRound = {};
  if (nightResult?.publishedAt) {
    const { eliminatedStudentId, eliminatedName, savedByDoctor, publishedAt } = nightResult;
    publicRound.nightResult = { eliminatedStudentId, eliminatedName, savedByDoctor, calculatedAt: publishedAt };
  }
  if (voteResult) {
    const { eliminatedStudentId, eliminatedName, topVotedName, revotedTieRequired, revotedTieSkipped, calculatedAt } = voteResult;
    publicRound.voteResult = { eliminatedStudentId, eliminatedName, topVotedName: revotedTieRequired || revotedTieSkipped ? "" : topVotedName, revotedTieRequired, revotedTieSkipped, calculatedAt };
  }
  const common = { round: game.round, settings: { discussionSeconds: game.settings.discussionSeconds }, students: Object.fromEntries(roster),
    rounds: { [game.round]: publicRound }, discussionStartedAt: game.discussionStartedAt || 0, winner: game.winner || "",
    nightCount: actionCount(round), voteCount: count(round.votes) };
  if (state.phase === "roleRevealDead" && game.lastElimination?.source === "vote") {
    const { name, role } = game.lastElimination;
    common.lastElimination = { name, role: role === "mafia" ? "mafia" : "citizen" };
  }
  const ghosts = Object.fromEntries(Object.entries(game.ghosts || {}).map(([id, ghost]) => {
    const { name, playerId, joinedAt, source, round: number, bingoConfirmed, confirmedAt, selectedIds, board } = ghost;
    return [id, { name, playerId, joinedAt, source, round: number, bingoConfirmed: Boolean(bingoConfirmed),
      ...(bingoConfirmed ? { confirmedAt, selectedIds, board, ...ghostProgress(ghost, game.events, finished) } : {}) }];
  }));
  const finalGhostScores = Object.fromEntries(Object.entries(ghosts).filter(([, item]) => item.bingoConfirmed)
    .map(([id, { name, playerId, bingoConfirmed, bingoLines, checkedCount, firstBingoAt }]) => [id, { name, playerId, bingoConfirmed, bingoLines, checkedCount, firstBingoAt }]));
  const teacher = { ...base, ...authority, participants, mafia: { ...common, settings: game.settings, students: game.students || {},
    rounds: { [game.round]: round }, ghosts, ghostChat: game.ghostChat || {} } };
  const classroom = state.displayCovered ? { ...base, covered: true } : { ...base, participants, covered: false, mafia: common };
  const students = {};
  for (const [uid, { id, name }] of Object.entries(state.members || {})) {
    if (!canActAsStudent(room, uid)) continue;
    const player = pickPlayer(game, id);
    const ownRound = { ...publicRound };
    const studentRoster = Object.fromEntries(roster.map(([key, item]) => [key, {
      ...item, ...((key === id || (player?.role === "mafia" && game.students[key].role === "mafia")) ? { role: game.students[key].role } : {})
    }]));
    const ownAction = round.nightActions?.[player?.role]?.[id];
    if (state.phase === "nightAction" && player?.alive) {
      if (player.role === "mafia") ownRound.nightActions = { mafia: round.nightActions?.mafia || {} };
      else if (ownAction) ownRound.nightActions = { [player.role]: { [id]: ownAction } };
    }
    if (state.phase === "voting" && round.votes?.[id]) ownRound.votes = { [id]: round.votes[id] };
    const ghost = ghosts[id];
    const personal = { ...common, students: studentRoster, rounds: { [game.round]: ownRound } };
    if (finished) personal.ghosts = finalGhostScores;
    else if (ghost) {
      personal.ghosts = { [id]: ghost };
      personal.ghostChat = Object.fromEntries(Object.entries(game.ghostChat || {}).filter(([, message]) => message.sequence > game.ghosts[id].joinedAfter));
    }
    students[uid] = { ...base, participants, me: { id, name }, mafia: personal };
  }
  return { teacher, classroom, students };
}
