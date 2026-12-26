/** Views with unsaved edits register a guard so navigation can ask before discarding them. */
let guard: (() => boolean) | undefined;

export function setLeaveGuard(dirty: (() => boolean) | undefined) {
  guard = dirty;
}

export function confirmLeave() {
  return !guard?.() || window.confirm("You have unsaved task changes. Leave this page and discard them?");
}
