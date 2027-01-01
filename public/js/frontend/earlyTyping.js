/**
 * earlyTyping.js
 * Keeps what a person types in Basic Information before the last session has been put back.
 *
 * The restore (autoRestore.js, then formDraft.js) writes the whole form a moment after the page opens, longer on a slow
 * phone, and used to write over anything typed by then. Only the automatic restore uses this: Restore in the Rewind
 * window is asked for, so it still replaces the form.
 */
export const BASIC_INFO_FIELD_IDS = ['config-claimNumber', 'config-bundleTitle', 'config-projectName', 'config-author'];

/** Starts watching. `keep()` puts back what was typed, once the restore is over, and stops watching. */
export function watchEarlyTyping(doc = document) {
  const fields = BASIC_INFO_FIELD_IDS.map((id) => doc.getElementById(id)).filter(Boolean);
  const typed = new Map();
  // Typed before this script had even loaded.
  for (const el of fields) if (el.value !== el.defaultValue) typed.set(el, el.value);
  const note = (e) => typed.set(e.target, e.target.value);
  for (const el of fields) el.addEventListener('input', note);
  return {
    keep() {
      for (const el of fields) el.removeEventListener('input', note);
      for (const [el, value] of typed) el.value = value;
    },
  };
}
