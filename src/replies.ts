// What a short reply says, read the same way wherever a yes or a no matters: by the resolver, which
// never guesses the task of a bare yes, and by the runner, which lets only a yes-like reply through a stop.

const words = (text: string): string[] => text.trim().split(/\s+/).filter(Boolean);
const YES = /^(yes|y|yep|yeah|yup|ok|okay|sure|go ahead|do it|approved?|confirm(ed)?)\b/i;
const NO = /^(no|n|nope|nah|not|never|don'?t|do not|cancel|stop|reject(ed)?|decline)\b/i;
/** Words that turn a yes into something else: "yes, but use the other card". */
const HEDGE = /\b(but|not|don'?t|no|wait|instead|except|first|only if)\b|\?/i;

/** A short yes, with nothing after it that changes it. */
export const yesLike = (text: string): boolean => YES.test(text.trim()) && words(text).length <= 5 && !HEDGE.test(text.trim().replace(YES, ''));

/** A no. The words after it are the reason. */
export const noLike = (text: string): boolean => NO.test(text.trim());

/** A short yes or no: a message that names no task, so only a reply or the person's pick can place it. */
export const bareYesNo = (text: string): boolean => words(text).length <= 5 && (yesLike(text) || noLike(text));

/** Short enough to be an answer to a question rather than a new instruction. When unsure, it is not one. */
export const answerLike = (text: string): boolean => {
  const said = text.trim();
  return said !== '' && said.length <= 40 && words(said).length <= 6 && !said.includes('?') && !said.includes('\n');
};
