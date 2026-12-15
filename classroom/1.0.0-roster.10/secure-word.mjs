import { createHash } from "./direct-crypto.mjs";
import { canActAsStudent, isPlayingMember } from "./secure-enrollment.mjs";

const initials = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const modern = "ᄀᄁᄂᄃᄄᄅᄆᄇᄈᄉᄊᄋᄌᄍᄎᄏᄐᄑᄒ";
const normalizeInitials = (value) => typeof value === "string"
  ? [...value.replace(/\s+/gu, "")].map((char) => modern.includes(char) ? initials[modern.indexOf(char)] : char).join("") : "";
const extract = (word) => [...word].map((char) => initials[Math.floor((char.codePointAt(0) - 0xac00) / 588)]).join("");
const fail = (error) => ({ error });

export const WORD_HOST_ACTIONS = new Set(["wordSettings", "startWord", "wordReviewPhase", "finishWord", "resetWord", "reviewWord"]);
export function initialSecureWord() { return { settings: { chosung: "", duration: 60 } }; }

export function applyWordAction(room, command, input, remember) {
  const { actor, now, seeds, request: { action } } = command;
  const state = room.private;
  const word = state.word;
  if (action === "submitWord") {
    const member = state.members?.[actor.uid];
    if (!member || !canActAsStudent(room, actor.uid)) return fail("forbidden");
    const submittedAt = Math.min(command.receivedAt ?? now, now);
    if (state.phase !== "playing" || submittedAt < word.startedAt
      || submittedAt >= word.startedAt + word.settings.duration * 1000) return fail("closed");
    const text = typeof input.word === "string" ? input.word.normalize("NFC").trim().replace(/\s+/gu, "") : "";
    if (!/^[가-힣]{1,20}$/.test(text) || extract(text) !== word.settings.chosung) return fail("word-invalid");
    const id = createHash("sha256").update(state.gameId + ":" + command.key).digest("hex").slice(0, 32);
    word.claims ||= {};
    word.submissions ||= {};
    if (word.submissions[id]) return fail("request-conflict");
    if (word.claims[text]) return fail("duplicate-word");
    word.submissions[id] = { id, uid: actor.uid, participantId: member.id, nickname: member.name,
      originalWord: text, normalizedWord: text, submittedAt, status: "pending" };
    word.claims[text] = id;
    return remember(room, command, { submitted: true });
  }
  if (action === "reviewWord") {
    if (!["playing", "result"].includes(state.phase)) return fail("phase");
    if (typeof input.submissionId !== "string" || !/^[a-f0-9]{32}$/.test(input.submissionId) || !["approved", "rejected"].includes(input.status)) return fail("invalid");
    const submission = word.submissions?.[input.submissionId];
    if (submission?.status !== "pending") return fail("already-reviewed");
    submission.status = input.status;
    submission.reviewedAt = now;
    if (input.status === "rejected" && word.claims?.[submission.normalizedWord] === submission.id) delete word.claims[submission.normalizedWord];
    return remember(room, command, { status: input.status });
  }
  if (action === "wordSettings") {
    if (state.phase !== "waiting") return fail("phase");
    const chosung = normalizeInitials(input.chosung);
    if (!chosung || chosung.length > 8 || [...chosung].some((char) => !initials.includes(char))
      || !Number.isInteger(input.duration) || input.duration < 10 || input.duration > 600) return fail("word-invalid");
    word.settings = { chosung, duration: input.duration };
  } else if (action === "startWord") {
    if (state.phase !== "waiting") return fail("phase");
    if (!word.settings.chosung || !Object.values(state.members || {}).some((member) => isPlayingMember(state, member))) return fail("empty");
    state.word = { settings: word.settings, startedAt: now };
    state.phase = "playing";
    state.gameId = seeds.gameId;
  } else if (action === "wordReviewPhase") {
    if (state.phase !== "playing") return fail("phase");
    word.endedAt = now;
    state.phase = "result";
  } else if (action === "finishWord") {
    if (state.phase !== "result") return fail("phase");
    if (Object.values(word.submissions || {}).some((submission) => submission.status === "pending")) return fail("pending-review");
    word.finishedAt = now;
    state.phase = "finished";
  } else if (action === "resetWord") {
    if (input.confirmed !== true) return fail("invalid");
    state.word = { settings: word.settings };
    state.phase = "waiting";
    state.gameId = "";
  } else return fail("invalid");
  state.revision += 1;
  return remember(room, command, { phase: state.phase, gameId: state.gameId, revision: state.revision });
}

export function wordProjections(room, base, authority) {
  const state = room.private;
  const word = state.word;
  const all = Object.values(word.submissions || {});
  const approved = all.filter((item) => item.status === "approved");
  const counts = { total: all.length, approved: approved.length, pending: all.filter((item) => item.status === "pending").length };
  const score = new Map();
  for (const item of approved) score.set(item.participantId, (score.get(item.participantId) || 0) + 1);
  const leaders = authority.roster.filter((item) => !item.removed).map(({ id, name }) => ({ id, name, score: score.get(id) || 0 }));
  const settings = { duration: word.settings.duration, chosung: state.phase === "waiting" ? "" : word.settings.chosung };
  const common = { settings, startedAt: word.startedAt || null, endedAt: word.endedAt || null, counts };
  const redact = ({ uid, ...item }) => item;
  const publicWords = state.phase === "finished" ? approved.map(redact) : [];
  return {
    classroom: state.displayCovered ? { ...base, covered: true } : {
      ...base, covered: false, ranking: leaders, word: { ...common, submissions: publicWords }
    },
    teacher: { ...base, ...authority, ranking: leaders,
      word: { ...common, settings: word.settings, submissions: all.map(redact) } },
    students: Object.fromEntries(Object.entries(state.members || {}).flatMap(([uid, member]) => {
      if (member.removed || !canActAsStudent(room, uid)) return [];
      const own = all.filter((item) => item.uid === uid).map(redact);
      const entries = [...new Map([...publicWords, ...own].map((item) => [item.id, item])).values()];
      return [[uid, { ...base, me: { id: member.id, name: member.name }, ...(state.phase === "finished" ? { ranking: leaders } : {}),
        word: { ...common, submissions: entries } }]];
    }))
  };
}
