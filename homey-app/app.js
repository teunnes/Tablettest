'use strict';

/*
 * Tablet Dashboard — biedt het dashboard aan vanaf je Homey, op http://<ip-van-je-homey>:8090
 *
 * - Praat zelf met Homey (geen API-sleutel nodig op tablets of telefoons).
 * - Stuurt live wijzigingen van apparaten door naar alle open dashboards.
 * - Bewaart de indeling en instellingen centraal: elk apparaat krijgt dezelfde.
 * - Houdt één Spotify-login bij en ververst zelf de toegangscode.
 */

const Homey = require('homey');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const io = require('socket.io-client');

const DEFAULT_PORT = 8090;
const DEFAULT_REDIRECT = 'https://teunnes.github.io/Tablettest/';
const SCOPES = [
  'user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing',
  'user-read-recently-played', 'playlist-read-private', 'playlist-read-collaborative',
  'user-library-read', 'user-library-modify', 'user-follow-read', 'user-top-read',
].join(' ');

const b64url = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/* Eenvoudige HTTP(S)-aanvraag met de ingebouwde modules (werkt op elke Node-versie). */
function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers, timeout: 20000 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('Time-out')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const readBody = req => new Promise((resolve, reject) => {
  const chunks = []; let size = 0;
  req.on('data', c => { size += c.length; if (size > 5e6) { reject(new Error('Te groot')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});

class TabletDashboard extends Homey.App {

  async onInit() {
    this.clients = new Set();
    this.pending = new Map();      // lopende Spotify-logins (nonce → verifier)
    this.live = false; this.rtErr = null;
    this.localUrl = String(await this.homey.api.getLocalUrl()).replace(/\/+$/, '');
    this.token = await this.homey.api.getOwnerApiToken();
    this.html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');

    // Nieuwere versie van het dashboard van GitHub halen (valt terug op de meegeleverde versie).
    this.updateHtml();
    this.homey.setInterval(() => this.updateHtml(), 60 * 60e3);

    // IP-adres van de Homey in je thuisnetwerk (voor het adres in de instellingen)
    this.ip = null;
    try { this.ip = String(await this.homey.cloud.getLocalAddress()).split(':')[0]; } catch (err) { /* niet beschikbaar */ }
    if (!this.ip) { try { this.ip = new URL(this.localUrl).hostname; } catch (err) { /* geen adres */ } }

    this.startServer();
    this.homey.settings.on('set', key => this.onSetting(key));

    this.homey.setInterval(() => this.broadcast(null), 25e3);   // houdt verbindingen open
    this.startRealtime().catch(err => { this.rtErr = err.message; this.error('Live:', err.message); });
  }

  startServer() {
    if (this.server) { try { this.server.close(); } catch (err) { /* al dicht */ } }
    for (const c of this.clients) { try { c.end(); } catch (err) { /* al dicht */ } }
    this.clients.clear();
    this.port = Number(this.homey.settings.get('port')) || DEFAULT_PORT;
    this.serverErr = null;
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch(err => { this.error(err); this.json(res, 500, { error: err.message }); });
    });
    this.server.on('error', err => {
      this.serverErr = err.code === 'EADDRINUSE' ? `poort ${this.port} is al in gebruik, kies een andere` : err.message;
      this.error('Webserver:', err.message); this.updateStatus();
    });
    this.server.listen(this.port, () => { this.log(`Dashboard draait op poort ${this.port}`); this.updateStatus(); });
  }

  /* Wijzigingen vanuit de instellingenpagina in de Homey-app */
  onSetting(key) {
    if (key === 'status') return;
    if (key === 'port') return this.startServer();
    if (key === 'autoUpdate') { this.updateHtml(); return this.updateStatus(); }
    if (key === 'command') {
      const cmd = this.homey.settings.get('command') || {};
      if (cmd.do === 'spotifyLogout') this.setSp({ refresh: null, access: null, expires: 0 });
      if (cmd.do === 'resetLayout') { const st = this.store; delete st.dash; this.homey.settings.set('store', st); }
      if (cmd.do === 'update') this.updateHtml();
    }
    if (key === 'spotify' || key === 'store' || key === 'command') this.updateStatus();
  }

  updateStatus() {
    const sp = this.sp, st = this.store;
    this.homey.settings.set('status', {
      address: this.ip ? `http://${this.ip}:${this.port}` : null,
      port: this.port,
      server: this.serverErr || 'ok',
      live: this.live, liveErr: this.rtErr,
      spotify: sp.refresh ? 'gekoppeld' : sp.clientId ? 'nog niet ingelogd' : 'niet ingesteld',
      pages: st.dash && Array.isArray(st.dash.pages) ? st.dash.pages.map(p => p.name) : [],
      source: this.htmlSource || 'ingebouwd',
      version: this.homey.manifest.version,
      at: Date.now(),
    });
  }

  async onUninit() {
    if (this.server) this.server.close();
    if (this.sock) this.sock.close();
  }

  /* ---------- Opslag ---------- */
  get store() { return this.homey.settings.get('store') || {}; }
  get sp() { return this.homey.settings.get('spotify') || {}; }
  setSp(part) { this.homey.settings.set('spotify', { ...this.sp, ...part }); }
  redirectUri() { return this.homey.settings.get('redirectUri') || DEFAULT_REDIRECT; }
  accountsUrl() { return this.homey.settings.get('spotifyAccountsUrl') || 'https://accounts.spotify.com'; }

  async updateHtml() {
    if (this.homey.settings.get('autoUpdate') === false) {
      this.html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8'); this.htmlSource = 'ingebouwd'; return;
    }
    try {
      const url = (this.homey.settings.get('htmlUrl') || DEFAULT_REDIRECT) + 'index.html?t=' + Date.now();
      const r = await request(url);
      const t = r.body.toString('utf8');
      if (r.status === 200 && t.includes('<html') && t.includes('window.HOMEY_APP')) { this.html = t; this.htmlSource = 'GitHub (' + new Date().toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' }) + ')'; }
    } catch (err) { this.log('Bijwerken van GitHub lukt niet, meegeleverde versie blijft:', err.message); }
    if (this.port) this.updateStatus();
  }

  /* ---------- Webserver ---------- */
  json(res, status, obj) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  }
  redirect(res, to) { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }); res.end(); }

  /* Alleen adressen uit je eigen netwerk: een website die zich als 'jouw Homey' voordoet (DNS-rebinding) komt er niet in. */
  allowedHost(host) {
    const h = String(host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    return /^(\d{1,3}\.){3}\d{1,3}$/.test(h) || h.includes(':') || /^[a-z0-9-]+$/.test(h) || h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.home.arpa');
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (!this.allowedHost(req.headers.host)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Alleen via het IP-adres van je Homey'); }
    // Iets wijzigen mag alleen vanaf het dashboard zelf, niet vanaf een andere website die je toevallig open hebt.
    const origin = req.headers.origin;
    if (!['GET', 'HEAD'].includes(req.method) && origin && origin !== 'null' && (() => { try { return new URL(origin).host !== req.headers.host; } catch (err) { return true; } })()) {
      return this.json(res, 403, { error: 'Niet toegestaan vanaf een andere website' });
    }
    if (!['GET', 'HEAD'].includes(req.method) && origin === 'null') return this.json(res, 403, { error: 'Niet toegestaan' });

    if (p === '/' || p === '/index.html') return this.page(res);
    if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (p === '/events') return this.events(req, res);
    if (p.startsWith('/homey/api/')) return this.proxy(req, res, p.slice('/homey'.length) + url.search);

    if (p === '/store') {
      if (req.method === 'GET') return this.json(res, 200, this.store);
      if (req.method === 'PUT') {
        const part = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const st = this.store;
        if (part.dash && Array.isArray(part.dash.pages)) st.dash = part.dash;
        if (part.settings && typeof part.settings === 'object') st.settings = { ...(st.settings || {}), ...part.settings };
        this.homey.settings.set('store', st);
        return this.json(res, 200, { ok: true });
      }
    }

    if (p === '/spotify/status') return this.json(res, 200, { clientId: this.sp.clientId || '', linked: !!this.sp.refresh });
    if (p === '/spotify/client' && req.method === 'POST') {
      const { clientId } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const id = String(clientId || '').trim();
      if (id && id !== this.sp.clientId) this.setSp({ clientId: id, refresh: null, access: null, expires: 0 });
      return this.json(res, 200, { ok: true });
    }
    if (p === '/spotify/login') return this.spotifyLogin(req, res);
    if (p === '/spotify/callback') return this.spotifyCallback(res, url.searchParams);
    if (p === '/spotify/token') {
      try { return this.json(res, 200, await this.spotifyToken()); } catch (err) { return this.json(res, 401, { error: err.message }); }
    }
    if (p === '/spotify/logout' && req.method === 'POST') { this.setSp({ refresh: null, access: null, expires: 0 }); return this.json(res, 200, { ok: true }); }

    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Niet gevonden');
  }

  page(res) {
    const sp = this.sp;
    const cfg = {
      version: this.homey.manifest.version,
      store: this.store,
      spotify: { clientId: sp.clientId || '', linked: !!sp.refresh },
      redirectUri: this.redirectUri(),
    };
    const inject = `<script>window.HOMEY_APP=${JSON.stringify(cfg).replace(/</g, '\\u003c')};</script>`;
    const html = this.html.replace(/<head>/i, '<head>' + inject);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  }

  /* Doorgeven aan de lokale Homey Web API, met de sleutel van deze app. */
  async proxy(req, res, apiPath) {
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
    const send = () => request(this.localUrl + apiPath, {
      method: req.method,
      headers: { Authorization: 'Bearer ' + this.token, ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}) },
      body,
    });
    let r = await send();
    if (r.status === 401) { this.token = await this.homey.api.getOwnerApiToken(); r = await send(); }
    res.writeHead(r.status, { 'Content-Type': r.headers['content-type'] || 'application/json', 'Cache-Control': 'no-store' });
    res.end(r.body);
  }

  /* ---------- Live: Homey-socket → Server-Sent Events naar de dashboards ---------- */
  events(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`data: ${JSON.stringify({ t: 'live', live: this.live, err: this.rtErr })}\n\n`);
    this.clients.add(res);
    req.on('close', () => this.clients.delete(res));
  }
  broadcast(msg) {
    const line = msg ? `data: ${JSON.stringify(msg)}\n\n` : ': ping\n\n';
    for (const c of this.clients) { try { c.write(line); } catch (err) { this.clients.delete(c); } }
  }
  setLive(v, err) {
    this.rtErr = err || null;
    if (this.live === v && !err) return;
    this.live = v; this.broadcast({ t: 'live', live: v, err: this.rtErr });
    this.updateStatus();
  }

  async startRealtime() {
    let homeyId = null;
    try { homeyId = (await request(this.localUrl + '/api/manager/system/ping')).headers['x-homey-id'] || null; } catch (err) { /* niet nodig */ }
    const sock = io(this.localUrl, { transports: ['websocket'], reconnection: true, reconnectionDelayMax: 15000 });
    this.sock = sock;
    sock.on('connect', () => sock.emit('handshakeClient', { token: this.token, homeyId }, (err, res) => {
      if (err || !res || !res.namespace) return this.setLive(false, (err && err.message) || String(err || 'geen namespace'));
      if (this.ns) { this.ns.removeAllListeners(); this.ns.close(); }
      const ns = sock.io.socket(res.namespace);
      this.ns = ns; this.subs = new Set();
      ns.on('connect', () => { this.setLive(true); this.subscribeAll().catch(e => this.error(e)); });
      ns.on('disconnect', () => { this.subs.clear(); this.setLive(false); });
      if (!ns.connected) ns.open();
    }));
    sock.on('disconnect', () => this.setLive(false));
    sock.on('connect_error', e => this.setLive(false, (e && e.message) || 'verbinding mislukt'));
    this.homey.setInterval(() => this.subscribeAll().catch(() => {}), 5 * 60e3);   // nieuwe apparaten
  }

  async subscribeAll() {
    const ns = this.ns;
    if (!ns || !ns.connected) return;
    const r = await request(this.localUrl + '/api/manager/devices/device', { headers: { Authorization: 'Bearer ' + this.token } });
    if (r.status !== 200) return;
    for (const id of Object.keys(JSON.parse(r.body.toString('utf8')))) {
      const uri = 'homey:device:' + id;
      if (this.subs.has(uri)) continue;
      this.subs.add(uri);
      ns.on(uri, (event, data) => {
        if (event === 'capability' && data && data.capabilityId) this.broadcast({ t: 'cap', id, cap: data.capabilityId, value: data.value });
        else if (event === 'update' && data && data.id) this.broadcast({ t: 'update', id, data });
      });
      ns.emit('subscribe', uri, err => { if (err) this.subs.delete(uri); });
    }
  }

  /* ---------- Spotify: één login voor alle apparaten ---------- */
  spotifyLogin(req, res) {
    const clientId = this.sp.clientId;
    if (!clientId) return this.redirect(res, '/?spotify=' + encodeURIComponent('vul eerst de Client ID in'));
    const verifier = b64url(crypto.randomBytes(64));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const nonce = b64url(crypto.randomBytes(12));
    const ret = 'http://' + req.headers.host;
    this.pending.set(nonce, { verifier, t: Date.now() });
    for (const [k, v] of this.pending) if (Date.now() - v.t > 15 * 60e3) this.pending.delete(k);
    const state = 'hd.' + b64url(JSON.stringify({ r: ret, n: nonce }));
    const q = new URLSearchParams({
      response_type: 'code', client_id: clientId, scope: SCOPES, redirect_uri: this.redirectUri(),
      code_challenge_method: 'S256', code_challenge: challenge, state,
    });
    return this.redirect(res, this.accountsUrl() + '/authorize?' + q);
  }

  async spotifyCallback(res, params) {
    if (params.get('error')) return this.redirect(res, '/?spotify=' + encodeURIComponent(params.get('error')));
    let nonce = '';
    try { nonce = JSON.parse(Buffer.from((params.get('state') || '').slice(3), 'base64').toString('utf8')).n; } catch (err) { /* ongeldig */ }
    const p = this.pending.get(nonce);
    if (!p) return this.redirect(res, '/?spotify=' + encodeURIComponent('login verlopen, probeer opnieuw'));
    this.pending.delete(nonce);
    try {
      await this.spotifyTokenRequest({
        grant_type: 'authorization_code', code: params.get('code'), redirect_uri: this.redirectUri(),
        client_id: this.sp.clientId, code_verifier: p.verifier,
      });
      return this.redirect(res, '/?spotify=ok');
    } catch (err) {
      return this.redirect(res, '/?spotify=' + encodeURIComponent(err.message));
    }
  }

  async spotifyTokenRequest(form) {
    const body = Buffer.from(new URLSearchParams(form).toString());
    const r = await request(this.accountsUrl() + '/api/token', {
      method: 'POST', body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': body.length },
    });
    let j = {}; try { j = JSON.parse(r.body.toString('utf8')); } catch (err) { /* leeg */ }
    if (r.status !== 200) {
      if (j.error === 'invalid_grant') this.setSp({ refresh: null, access: null, expires: 0 });
      throw new Error(j.error_description || j.error || 'Spotify ' + r.status);
    }
    this.setSp({ access: j.access_token, expires: Date.now() + (j.expires_in - 60) * 1000, ...(j.refresh_token ? { refresh: j.refresh_token } : {}) });
  }

  async spotifyToken() {
    const sp = this.sp;
    if (!sp.refresh) throw new Error('not_logged_in');
    if (!sp.access || Date.now() >= sp.expires) {
      this.refreshing = this.refreshing || this.spotifyTokenRequest({ grant_type: 'refresh_token', refresh_token: sp.refresh, client_id: sp.clientId })
        .finally(() => { this.refreshing = null; });
      await this.refreshing;
    }
    const now = this.sp;
    return { access_token: now.access, expires_at: now.expires };
  }

}

module.exports = TabletDashboard;
