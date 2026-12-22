// Site notes Browsy starts with, before any agent has learned one, and the notes a worker gets for a site.
import type { SiteNote } from '../contracts.ts';
import { siteKey } from './check.ts';

export const BUILT_IN_NOTES: readonly SiteNote[] = [
  {
    site: 'amctheatres.com',
    text: 'It puts automated browsers in a queue or a "verify you are human" check. For showtimes, use another source first, such as fandango.com or the theatre\'s own listing. If you must use amctheatres.com and the queue or check appears, do not try to get around it: say so in your answer.',
    at: 0,
  },
];

/** The notes for a site: the built-in ones, then what earlier agents learned, oldest first. */
export const siteNotesFrom =
  (learned: () => readonly SiteNote[]) =>
  (site: string): string[] =>
    [...BUILT_IN_NOTES, ...learned()].filter((note) => siteKey(note.site) === siteKey(site)).map((note) => note.text);
