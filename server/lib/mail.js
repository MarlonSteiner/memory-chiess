// Sends the sign-in codes through Resend. Needs RESEND_API_KEY and MAIL_FROM (an address on a domain that is
// verified at Resend, like "Memochie <code@example.com>") on the Vercel project. Until then email stays off.
// Email sign-in also needs FINGERPRINT_KEY (any long random text, at least 32 characters, for example from
// `openssl rand -hex 32`): links and codes are filed under a scramble keyed with it. Google and Apple need it too.
// Set it once and never change it: a new key can't find the links made with the old one.
// MAILS_PER_HOUR and MAILS_PER_DAY are optional: they raise the game-wide caps (30 an hour, 80 a day, below
// Resend's free plan of 100 a day) once a paid plan allows more.
import { Resolver } from 'node:dns/promises';

const env = () => ({ key: process.env.RESEND_API_KEY, from: process.env.MAIL_FROM });
const DNS_MS = 3000; // a slower answer never holds up signing in
const resolver = new Resolver({ timeout: 2000, tries: 2 });

// Whether a domain can get mail at all. Only a clear "no" refuses: the domain doesn't exist (ENOTFOUND), or it
// has no MX, A or AAAA records (ENODATA), or its MX says it takes no mail (a "null MX", RFC 7505). Any other
// answer, an error or a slow DNS lets the email go out, so a DNS outage never blocks signing in. The resolver
// can be swapped, so tests never ask the real DNS.
export async function canGetMail(domain, dns = resolver, ms = DNS_MS) {
  const ask = async () => {
    const answers = await Promise.allSettled([dns.resolveMx(domain), dns.resolve4(domain), dns.resolve6(domain)]);
    const [mx] = answers;
    if (mx.status === 'fulfilled' && mx.value?.length && mx.value.every((m) => !m?.exchange || m.exchange === '.')) return false;
    if (answers.some((a) => a.status === 'fulfilled' && a.value?.length)) return true;
    const none = (a) => a.status === 'fulfilled' || ['ENOTFOUND', 'ENODATA'].includes(a.reason?.code);
    return !answers.every(none);
  };
  let timer;
  const slow = new Promise((resolve) => { timer = setTimeout(resolve, ms, true); });
  try {
    return await Promise.race([ask().catch(() => true), slow]);
  } finally {
    clearTimeout(timer);
  }
}

export const mail = {
  get ready() { const { key, from } = env(); return !!(key && from); },
  reachable: (address) => canGetMail(address.split('@').pop()),
  async send(to, code) {
    const { key, from } = env();
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [to],
        subject: `${code} is your Memochie code`,
        text: `Your Memochie code is ${code}\n\nIt works for 10 minutes. If you didn't ask for it, you can ignore this email.`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:420px;margin:0 auto;padding:28px;background:#fff8f3;border-radius:24px;color:#5a3645;text-align:center">`
          + `<p style="font-size:17px;margin:0 0 12px">Your Memochie code</p>`
          + `<p style="font-size:40px;font-weight:800;letter-spacing:8px;color:#c93f71;margin:0 0 16px">${code}</p>`
          + `<p style="font-size:14px;margin:0">It works for 10 minutes. If you didn't ask for it, you can ignore this email.</p></div>`,
      }),
      signal: AbortSignal.timeout(8000),
    });
    // Only the status and the kind of error go to the logs: Resend's message can repeat the address.
    if (!res.ok) {
      const { name } = await res.json().catch(() => ({}));
      throw new Error(`resend ${res.status} ${typeof name === 'string' ? name.replace(/[^a-z_]/gi, '').slice(0, 40) : ''}`.trim());
    }
  },
};
