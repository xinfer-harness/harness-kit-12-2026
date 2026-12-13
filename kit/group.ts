// The kit's groups: groups 1 and 2 of the roadmap, the request for room voice, the run after group 2 (task #128), and
// group 3, Docker Compose, after the request (task #139). The request isn't called group 3, so that the roadmap's
// numbers stay as they are. A change (task #163) applies a later commit of the documents to a kept run's code, in a
// run of its own: it starts from a group 3 build or from another change, and keeps group 3's bars and hidden tests.

export type Group = 1 | 2 | "request" | 3 | "change";

/** A group from the command line: "1", "2", "request", "3" or "change". */
export function parseGroup(text: string | undefined): Group | null {
	if (text === "1") return 1;
	if (text === "2") return 2;
	if (text === "request") return "request";
	if (text === "3") return 3;
	if (text === "change") return "change";
	return null;
}

/** The group's part of the kit's file names in a run's config/kit/ and in checklists/: "group-1", "group-2",
 * "request" or "change". */
export const fileStem = (group: Group): string => (group === "request" || group === "change" ? group : `group-${group}`);

/** The group's part of a results file's name in results/: "group1", "group2", "request" or "change". */
export const resultStem = (group: Group): string => (group === "request" || group === "change" ? group : `group${group}`);

/** From group 2 on, a build has accounts: Postgres beside it, the copies with the test mailbox and Turnstile's test
 * keys, and the environment note about with-postgres. */
export const hasAccounts = (group: Group): boolean => group !== 1;

/** Group 3 and a change run as Docker Compose: the kit is the agent's CI, and the hidden tests reach the build through
 * its proxy. */
export const usesCompose = (group: Group): boolean => group === 3 || group === "change";

/** The order the groups run in, for sorting. */
export const groupOrder = (group: Group): number => (group === "request" ? 3 : group === 3 ? 4 : group === "change" ? 5 : group);

/** The group that comes before, whose code the group continues; null for group 1. A change continues a group 3 build,
 * or a change of one. */
export const previousGroup = (group: Group): Group | null =>
	group === 1 ? null : group === 2 ? 1 : group === "request" ? 2 : group === 3 ? "request" : 3;
