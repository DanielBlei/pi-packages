/** The pages of the project rule review: every file it asks about, whole. */

import { relative } from "node:path";
import { sanitizeForTerminal } from "./terminal.ts";

const PAGE_LINES = 18;
const LINE_WIDTH = 110;

export interface ReviewedFile {
	readonly file: string;
	readonly text: string;
}

/** Long lines are broken here, so that a page has a known height and nothing is cut off. */
function linesOf(text: string): string[] {
	return sanitizeForTerminal(text.replace(/\r\n/g, "\n").trimEnd())
		.split("\n")
		.flatMap((line) => line.match(new RegExp(`.{1,${LINE_WIDTH}}`, "gu")) ?? [""]);
}

/** A file starts on a new page when the current one has no room for it, and takes more pages when it is longer than one. */
export function reviewPages(files: readonly ReviewedFile[], root: string): string[] {
	const pages: string[][] = [[]];
	for (const { file, text } of files) {
		const name = sanitizeForTerminal(relative(root, file));
		const lines = linesOf(text);
		let page = pages[pages.length - 1];
		if (page.length > 0 && page.length + lines.length + 2 > PAGE_LINES) pages.push((page = []));
		if (page.length > 0) page.push("");
		page.push(`── ${name}`);
		for (const line of lines) {
			if (page.length >= PAGE_LINES) pages.push((page = [`── ${name} (continued)`]));
			page.push(line);
		}
	}
	return pages.map((page) => page.join("\n"));
}
