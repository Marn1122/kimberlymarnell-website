import { EmailMessage } from 'cloudflare:email';

const FROM = 'notify@artistsforcommission.com';
const ALLOWED = ['kimberlysartandphotography@gmail.com', 'kimberlymarnell@gmail.com'];
const b64 = s => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const enc = s => '=?UTF-8?B?' + b64(String(s).replace(/[\r\n]+/g, ' ').slice(0, 200)) + '?=';

export default {
  async fetch(req, env) {
    if (req.method !== 'POST') return new Response('ok');
    let m;
    try { m = await req.json(); } catch (e) { return new Response('bad json', { status: 400 }); }
    const to = String(m.to || '').toLowerCase();
    if (!ALLOWED.includes(to)) return new Response('skipped: not a verified address', { status: 202 });
    const body = b64(String(m.text || '').slice(0, 20000)).replace(/.{76}/g, '$&\r\n');
    const raw = [
      `From: Artists for Commission <${FROM}>`, `To: ${to}`, `Subject: ${enc(m.subject || 'Artists for Commission')}`,
      `Message-ID: <${crypto.randomUUID()}@artistsforcommission.com>`, `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', body
    ].join('\r\n');
    try { await env.SEB.send(new EmailMessage(FROM, to, raw)); return new Response('sent'); }
    catch (e) { console.error('send failed', e && e.message); return new Response('send failed', { status: 502 }); }
  }
};
