export function classroomDestination(href) {
  const current = new URL(href);
  if (current.searchParams.get("room")?.trim()) return null;

  const classroom = new URL("./classroom.html", current);
  classroom.search = current.search;
  classroom.hash = current.hash;
  return classroom.href;
}

if (typeof window !== "undefined") {
  const target = classroomDestination(window.location.href);
  if (target) window.location.replace(target);
  else await import("./app.js?v=1.0.0-rc.3-static");
}
