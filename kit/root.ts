// The kit repository's root (task #179): .env, node_modules and git are here; RESULTS.md is in docs/ (task #185).
import { homedir } from "node:os";
import { join } from "node:path";

export const KIT_ROOT = join(import.meta.dirname, "..");
/** The main clone on rag-dev. It stays on main; the timer and the serve run from it, and no session commits in it. */
export const MAIN_CLONE = join(homedir(), "projects", "harness-kit");
