/**
 * The installer asks about the read-only login after the admin login verifies.
 * Scripted prompt harnesses decline it automatically unless the script puts
 * `READ_LOGIN_YES` at that point, so unrelated installer tests stay readable.
 */

export const READ_LOGIN_YES = Symbol("read-login-yes");

export function isReadLoginPrompt(message: string): boolean {
  return message.startsWith("Use the router's read-only login");
}

/**
 * Answer for the read-only login question: consumes `READ_LOGIN_YES` from the
 * script when it is next (answer yes); otherwise answers no without consuming.
 */
export function answerReadLoginPrompt(answers: readonly unknown[], idx: number): { value: boolean; consumed: boolean } {
  if (answers[idx] === READ_LOGIN_YES) return { value: true, consumed: true };
  return { value: false, consumed: false };
}
