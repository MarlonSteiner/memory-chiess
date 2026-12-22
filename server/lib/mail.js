// Sends the sign-in codes through Resend. Needs RESEND_API_KEY and MAIL_FROM (an address on a domain that is
// verified at Resend, like "Memory Chiess <code@example.com>") on the Vercel project. Until then email stays off.
const env = () => ({ key: process.env.RESEND_API_KEY, from: process.env.MAIL_FROM });

export const mail = {
  get ready() { const { key, from } = env(); return !!(key && from); },
  async send(to, code) {
    const { key, from } = env();
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [to],
        subject: `${code} is your Memory Chiess code`,
        text: `Your Memory Chiess code is ${code}\n\nIt works for 10 minutes. If you didn't ask for it, you can ignore this email.`,
        html: `<div style="font-family:system-ui,sans-serif;max-width:420px;margin:0 auto;padding:28px;background:#fff8f3;border-radius:24px;color:#5a3645;text-align:center">`
          + `<p style="font-size:17px;margin:0 0 12px">Your Memory Chiess code</p>`
          + `<p style="font-size:40px;font-weight:800;letter-spacing:8px;color:#c93f71;margin:0 0 16px">${code}</p>`
          + `<p style="font-size:14px;margin:0">It works for 10 minutes. If you didn't ask for it, you can ignore this email.</p></div>`,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`resend ${res.status} ${(await res.text()).slice(0, 200)}`);
  },
};
