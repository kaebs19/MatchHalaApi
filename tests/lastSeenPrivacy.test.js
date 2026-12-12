// node --test tests/lastSeenPrivacy.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { scrub, lastSeenPrivacy } = require('../middleware/lastSeenPrivacy');

const now = Date.parse('2026-12-12T12:00:00.000Z');
test('scrub: الأقدم من ساعة يصير null والأحدث يبقى', () => {
    const body = JSON.stringify({
        a: { lastLogin: '2026-12-12T11:30:00.000Z' },
        b: { lastLogin: '2026-12-11T09:00:00.123Z', name: 'x' },
        presence: { u1: { state: 'offline', lastSeen: '2026-12-10T00:00:00Z' }, u2: { state: 'away', lastSeen: '2026-12-12T11:59:00Z' } },
        c: { lastLogin: null }, d: { lastLoginAt: '2026-01-01T00:00:00Z' }
    });
    const out = JSON.parse(scrub(body, now));
    assert.equal(out.a.lastLogin, '2026-12-12T11:30:00.000Z');
    assert.equal(out.b.lastLogin, null);
    assert.equal(out.b.name, 'x');
    assert.equal(out.presence.u1.lastSeen, null);
    assert.equal(out.presence.u2.lastSeen, '2026-12-12T11:59:00Z');
    assert.equal(out.c.lastLogin, null);
    assert.equal(out.d.lastLoginAt, '2026-01-01T00:00:00Z'); // مفاتيح أخرى لا تُمسّ
});

test('الوسيط: المستخدم لا يرى القديم، والمشرف يراه، والنوع JSON', async () => {
    const app = express();
    app.use((req, res, next) => { req.user = { role: req.headers['x-role'] }; next(); });
    app.use('/api', lastSeenPrivacy);
    app.get('/api/x', (req, res) => res.json({ user: { lastLogin: new Date(Date.now() - 5 * 3600e3) } }));
    const server = app.listen(0);
    const get = (role) => new Promise((ok) => http.get({ port: server.address().port, path: '/api/x', headers: { 'x-role': role } }, (r) => {
        let d = ''; r.on('data', c => d += c); r.on('end', () => ok({ type: r.headers['content-type'], body: JSON.parse(d) }));
    }));
    const u = await get('user'), a = await get('admin');
    server.close();
    assert.equal(u.body.user.lastLogin, null);
    assert.match(u.type, /application\/json/);
    assert.ok(a.body.user.lastLogin);
});
