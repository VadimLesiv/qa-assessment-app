import { HttpError } from './errors.js';

export const QUIZ_MIN_OPTIONS = 2;
export const QUIZ_MAX_OPTIONS = 6;

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Throws a 400 when a quiz card's options / correct index are unusable. */
export function assertValidQuiz(options: string[], correctIndex: number | null | undefined): asserts correctIndex is number {
  if (options.length < QUIZ_MIN_OPTIONS || options.length > QUIZ_MAX_OPTIONS) {
    throw HttpError.badRequest(`A quiz card needs ${QUIZ_MIN_OPTIONS}-${QUIZ_MAX_OPTIONS} answer options`);
  }
  if (options.some((o) => o.trim().length === 0)) throw HttpError.badRequest('Answer options cannot be empty');
  if (typeof correctIndex !== 'number' || !Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) {
    throw HttpError.badRequest('correctIndex must point at one of the options');
  }
}

/**
 * Back of a quiz card: the question, only the correct answer, and the explanation.
 * Options are plain text and get escaped; question/explanation are the same sanitized
 * rich text the editor already produces for ordinary cards.
 */
export function composeQuizBack(
  question: string,
  options: string[],
  correctIndex: number,
  explanation: string | null | undefined,
): string {
  const parts = [
    question,
    `<p><strong>Correct answer:</strong> ${escapeHtml(options[correctIndex] ?? '')}</p>`,
  ];
  if (explanation && explanation.trim()) parts.push(explanation);
  return parts.join('');
}
