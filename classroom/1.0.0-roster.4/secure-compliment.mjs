import { createHash } from "./direct-crypto.mjs";
import { canActAsStudent, isPlayingMember } from "./secure-enrollment.mjs";

export const COMPLIMENT_HOST_ACTIONS = new Set(["complimentSettings", "deleteCompliment", "startCompliment", "nextComplimentClue",
  "revealComplimentTarget", "openComplimentAuthor", "revealComplimentAuthor", "nextCompliment", "finishCompliment", "resetCompliment"]);
export const COMPLIMENT_STUDENT_ACTIONS = new Set(["submitCompliment", "guessComplimentTarget", "guessComplimentAuthor"]);
const POINTS = [1000, 800, 600, 400, 200];
const TARGET_BONUS = 200;
const AUTHOR_BONUS = 300;
const targetPublic = new Set(["targetReveal", "authorGuess", "authorReveal"]);
const fail = (error) => ({ error });
const orderKey = (seed, id) => createHash("sha256").update(`${seed}:${id}`).digest("hex");
const currentCard = (game) => game.cards?.[game.order?.[game.index]];
const isKey = (id) => typeof id === "string" && /^[\w-]{16,128}$/.test(id);
const clueText = (text) => typeof text === "string" && text.length <= 120 ? text.trim() : "";

export function initialSecureCompliment(quota = 3, cards = {}) { return { quota, cards }; }

export function applyComplimentAction(room, command, input, remember) {
  const state = room.private;
  const game = state.compliment;
  const { actor, now, key, seeds, request: { action } } = command;
  const members = Object.values(state.members || {}).filter((item) => isPlayingMember(state, item));
  const activeMembers = new Map(members.map((item) => [item.id, item]));
  if (COMPLIMENT_STUDENT_ACTIONS.has(action)) {
    const member = state.members?.[actor.uid];
    if (!member || !canActAsStudent(room, actor.uid)) return fail("forbidden");
    if (action === "submitCompliment") {
      if (state.phase !== "waiting") return fail("phase");
      const clues = Array.isArray(input.clues) && input.clues.length >= 4 && input.clues.length <= 5 ? input.clues.map(clueText) : [];
      const target = activeMembers.get(input.targetStudentId);
      if (!target || target.id === member.id || !clues.length || !clues.every(Boolean)) return fail("compliment-card");
      game.cards ||= {};
      const existing = input.id == null ? null : isKey(input.id) && Object.hasOwn(game.cards, input.id) ? game.cards[input.id] : null;
      if (input.id != null && existing?.authorStudentId !== member.id) return fail("forbidden");
      const own = Object.values(game.cards).filter((card) => card.authorStudentId === member.id);
      if (!existing && own.length >= game.quota) return fail("quota");
      if (own.some((card) => card.id !== input.id && card.targetStudentId === target.id)) return fail("compliment-duplicate-target");
      const id = existing?.id || orderKey(state.generation, key).slice(0, 32);
      if (!existing && game.cards[id]) return fail("request-conflict");
      game.cards[id] = { id, authorStudentId: member.id, authorName: member.name, targetStudentId: target.id,
        targetName: target.name, clues, createdAt: existing?.createdAt ?? now };
      return remember(room, command, { submitted: true, cardId: id });
    }
    const card = currentCard(game);
    const targetRound = action === "guessComplimentTarget";
    if (!card || input.cardId !== card.id || state.phase !== (targetRound ? "playing" : "authorGuess")) return fail("phase");
    if (member.id === card.authorStudentId) return fail("forbidden");
    const selected = activeMembers.get(input.targetStudentId);
    if (!selected) return fail("invalid");
    game.answers ||= {};
    const answers = game.answers[card.id] ||= {};
    if (targetRound) {
      if (input.clueIndex !== game.clueIndex) return fail("phase");
      answers.targetGuesses ||= {};
      const answer = answers.targetGuesses[member.id] ||= { name: member.name, guesses: {} };
      if (Number.isInteger(answer.firstCorrectClueIndex) || answer.guesses?.[game.clueIndex]) return fail("already-answered");
      answer.guesses ||= {};
      const correct = selected.id === card.targetStudentId;
      const points = correct ? POINTS[game.clueIndex] : 0;
      answer.guesses[game.clueIndex] = { selectedStudentId: selected.id, selectedName: selected.name, isCorrect: correct, submittedAt: now };
      if (correct) {
        Object.assign(answer, { firstCorrectClueIndex: game.clueIndex, scoreEarned: points });
        game.scores ||= {};
        game.scores[member.id] = (game.scores[member.id] || 0) + points;
      }
      return remember(room, command, { submitted: true, correct, points });
    }
    answers.authorGuesses ||= {};
    if (answers.authorGuesses[member.id]) return fail("already-answered");
    const isCorrect = selected.id === card.authorStudentId;
    answers.authorGuesses[member.id] = { name: member.name, selectedStudentId: selected.id, selectedName: selected.name, isCorrect,
      scoreEarned: isCorrect ? AUTHOR_BONUS : 0, submittedAt: now };
    return remember(room, command, { submitted: true });
  }

  if (action === "complimentSettings" && state.phase === "waiting") {
    if (!Number.isSafeInteger(input.quota) || input.quota < 1 || input.quota > 10) return fail("invalid");
    game.quota = input.quota;
    return remember(room, command, { revision: state.revision });
  }
  if (action === "deleteCompliment" && state.phase === "waiting") {
    if (!isKey(input.cardId) || !Object.hasOwn(game.cards || {}, input.cardId)) return fail("invalid");
    delete game.cards[input.cardId];
    return remember(room, command, { revision: state.revision });
  }
  const card = currentCard(game);
  if (action === "startCompliment" && state.phase === "waiting") {
    const order = Object.values(game.cards || {}).filter((item) => activeMembers.has(item.authorStudentId) && activeMembers.has(item.targetStudentId)).map(({ id }) => id);
    if (!order.length) return fail("empty");
    order.sort((a, b) => orderKey(seeds.order, a).localeCompare(orderKey(seeds.order, b)));
    Object.assign(game, { order, index: 0, clueIndex: 0 });
    state.gameId = seeds.gameId;
    state.phase = "playing";
  } else if (action === "nextComplimentClue" && state.phase === "playing" && game.clueIndex + 1 < card.clues.length) game.clueIndex += 1;
  else if (action === "revealComplimentTarget" && state.phase === "playing") {
    game.bonuses ||= {};
    game.bonuses[card.id] = { targetName: card.targetName, scoreEarned: TARGET_BONUS };
    game.scores ||= {};
    game.scores[card.targetStudentId] = (game.scores[card.targetStudentId] || 0) + TARGET_BONUS;
    state.phase = "targetReveal";
  } else if (action === "openComplimentAuthor" && state.phase === "targetReveal") state.phase = "authorGuess";
  else if (action === "revealComplimentAuthor" && state.phase === "authorGuess") {
    game.scores ||= {};
    for (const [id, answer] of Object.entries(game.answers?.[card.id]?.authorGuesses || {})) game.scores[id] = (game.scores[id] || 0) + answer.scoreEarned;
    state.phase = "authorReveal";
  } else if (action === "nextCompliment" && state.phase === "authorReveal") {
    if (game.index + 1 >= game.order.length) state.phase = "finished";
    else {
      game.index += 1;
      game.clueIndex = 0;
      state.phase = "playing";
    }
  } else if (action === "finishCompliment" && (card || (state.phase === "waiting" && Object.keys(game.cards || {}).length)) && state.phase !== "finished") state.phase = "finished";
  else if (action === "resetCompliment" && input.confirmed === true) {
    state.compliment = initialSecureCompliment(game.quota, game.cards || {});
    state.phase = "waiting";
    state.gameId = "";
  } else return fail("phase");
  state.revision += 1;
  return remember(room, command, { gameId: state.gameId, revision: state.revision, phase: state.phase });
}

function successRows(answers, bonuses, id) {
  const targetGuesses = Object.fromEntries(Object.entries(answers?.targetGuesses || {}).filter(([, item]) => Number.isInteger(item.firstCorrectClueIndex))
    .map(([key, { name, firstCorrectClueIndex, scoreEarned }]) => [key, { name, firstCorrectClueIndex, scoreEarned }]));
  const authorGuesses = Object.fromEntries(Object.entries(answers?.authorGuesses || {}).filter(([, item]) => item.isCorrect)
    .map(([key, { name, scoreEarned }]) => [key, { name, scoreEarned, isCorrect: true }]));
  return { answers: { [id]: { targetGuesses, authorGuesses } }, bonuses: { target: bonuses?.[id] ? { [id]: bonuses[id] } : {} } };
}

export function complimentProjections(room, base, authority) {
  const state = room.private;
  const game = state.compliment;
  const card = currentCard(game);
  const members = authority.roster.filter((member) => isPlayingMember(state, member)).map(({ id, name }) => ({ id, name }));
  const scores = members.map(({ id, name }) => ({ id, name, score: game.scores?.[id] || 0 }));
  const phase = state.phase;
  const revealAuthor = phase === "authorReveal";
  const showScores = state.options.policy === "normal";
  const answers = game.answers?.[card?.id];
  const current = card && phase !== "finished" ? { id: card.id, clues: phase === "playing" ? card.clues.slice(0, game.clueIndex + 1) : card.clues,
    ...(targetPublic.has(phase) ? { targetStudentId: card.targetStudentId, targetName: card.targetName } : {}),
    ...(revealAuthor ? { authorStudentId: card.authorStudentId, authorName: card.authorName } : {}) } : null;
  const common = { cardCount: game.order?.length ?? Object.keys(game.cards || {}).length, quota: game.quota,
    ...(current ? { current, clueCount: card.clues.length, index: game.index, clueIndex: game.clueIndex } : {}) };
  const ranks = showScores && ["authorReveal", "finished"].includes(phase) ? { ranking: scores } : {};
  const results = showScores && revealAuthor ? successRows(answers, game.bonuses, card.id) : {};
  const teacher = { ...base, ...authority, participants: members, totals: scores, compliment: { ...common, cards: game.cards || {}, order: game.order || [],
    ...(current ? { current: card } : {}), answers: game.answers || {}, bonuses: { target: game.bonuses || {} } } };
  const classroom = state.displayCovered ? { ...base, covered: true } : { ...base, ...ranks, covered: false, compliment: { ...common, ...results } };
  const students = {};
  for (const [uid, member] of Object.entries(state.members || {})) {
    if (!canActAsStudent(room, uid)) continue;
    const { id, name } = member;
    const own = Object.fromEntries(Object.entries(game.cards || {}).filter(([, item]) => item.authorStudentId === id));
    const myAnswers = current ? { [card.id]: { targetGuesses: { ...(results.answers?.[card.id]?.targetGuesses || {}),
      ...(answers?.targetGuesses?.[id] ? { [id]: answers.targetGuesses[id] } : {}) }, authorGuesses: { ...(results.answers?.[card.id]?.authorGuesses || {}),
      ...(answers?.authorGuesses?.[id] ? { [id]: revealAuthor ? answers.authorGuesses[id] : { selectedStudentId: answers.authorGuesses[id].selectedStudentId } } : {}) } } } : {};
    students[uid] = { ...base, ...ranks, me: { id, name }, participants: members, myScore: game.scores?.[id] || 0,
      compliment: { ...common, ...results, cards: own, answers: myAnswers, authorBlocked: current && card.authorStudentId === id } };
  }
  return { teacher, classroom, students };
}
