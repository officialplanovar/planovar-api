import { BadRequestException } from '@nestjs/common';

/**
 * Lightweight server-side objectionable-language filter for user-generated
 * text (messages, reviews, listing copy). Required for apps with
 * user-generated content (App Store Guideline 1.2).
 *
 * This is a deliberately conservative base list that blocks the most common
 * slurs and sexual/graphic profanity. It is intentionally easy to extend and
 * is applied on write, so the UI surfaces a clear "please revise" error rather
 * than persisting the content. It is not a substitute for human moderation of
 * reported content, which the team handles within 24 hours.
 */
const BANNED_WORDS: readonly string[] = [
  'fuck',
  'motherfucker',
  'shit',
  'bullshit',
  'bitch',
  'cunt',
  'asshole',
  'dickhead',
  'bastard',
  'slut',
  'whore',
  'faggot',
  'nigger',
  'nigga',
  'retard',
  'rape',
  'rapist',
  'paedophile',
  'pedophile',
  'kike',
  'spic',
  'chink',
  'wetback',
  'tranny',
];

// Match a banned word as a whole word, tolerating common leetspeak digit
// substitutions (e.g. "f4ggot", "sh1t"). Word boundaries keep innocent
// substrings (e.g. "class", "assistant", "Scunthorpe") from matching.
const _leet: Record<string, string> = {
  a: '[a4@]',
  e: '[e3]',
  i: '[i1!]',
  o: '[o0]',
  s: '[s5$]',
  t: '[t7]',
};

function _toPattern(word: string): string {
  const body = word
    .split('')
    .map((ch) => _leet[ch] ?? ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('');
  return `\\b${body}\\b`;
}

const _regex = new RegExp(
  BANNED_WORDS.map(_toPattern).join('|'),
  'i',
);

/** True when [text] contains banned language. Empty/undefined is clean. */
export function containsProfanity(text?: string | null): boolean {
  if (!text) return false;
  return _regex.test(text);
}

/**
 * Throws a 400 with a user-facing message when [text] contains banned
 * language. Use on write paths for user-generated content.
 */
export function assertClean(text: string | null | undefined, field = 'text'): void {
  if (containsProfanity(text)) {
    throw new BadRequestException(
      `Your ${field} contains language that isn't allowed here. Please revise it and try again.`,
    );
  }
}
