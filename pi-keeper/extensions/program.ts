/** Re-exports program/ until the tests import it directly. */

export { MAX_LOOP_WORDS, MAX_LOOP_BODIES, MAX_GLOB_WORDS, PROBLEMS, type ExpandOptions, type Program } from "./program/limits.ts";
export { isPlainShell } from "./program/python-scan.ts";
export { pythonHazardLines } from "./program/python-place.ts";
export { writesThroughNewLink } from "./program/links.ts";
export { expandCommand } from "./program/entry.ts";
