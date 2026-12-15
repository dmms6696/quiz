const toQuestion = (item) => ({ ...item, authorStudentId: item.authorId });
const toAnswer = (item, name) => ({
  name, selectedIndex: item.selectedIndex, textAnswer: item.text, responseTime: item.responseTime,
  isCorrect: item.correct, scoreEarned: Number(item.points || 0)
});

export function adaptPilotView(view, role) {
  return { ...adaptGameView(view, role), pilotAvatars: view.avatars || {} };
}

function adaptGameView(view, role) {
  const teacher = role === "teacher";
  const own = view.me;
  const rows = teacher ? view.roster || [] : view.participants || view.ranking || [];
  const scores = new Map((teacher ? view.totals || [] : view.ranking || []).map((item) => [item.id, item.score]));
  const students = Object.fromEntries(rows.map(({ id, name, removed }) => [id, {
    name, score: scores.get(id) || 0, connected: !removed, removedAt: removed ? 1 : null
  }]));
  if (own) students[own.id] = { name: own.name, score: view.myScore || 0, connected: true };
  if (["liar", "bingo", "mafia"].includes(view.mode)) return {
    mode: view.mode, status: view.phase, accessGeneration: view.generation, students, displayCovered: view.covered,
    accessLocked: view.locked, pilotRole: role, pilotStudentCount: view.studentCount, [view.mode]: view[view.mode] || {}
  };
  if (view.mode === "catchmind") {
    const game = view.catchmind || {};
    const round = game.currentRound;
    const drawing = game.drawing;
    const rounds = { ...game.rounds };
    if (round && drawing?.roundId === round.roundId) rounds[round.roundId] = { ...rounds[round.roundId], ...drawing };
    const { drawing: _, ...metadata } = game;
    return { mode: view.mode, status: view.phase, accessGeneration: view.generation, students,
      displayCovered: view.covered, accessLocked: view.locked, pilotRole: role, pilotStudentCount: view.studentCount,
      catchmind: { ...metadata, rounds }, pilotCatchmindRanking: teacher || Boolean(view.ranking) };
  }
  if (view.mode === "seat") {
    const game = view.seat || {};
    const occupied = (game.seats || []).filter((seat) => Number.isInteger(seat));
    const assignments = Object.fromEntries(occupied.map((seat) => [`seat_${seat}`, own && game.ownSeat === seat ? own.id : `~seat_${seat}`]));
    Object.assign(assignments, game.assignments || {});
    const selectionOrder = teacher ? game.selectionOrder : Array.from({ length: game.turnCount || 0 }, (_, index) => own && game.ownOrder === index ? own.id : "");
    const protectedPlayerIds = Object.fromEntries((game.protectedSeats || []).map((seat) => [assignments[`seat_${seat}`], true]));
    return { mode: view.mode, status: view.phase, accessGeneration: view.generation, students,
      displayCovered: view.covered, accessLocked: view.locked, pilotRole: role, pilotStudentCount: view.studentCount,
      seatGame: { ...game, assignments, selectionOrder, protectedPlayerIds,
        playerCards: teacher ? game.playerCards : own && game.ownCard ? { [own.id]: game.ownCard } : {},
        notifications: own && game.ownNotice ? { [own.id]: game.ownNotice } : {} } };
  }
  if (view.mode === "memory") return {
    mode: view.mode, status: view.phase, accessGeneration: view.generation, students, displayCovered: view.covered,
    accessLocked: view.locked, pilotRole: role, pilotStudentCount: view.studentCount,
    pilotMemoryShowRanking: teacher || view.policy === "normal", memoryBattle: view.memory || {}
  };
  if (view.mode === "compliment") {
    const game = view.compliment || {};
    return {
      mode: view.mode, status: view.phase, accessGeneration: view.generation, students, displayCovered: view.covered,
      accessLocked: view.locked, pilotRole: role, pilotStudentCount: view.studentCount,
      compliments: game.cards || {}, complimentOrder: game.order || [], complimentAnswers: game.answers || {}, complimentBonuses: game.bonuses || {},
      currentComplimentIndex: game.index ?? -1, currentClueIndex: game.clueIndex ?? 0, maxComplimentsPerStudent: game.quota ?? 3,
      pilotCurrentCompliment: game.current || null, pilotComplimentCount: game.cardCount || 0, pilotComplimentClueCount: game.clueCount || 0,
      pilotComplimentAuthorBlocked: Boolean(game.authorBlocked), pilotComplimentRanking: teacher || Boolean(view.ranking)
    };
  }
  if (view.mode === "word") return {
    mode: "quiz", gameVariant: "word", status: view.phase, accessGeneration: view.generation, students,
    displayCovered: view.covered, accessLocked: view.locked, pilotRole: role, pilotStudentCount: view.studentCount,
    pilotWordScores: view.ranking ? Object.fromEntries(view.ranking.map(({ id, score }) => [id, score])) : null,
    pilotWordCounts: view.word?.counts || { total: 0, approved: 0, pending: 0 },
    wordChallenge: { ...view.word, gameId: view.gameId,
      submissions: Object.fromEntries((view.word?.submissions || []).map((item) => [item.id, item])) }
  };
  const source = teacher ? view.submissions || [] : view.myQuestions || [];
  const questions = Object.fromEntries(source.map((item) => [item.id, toQuestion(item)]));
  let order = [];
  const answers = {};
  const aggregate = {};
  const review = {};
  const current = view.currentQuestion;
  if (current) {
    const existing = questions[current.id];
    questions[current.id] = toQuestion({ ...existing, ...current, ...(view.phase === "result" ? { correctIndex: view.correctIndex, correctAnswer: view.correctAnswer } : {}) });
    if (teacher && view.phase === "playing" && existing) questions[current.id] = toQuestion(existing);
    order = [current.id];
    const currentAnswers = teacher
      ? (view.currentAnswers || []).map((item) => [item.id, toAnswer(item, item.name)])
      : (view.questionRanking || []).map((item) => [item.id, toAnswer(item, item.name)]);
    if (own && view.myAnswer) currentAnswers.push([own.id, toAnswer(view.myAnswer, own.name)]);
    answers[current.id] = Object.fromEntries(currentAnswers);
    aggregate[current.id] = { count: view.answerCount ?? (teacher ? currentAnswers.length : 0), optionCounts: view.optionCounts || null };
  }
  for (const entry of view.myReview || []) {
    const item = entry.question;
    questions[item.id] = toQuestion({ ...item, correctIndex: entry.correctIndex, correctAnswer: entry.correctAnswer });
    answers[item.id] = { [own.id]: toAnswer(entry.answer, own.name) };
    review[item.id] = true;
  }
  return {
    mode: "quiz", status: view.phase, accessGeneration: view.generation, students, questions, questionOrder: order,
    currentQuestionIndex: current ? 0 : -1, answers, quizRevealedQuestionIds: review, displayCovered: view.covered,
    timeLimit: view.timeLimit ?? view.options?.timeLimit ?? 20,
    questionStartedAt: current ? view.deadline - view.timeLimit * 1000 : null,
    maxQuestionsPerStudent: view.options?.quota ?? view.quota ?? 3,
    quizOptions: { seconds: view.options?.timeLimit, order: view.options?.randomOrder === false ? "submitted" : "random",
      allowOwn: view.options?.allowOwn ?? view.allowOwn ?? true, autoReveal: view.options?.autoReveal ?? true },
    accessLocked: view.locked, pilotRole: role, pilotNumber: view.number, pilotQuestionCount: view.questionCount,
    pilotStudentCount: view.studentCount, pilotAggregate: aggregate, pilotPolicy: view.policy
  };
}
