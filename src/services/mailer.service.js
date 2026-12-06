const nodemailer = require('nodemailer');
const { getConfig } = require('../config/env');

let customMailerForTest = null;
let lastSentEmail = null;

function setMailerForTest(fn) {
    customMailerForTest = typeof fn === 'function' ? fn : null;
}

function getLastSentEmailForTest() {
    return lastSentEmail;
}

function isSmtpConfigured(config = getConfig()) {
    return Boolean(config.smtpUser && config.smtpPass);
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function buildOtpEmailContent({ name, code, purpose, ttlMinutes }) {
    const isReset = purpose === 'reset_password';
    const subject = isReset
        ? `[SHIROKO // AI] Kode Reset Password: ${code}`
        : `[SHIROKO // AI] Kode Verifikasi Email: ${code}`;
    const title = isReset ? 'Reset Password Akun Anda' : 'Verifikasi Alamat Email Anda';
    const actionDesc = isReset
        ? 'Anda meminta reset password untuk akun Shiroko AI Gateway Anda.'
        : 'Terima kasih telah mendaftar di Shiroko AI Gateway. Masukkan kode 6 digit di bawah ini untuk mengaktifkan akun Anda.';
    const safeName = escapeHtml(name || 'Sensei');

    const text = [
        `Halo ${name || 'Sensei'},`,
        '',
        actionDesc,
        '',
        `Kode OTP Anda: ${code}`,
        `Kode ini berlaku selama ${ttlMinutes} menit.`,
        '',
        'PENTING: Jangan bagikan kode ini kepada siapa pun. Jika Anda tidak merasa melakukan permintaan ini, abaikan email ini.',
        '',
        '  Shiroko AI Gateway'
    ].join('\n');

    const html = `
<!DOCTYPE html>
<html lang="id">
<body style="margin:0;padding:24px;background:#060913;color:#f8fafc;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;">
  <div style="max-width:520px;margin:0 auto;border:1px solid rgba(56,189,248,0.35);background:#0c1222;padding:28px;">
    <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;letter-spacing:0.14em;color:#38bdf8;margin-bottom:12px;">
      SHIROKO // AI GATEWAY
    </div>
    <h1 style="margin:0 0 12px;font-size:20px;color:#f8fafc;">${title}</h1>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#cbd5e1;">
      Halo <strong>${safeName}</strong>,<br>${actionDesc}
    </p>
    <div style="margin:20px 0;padding:18px;border:1px solid #38bdf8;background:#04070e;text-align:center;">
      <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;letter-spacing:0.16em;color:#94a3b8;margin-bottom:8px;">
        KODE VERIFIKASI (${ttlMinutes} MENIT)
      </div>
      <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:32px;font-weight:800;letter-spacing:0.28em;color:#38bdf8;">
        ${escapeHtml(code)}
      </div>
    </div>
    <p style="margin:0 0 12px;font-size:12px;line-height:1.5;color:#fbbf24;">
      Jangan bagikan kode ini kepada siapa pun. Tim Shiroko tidak pernah meminta kode OTP Anda.
    </p>
    <p style="margin:0;font-size:12px;color:#64748b;">
      Jika Anda tidak merasa melakukan permintaan ini, abaikan email ini.
    </p>
  </div>
</body>
</html>`.trim();

    return { subject, text, html };
}

async function sendVerificationCodeEmail({ to, name, code, purpose = 'register', ttlMinutes = 10 }) {
    const config = getConfig();
    const { subject, text, html } = buildOtpEmailContent({ name, code, purpose, ttlMinutes });
    const record = { to, name, code, purpose, ttlMinutes, subject, text, html };
    lastSentEmail = record;

    if (customMailerForTest) {
        await customMailerForTest(record);
        return { delivered: true, mode: 'test' };
    }

    if (!isSmtpConfigured(config)) {
        console.log(`[MAILER][DEV] OTP (${purpose}) for ${to}: ${code} (valid ${ttlMinutes}m)`);
        return { delivered: false, mode: 'dev_console' };
    }

    const transporter = nodemailer.createTransport({
        host: config.smtpHost,
        port: config.smtpPort,
        secure: config.smtpSecure,
        auth: {
            user: config.smtpUser,
            pass: config.smtpPass
        }
    });

    await transporter.sendMail({
        from: config.smtpFrom || config.smtpUser,
        to,
        subject,
        text,
        html
    });

    return { delivered: true, mode: 'smtp' };
}

module.exports = {
    isSmtpConfigured,
    sendVerificationCodeEmail,
    setMailerForTest,
    getLastSentEmailForTest
};
