import { canActAsStudent } from "./secure-enrollment.mjs";

export const AVATAR_IDS = Object.freeze([
  "01_dongmyeong", "02_pine", "03_forsythia", "04_eagle", "05_sun", "06_trumpet", "07_flute", "08_beat",
  "09_drum", "10_melody", "11_camera", "12_movie", "13_pixel", "14_video", "15_ai", "16_coding",
  "17_drone", "18_sprout", "19_blue_road", "20_book_otter"
]);

export function reserveAvatar(room, uid, avatarId) {
  const state = room.private;
  if (!AVATAR_IDS.includes(avatarId)) return { error: "invalid" };
  if (!["waiting", "collecting", "memoryReady"].includes(state.phase)) return { error: "phase" };
  const member = state.members?.[uid];
  if (!member || member.removed || !canActAsStudent(room, uid)) return { error: "forbidden" };
  if (Object.values(state.members).some((other) => !other.removed && other.id !== member.id && other.avatarId === avatarId)) return { error: "avatar-taken" };
  member.avatarId = avatarId;
  return { avatarId };
}

export function addAvatarProjections(room) {
  const avatars = Object.fromEntries(Object.values(room.private.members || {}).filter((member) => !member.removed && AVATAR_IDS.includes(member.avatarId))
    .map(({ id, avatarId }) => [id, avatarId]));
  const { teacher, classroom, students } = room.projections;
  teacher.avatars = avatars;
  for (const view of Object.values(students)) view.avatars = avatars;
  const scored = [...(classroom.ranking || []), ...(classroom.memory?.finalResults || []), ...(classroom.memory?.hallOfFame || [])];
  if (!classroom.covered && scored.length) classroom.avatars = Object.fromEntries(scored.flatMap(({ id, playerId }) => {
    const participantId = id || playerId;
    return avatars[participantId] ? [[participantId, avatars[participantId]]] : [];
  }));
}
