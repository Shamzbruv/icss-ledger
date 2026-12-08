const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const test = require('node:test');
const express = require('express');
const paymentLinksRoutes = require('../src/routes/paymentLinks');

test('only the payment administrator can sign a locked Fygaro amount', async t => {
    const env = {
        FYGARO_LINK_ADMIN_EMAIL: 'owner@example.test',
        FYGARO_LINK_KEY_ID: 'test-key',
        FYGARO_LINK_SECRET: 'test-secret',
        FYGARO_PAYMENT_LINK_URL: 'https://www.fygaro.com/en/pb/27a5f2bb-2e00-4dae-a2cb-052ae5b718d9/'
    };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.user = { email: req.get('test-user') };
        next();
    });
    app.use('/api/payment-links', paymentLinksRoutes(env));
    const server = app.listen(0, '127.0.0.1');
    t.after(() => { server.close(); server.closeAllConnections(); });
    await new Promise(resolve => server.once('listening', resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}/api/payment-links/fygaro`;
    const generate = (body, email = 'owner@example.test') => fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'test-user': email },
        body: JSON.stringify(body)
    });

    assert.equal((await generate({ amount: '100.00', currency: 'JMD' }, 'other@example.test')).status, 403);
    for (const amount of ['0', '-10.00', '9.001', '9e2', 100]) {
        assert.equal((await generate({ amount, currency: 'JMD' })).status, 400);
    }
    assert.equal((await generate({ amount: '5', currency: 'CAD' })).status, 400);

    const response = await generate({ amount: '12500.50', currency: 'JMD' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const result = await response.json();
    const checkout = new URL(result.url);
    assert.equal(`${checkout.origin}${checkout.pathname}`, env.FYGARO_PAYMENT_LINK_URL);
    assert.deepEqual([...checkout.searchParams.keys()], ['jwt']);
    const [header, payload, signature] = checkout.searchParams.get('jwt').split('.');
    const decode = value => JSON.parse(Buffer.from(value, 'base64url'));
    assert.deepEqual(decode(header), { alg: 'HS256', typ: 'JWT', kid: 'test-key' });
    const payment = decode(payload);
    assert.equal(payment.amount, '12500.50');
    assert.equal(payment.currency, 'JMD');
    assert.match(payment.custom_reference, /^[\da-f-]{36}$/);
    assert.equal(payment.exp - payment.iat, 30 * 86400);
    assert.equal(Date.parse(result.expiresAt), payment.exp * 1000);
    assert.equal(signature, createHmac('sha256', env.FYGARO_LINK_SECRET).update(`${header}.${payload}`).digest('base64url'));
    assert.equal((await generate({ amount: '1.00', currency: 'USD' })).status, 200);

    env.FYGARO_PAYMENT_LINK_URL = 'https://fygaro.com.example.test/en/pb/27a5f2bb-2e00-4dae-a2cb-052ae5b718d9/';
    assert.equal((await generate({ amount: '1.00', currency: 'USD' })).status, 503);
});
