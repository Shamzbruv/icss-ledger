const { createHmac, randomUUID } = require('node:crypto');
const express = require('express');

const LINK_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const FYGARO_CURRENCIES = new Set(['JMD', 'USD']);

module.exports = function paymentLinksRoutes(env = process.env) {
    const router = express.Router();

    router.post('/fygaro', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const adminEmail = (env.FYGARO_LINK_ADMIN_EMAIL || env.ADMIN_EMAIL || 'Shamzbiz1@gmail.com').trim().toLowerCase();
        if (!req.user?.email || req.user.email.toLowerCase() !== adminEmail) {
            return res.status(403).json({ error: 'Sign in with the ICSS payment administrator account to generate a Fygaro link.' });
        }

        const { currency, amount } = req.body || {};
        if (!FYGARO_CURRENCIES.has(currency) || typeof amount !== 'string' ||
            !/^\d{1,9}(?:\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) {
            return res.status(400).json({ error: 'Enter a positive amount with up to two decimal places in JMD or USD.' });
        }

        const keyId = env.FYGARO_LINK_KEY_ID?.trim();
        const secret = env.FYGARO_LINK_SECRET;
        let checkout;
        try { checkout = new URL(env.FYGARO_PAYMENT_LINK_URL); } catch { /* Incomplete deployment configuration. */ }
        if (!keyId || !secret || !checkout || checkout.protocol !== 'https:' ||
            !['fygaro.com', 'www.fygaro.com'].includes(checkout.hostname) ||
            checkout.username || checkout.password || checkout.port || checkout.search || checkout.hash ||
            !/^\/(?:[a-z]{2}\/)?pb\/[\da-f-]{36}\/$/i.test(checkout.pathname)) {
            return res.status(503).json({ error: 'Fygaro payment links are awaiting merchant configuration.' });
        }

        const issuedAt = Math.floor(Date.now() / 1000);
        const expiresAt = issuedAt + LINK_LIFETIME_SECONDS;
        const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
        const header = encode({ alg: 'HS256', typ: 'JWT', kid: keyId });
        const payload = encode({
            amount: Number(amount).toFixed(2),
            currency,
            custom_reference: randomUUID(),
            iat: issuedAt,
            exp: expiresAt
        });
        const message = `${header}.${payload}`;
        const signature = createHmac('sha256', secret).update(message).digest('base64url');
        checkout.searchParams.set('jwt', `${message}.${signature}`);

        return res.json({ url: checkout.href, expiresAt: new Date(expiresAt * 1000).toISOString() });
    });

    return router;
};
