import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/* The checkout these scripts stand in. Its rules hold also for another one that --folder names: a proposal does not bring the check it has to pass. */
export const own = fileURLToPath(new URL("..", import.meta.url));
const at = process.argv.indexOf("--folder");
/** The checkout whose files are read, with a separator at its end. */
export const root = at > 0 ? `${resolve(process.argv[at + 1])}${sep}` : own;
