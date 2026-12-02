// Clicking a tag opens notebook search with `tag:#name`, as Obsidian does (OBS-1 stage D; the syntax is stage B's).
import { useNotesSearch } from "../search/store";

/** The search a tag stands for. A tag with a space in it (front matter allows one) is quoted. */
export const tagQuery = (tag: string) => (/\s/.test(tag) ? `tag:"#${tag}"` : `tag:#${tag}`);

export const openTag = (tag: string) => useNotesSearch.getState().bySearch(tagQuery(tag));
