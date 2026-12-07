/** Morning report delivery. Email via Resend, SMS via Twilio; both optional, configured by env. */
export interface Notifier {
  email?(to: string, subject: string, html: string, text: string,signal?:AbortSignal): Promise<void>;
  sms?(to: string, text: string,signal?:AbortSignal): Promise<void>;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Clean semantic HTML: one <p> per paragraph. */
export function textToHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((para) => `<p>${para.split('\n').map(escapeHtml).join('<br>')}</p>`)
    .join('\n');
}

export function notifierFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Notifier {
  const n: Notifier = {};
  if (env['RESEND_API_KEY'] && env['NIGHT_STOP_EMAIL_FROM']) {
    n.email = async (to, subject, html, text,signal) => {
      const res = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        signal:signal??AbortSignal.timeout(5000),
        headers: { authorization: `Bearer ${env['RESEND_API_KEY']}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: env['NIGHT_STOP_EMAIL_FROM'], to: [to], subject, html, text }),
      });
      if (!res.ok) throw new Error(`email failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    };
  }
  if (env['TWILIO_ACCOUNT_SID'] && env['TWILIO_AUTH_TOKEN'] && env['TWILIO_FROM']) {
    n.sms = async (to, text,signal) => {
      const auth = Buffer.from(`${env['TWILIO_ACCOUNT_SID']}:${env['TWILIO_AUTH_TOKEN']}`).toString('base64');
      const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${env['TWILIO_ACCOUNT_SID']}/Messages.json`, {
        method: 'POST',
        signal:signal??AbortSignal.timeout(5000),
        headers: { authorization: `Basic ${auth}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: to, From: env['TWILIO_FROM']!, Body: text.slice(0, 1500) }).toString(),
      });
      if (!res.ok) throw new Error(`sms failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    };
  }
  return n;
}
