/**
 * Sends login codes. Two ways:
 *
 * - **Resend** (RESEND_API_KEY + DECKHELPER_MAIL_FROM): one HTTPS call per code, with no email library. Resend's
 *   free tier is plenty for a group of friends.
 * - **console** (DECKHELPER_MAIL=console): prints the code in the server log. Local testing only; main.ts refuses
 *   it with --require-auth.
 *
 * Delivery is started and not waited for. A slow email would otherwise make "allowlisted" answers slower than
 * "unknown" ones, telling an observer who has access. Failures are logged without the code.
 */

export type CodeSender = (email: string, code: string) => void;

const RESEND_URL = "https://api.resend.com/emails";

export function codeText(code: string): string {
  return [
    `Your deck-helper login code is ${code}`,
    "",
    "It works once and expires in 10 minutes.",
    "If you didn't try to log in, ignore this email: nobody can log in without the code.",
  ].join("\n");
}

export function resendSender(options: { apiKey: string; from: string; fetch?: typeof fetch }): CodeSender {
  const send = options.fetch ?? fetch;
  return (email, code) => {
    send(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: options.from, to: [email], subject: `deck-helper login code: ${code}`, text: codeText(code) }),
      signal: AbortSignal.timeout(15_000),
    })
      .then(async (response) => {
        if (!response.ok) console.error(`deck-helper: Resend refused a login email (HTTP ${response.status}): ${(await response.text()).slice(0, 300)}`);
      })
      .catch((error: Error) => console.error(`deck-helper: couldn't reach Resend to send a login email: ${error.message}`));
  };
}

export function consoleSender(): CodeSender {
  return (email, code) => console.log(`deck-helper: login code for ${email}: ${code} (DECKHELPER_MAIL=console: local testing only)`);
}
