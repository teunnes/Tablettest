'use strict';

/*
 * Tablet Dashboard — biedt het dashboard aan vanaf je Homey, op http://<ip-van-je-homey>:8090
 *
 * - Praat zelf met Homey (geen API-sleutel nodig op tablets of telefoons).
 * - Stuurt live wijzigingen van apparaten door naar alle open dashboards.
 * - Bewaart de indeling en instellingen centraal: elk apparaat krijgt dezelfde.
 * - Houdt één Spotify-login bij en ververst zelf de toegangscode.
 * - Laat alleen gekoppelde apparaten toe; koppelen gaat met een code uit de app-instellingen.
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

const PAIR_MS = 10 * 60e3;        // zo lang is een koppelcode geldig
const PAIR_TRIES = 5;             // verkeerde codes per apparaat…
const PAIR_TRIES_TOTAL = 20;      // …en in totaal; daarna vervalt de code
const COOKIE = 'tabletdash';
// Voor een dashboard dat nog openstaat op een apparaat dat niet (meer) gekoppeld is: herladen, dan verschijnt het koppelscherm.
const SSE_RELOAD = 'retry: 10000\ndata: {"t":"do","do":"reload"}\n\n';

const b64url = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest();
const sameSecret = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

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
const readBody = (req, max = 5e6) => new Promise((resolve, reject) => {
  const chunks = []; let size = 0;
  req.on('data', c => { size += c.length; if (size > max) { reject(new Error('Te groot')); req.destroy(); } else chunks.push(c); });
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
    this.pairHtml = fs.readFileSync(path.join(__dirname, 'public', 'koppelen.html'), 'utf8');
    this.pairing = null;          // lopende koppelcode: { code, until, tries, by: { ip: aantal } }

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
    this.homey.setInterval(() => this.sweepMessages(), 60e3);   // verlopen meldingen opruimen
    this.homey.setInterval(() => this.sweepBoosts(), 30e3);     // thermostaat terugzetten na 'tijdelijk warmer'
    this.registerFlow();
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
      if (cmd.do === 'resetLayout') { const st = { ...this.store }; delete st.dash; this.saveLayout(st); }
      if (cmd.do === 'update') this.updateHtml();
      if (cmd.do === 'selftest') this.selfTest().catch(err => this.error('Test:', err.message));
      if (cmd.do === 'pair') this.startPairing();
      if (cmd.do === 'unpair' && cmd.id) this.unpair(cmd.id);
      if (cmd.do === 'unpairAll') this.unpair(null);
    }
    if (key === 'spotify' || key === 'store' || key === 'command' || key === 'devices') this.updateStatus();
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
      pairing: this.pairing ? { code: this.pairing.code, until: this.pairing.until } : null,
      pairNote: this.pairNote || null,
      devices: this.devices.map(({ id, name, created, seen }) => ({ id, name, created, seen })),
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
  /* Indeling gewijzigd of gewist: het volgnummer (rev) ophogen en de andere tablets laten weten dat er een nieuwe is. */
  saveLayout(st, from) {
    st.rev = (st.rev || 0) + 1;
    this.homey.settings.set('store', st);
    this.broadcast({ t: 'dash', rev: st.rev, from: from || null });
    return st.rev;
  }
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

  /* ---------- Toegang: alleen gekoppelde apparaten ----------
     Koppelen gaat met een code uit de app-instellingen: 10 minuten geldig en voor één apparaat. Het apparaat krijgt dan een
     eigen sleutel in een cookie. De app bewaart alleen de vingerafdruk van die sleutel, en je kunt elk apparaat los ontkoppelen. */
  get devices() { return this.homey.settings.get('devices') || []; }     // [{ id, hash, name, created, seen }]
  setDevices(list) { this.homey.settings.set('devices', list); }

  /* Het gekoppelde apparaat dat deze aanvraag doet, of null. */
  deviceOf(req) {
    const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([\\w-]+)\\.([\\w-]+)(?:;|$)'));
    const d = m && this.devices.find(x => x.id === m[1]);
    if (!d || !sameSecret(d.hash, sha256(m[2]).toString('hex'))) return null;
    if (Date.now() - d.seen > 60 * 60e3) this.setDevices(this.devices.map(x => (x.id === d.id ? { ...x, seen: Date.now() } : x)));
    return { id: d.id, name: d.name, key: m[2] };
  }
  setCookie(res, id, key) {    // 400 dagen is het langste dat browsers toestaan; elk bezoek verlengt het
    res.setHeader('Set-Cookie', `${COOKIE}=${id}.${key}; Max-Age=${400 * 86400}; Path=/; HttpOnly; SameSite=Lax`);
  }

  startPairing() {
    this.stopPairing(null);
    this.pairing = { code: String(crypto.randomInt(1e6)).padStart(6, '0'), until: Date.now() + PAIR_MS, tries: 0, by: {} };
    this.pairTimer = this.homey.setTimeout(() => this.stopPairing(null), PAIR_MS);
  }
  stopPairing(note) {
    if (this.pairTimer) this.homey.clearTimeout(this.pairTimer);
    this.pairTimer = null; this.pairing = null; this.pairNote = note;
    this.updateStatus();
  }

  async pair(req, res) {
    let o = null; try { o = JSON.parse((await readBody(req, 4096)).toString('utf8')); } catch (err) { /* geen geldige aanvraag */ }
    const p = this.pairing, ip = String(req.socket.remoteAddress);
    if (!p || Date.now() > p.until) return this.json(res, 403, { error: 'Er is nu geen code geldig. Tik in de Homey-app op “Apparaat koppelen” voor een nieuwe.' });
    const tooMany = 'Te vaak een verkeerde code. Vraag in de Homey-app een nieuwe aan.';
    if ((p.by[ip] || 0) >= PAIR_TRIES) return this.json(res, 429, { error: tooMany });
    if (!sameSecret(String((o && o.code) || '').replace(/\s/g, ''), p.code)) {
      p.by[ip] = (p.by[ip] || 0) + 1; p.tries += 1;
      if (p.tries >= PAIR_TRIES_TOTAL) this.stopPairing({ ok: false, text: 'Er is te vaak een verkeerde code geprobeerd. De code is daarom vervallen.' });
      return this.json(res, 403, { error: p.by[ip] >= PAIR_TRIES ? tooMany : 'Die code klopt niet. Kijk in de Homey-app en probeer het opnieuw.' });
    }
    const id = crypto.randomBytes(6).toString('hex'), key = b64url(crypto.randomBytes(32)), now = Date.now();
    const name = String(o.name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 40) || 'Apparaat';
    this.stopPairing({ ok: true, text: `${name} is gekoppeld.` });      // een code werkt maar één keer
    this.setDevices(this.devices.concat({ id, hash: sha256(key).toString('hex'), name, created: now, seen: now }));
    this.setCookie(res, id, key);
    return this.json(res, 200, { ok: true });
  }

  /* Eén apparaat ontkoppelen, of alle (id = null). Een open dashboard gaat meteen naar het koppelscherm. */
  unpair(id) {
    this.setDevices(id ? this.devices.filter(d => d.id !== id) : []);
    for (const c of [...this.clients]) if (!id || c.deviceId === id) { this.clients.delete(c); try { c.end(SSE_RELOAD); } catch (err) { /* al dicht */ } }
  }

  /* Antwoord aan een apparaat dat niet gekoppeld is: het koppelscherm, en verder niets. */
  refuse(req, res, p) {
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
      return res.end(this.pairHtml);
    }
    if (p === '/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' }); return res.end(SSE_RELOAD); }
    if (p === '/version') return this.json(res, 200, { hash: 'koppelen' });      // anders dan de open versie: het dashboard herlaadt zichzelf
    if (p === '/spotify/login' || p === '/spotify/callback') return this.redirect(res, '/');
    return this.json(res, 401, { error: 'Dit apparaat is niet gekoppeld' });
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

    if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (p === '/pair' && req.method === 'POST') return this.pair(req, res);
    // Alles hieronder is alleen voor gekoppelde apparaten.
    const device = this.deviceOf(req);
    if (!device) return this.refuse(req, res, p);

    if (p === '/' || p === '/index.html') { this.setCookie(res, device.id, device.key); return this.page(res); }
    if (p === '/events') return this.events(req, res, device);
    if (p.startsWith('/homey/api/')) return this.proxy(req, res, p.slice('/homey'.length) + url.search);

    if (p === '/store') {
      if (req.method === 'GET') return this.json(res, 200, this.store);
      if (req.method === 'PUT') {
        const part = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const st = { ...this.store }, layout = !!(part.dash && Array.isArray(part.dash.pages));
        if (part.settings && typeof part.settings === 'object') st.settings = { ...(st.settings || {}), ...part.settings };
        // Een tablet die met een oudere indeling werkt mag een nieuwere niet overschrijven: die krijgt de nieuwere terug.
        // (Zonder rev is het een dashboard van vóór deze controle; dat werkt zoals het altijd deed.)
        const conflict = layout && part.rev != null && part.rev !== (st.rev || 0);
        if (layout && !conflict) { st.dash = part.dash; this.saveLayout(st, part.from); }
        else this.homey.settings.set('store', st);
        if (conflict) return this.json(res, 409, { error: 'De indeling is intussen op een ander apparaat gewijzigd', dash: st.dash || null, rev: st.rev || 0 });
        return this.json(res, 200, { ok: true, rev: st.rev || 0 });
      }
    }

    if (p === '/version') return this.json(res, 200, { hash: this.htmlHash, version: this.homey.manifest.version });
    if (p === '/client' && req.method === 'POST') {
      const info = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      this.tablets = this.tablets || {};
      this.tablets[device.id] = { ...info, name: device.name, ip: req.socket.remoteAddress, at: Date.now() };
      return this.json(res, 200, { ok: true });
    }
    if (p === '/flow/button' && req.method === 'POST') {
      const { id } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const b = this.buttons().find(x => x.id === id); if (!b) return this.json(res, 404, { error: 'Knop onbekend' });
      await this.buttonTrigger.trigger({}, { id: b.id });
      return this.json(res, 200, { ok: true });
    }
    if (p === '/flow/dismiss' && req.method === 'POST') {
      const { id } = JSON.parse((await readBody(req)).toString('utf8') || '{}'), fs = this.flowState;
      this.setFlowState({ ...fs, messages: fs.messages.filter(m => m.id !== id) });
      return this.json(res, 200, { ok: true });
    }

    if ((p === '/boost/start' || p === '/boost/stop') && req.method === 'POST') {
      const o = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      try { if (p === '/boost/start') await this.boostStart(o); else await this.boostStop(String(o.id || '')); }
      catch (err) { return this.json(res, 400, { error: err.message, boosts: this.boosts }); }
      return this.json(res, 200, { ok: true, boosts: this.boosts });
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
      // 401 alleen als er echt geen login (meer) is; bij een storing 503, zodat een tablet de koppeling met rust laat.
      try { return this.json(res, 200, await this.spotifyToken()); }
      catch (err) { return this.sp.refresh ? this.json(res, 503, { error: err.message }) : this.json(res, 401, { error: 'not_logged_in' }); }
    }
    if (p === '/spotify/logout' && req.method === 'POST') { this.setSp({ refresh: null, access: null, expires: 0 }); return this.json(res, 200, { ok: true }); }

    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Niet gevonden');
  }

  get htmlHash() { return crypto.createHash('sha1').update(this.html).digest('hex').slice(0, 12); }

  page(res) {
    const sp = this.sp;
    const cfg = {
      version: this.homey.manifest.version,
      hash: this.htmlHash,
      store: this.store,
      dashRev: this.store.rev || 0,
      boosts: this.boosts,
      spotify: { clientId: sp.clientId || '', linked: !!sp.refresh },
      redirectUri: this.redirectUri(),
      pairing: true,               // andere apparaten hebben een koppelcode nodig
      notes: true,                 // een flow kan meldingen op de tijdlijn zetten
    };
    const inject = `<script>window.HOMEY_APP=${JSON.stringify(cfg).replace(/</g, '\\u003c')};</script>`;
    const html = this.html.replace(/<head>/i, () => '<head>' + inject);   // functie: tekens als $' in een tekstkaart blijven gewoon tekst
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  }

  /* Doorgeven aan de lokale Homey Web API, met de sleutel van deze app. */
  async proxy(req, res, apiPath) {
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
    const r = await this.callHomey(req.method, apiPath, body);
    res.writeHead(r.status, { 'Content-Type': r.headers['content-type'] || 'application/json', 'Cache-Control': 'no-store' });
    res.end(r.body);
  }
  async callHomey(method, apiPath, body) {
    const send = () => request(this.localUrl + apiPath, {
      method,
      headers: { Authorization: 'Bearer ' + this.token, ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}) },
      body,
    });
    let r = await send();
    if (r.status === 401) { this.token = await this.homey.api.getOwnerApiToken(); r = await send(); }
    return r;
  }

  /* ---------- Thermostaat tijdelijk warmer: de app onthoudt het en zet hem terug, ook als de tablet uit staat ---------- */
  get boosts() { return this.homey.settings.get('boosts') || {}; }     // { apparaat-id: { prev, temp, until } }
  setBoosts(b) { this.homey.settings.set('boosts', b); this.broadcast({ t: 'boosts', boosts: b }); }
  /* Ingestelde temperatuur; null als het apparaat (of de thermostaatfunctie) niet meer bestaat. Gooit een fout bij een storing. */
  async targetTemp(id) {
    const r = await this.callHomey('GET', '/api/manager/devices/device/' + encodeURIComponent(id));
    if (r.status === 404) return null;
    if (r.status !== 200) throw new Error('Homey ' + r.status);
    const d = JSON.parse(r.body.toString('utf8')), o = d.capabilitiesObj && d.capabilitiesObj.target_temperature;
    return o && typeof o.value === 'number' ? o.value : null;
  }
  async setTargetTemp(id, value) {
    const r = await this.callHomey('PUT', `/api/manager/devices/device/${encodeURIComponent(id)}/capability/target_temperature`, Buffer.from(JSON.stringify({ value })));
    if (r.status < 200 || r.status > 299) throw new Error('de thermostaat reageert niet (' + r.status + ')');
  }
  async boostStart({ id, temp, min }) {
    id = String(id || ''); temp = Number(temp); min = Number(min);
    if (!id || !(temp >= 10 && temp <= 28) || !(min >= 1 && min <= 24 * 60)) throw new Error('Ongeldige temperatuur of tijd');
    const cur = await this.targetTemp(id);
    if (cur == null) throw new Error('Thermostaat niet gevonden');
    if (cur >= temp) throw new Error(`De thermostaat staat al op ${String(cur).replace('.', ',')}°`);
    // Eerst onthouden, dan pas warmer zetten: valt de app er precies tussenin uit, dan gaat hij straks toch terug.
    this.setBoosts({ ...this.boosts, [id]: { prev: cur, temp, until: Date.now() + min * 60e3 } });
    try { await this.setTargetTemp(id, temp); }
    catch (err) { await this.boostStop(id).catch(() => {}); throw err; }   // misschien is hij tóch omgezet: dan weer terug
  }
  async boostStop(id) {
    const b = this.boosts[id]; if (!b) return;
    // Vanaf nu is hij afgelopen: lukt terugzetten even niet, dan probeert sweepBoosts het elke halve minuut opnieuw.
    if (b.until > Date.now()) this.setBoosts({ ...this.boosts, [id]: { ...b, until: Date.now() } });
    // Alleen terugzetten als niemand (of geen flow) de thermostaat intussen anders heeft gezet
    if (await this.targetTemp(id) === b.temp) await this.setTargetTemp(id, b.prev);
    const left = { ...this.boosts }; delete left[id]; this.setBoosts(left);
  }
  async sweepBoosts() {
    for (const [id, b] of Object.entries(this.boosts)) if (Date.now() >= b.until) await this.boostStop(id).catch(err => this.error('Thermostaat terugzetten:', err.message));
  }

  /* ---------- Alles testen (knop in de app-instellingen) ---------- */
  async selfTest() {
    const results = [], add = (name, ok, detail) => results.push({ name, ok, detail: detail || '' });
    const api = async path => {
      const r = await request(this.localUrl + '/api' + path, { headers: { Authorization: 'Bearer ' + this.token } });
      if (r.status !== 200) throw new Error('HTTP ' + r.status);
      return JSON.parse(r.body.toString('utf8') || 'null');
    };
    this.homey.settings.set('selftest', { running: true, at: Date.now(), results: [] });
    add('Webserver', !this.serverErr, this.serverErr || `poort ${this.port}`);
    let devices = {};
    try { devices = await api('/manager/devices/device'); add('Homey-apparaten lezen', true, Object.keys(devices).length + ' apparaten'); } catch (e) { add('Homey-apparaten lezen', false, e.message); }
    add('Live-verbinding', this.live, this.live ? 'wijzigingen komen direct binnen' : (this.rtErr || 'niet verbonden') + ' — dashboard ververst dan elke 4 s');
    try { const f = await api('/manager/flow/flow'); add('Flows lezen', true, Object.keys(f).length + ' flows (voor de knop- en espresso-tegel)'); } catch (e) { add('Flows lezen', false, e.message); }
    const notes = this.notes.length;
    add('Homey-tijdlijn', notes > 0, notes ? notes + (notes === 1 ? ' melding' : ' meldingen') + ' via een flow' : 'nog geen meldingen — maak een flow: als “Een notificatie is gemaakt”, dan “Zet een bericht op de tijdlijn”');
    try { const u = Object.values(await api('/manager/users/user') || {}); add('Wie is thuis', true, u.map(x => x.name.split(' ')[0] + (x.present ? ' thuis' : ' weg')).join(', ') || 'geen gebruikers'); } catch (e) { add('Wie is thuis', false, e.message); }
    try {
      const t = Object.values(await api('/manager/flowtoken/flowtoken') || {});
      const cals = [...new Set(t.map(x => (String(x.id || '').match(/ical_calendar_(.+)_today$/) || [])[1]).filter(Boolean))];
      const waste = cals.filter(c => /afval|vuil|container|huisvuil|mijnafval|waste|gft|plastic/i.test(c));
      add('Afvalkalender', waste.length > 0, !cals.length ? 'IcalCalendar-app niet gevonden'
        : waste.length > 1 ? `${waste.length} afvalagenda's (${waste.join(', ')}) — kies op de afvaltegel via ✎ de juiste` : 'agenda\'s: ' + cals.join(', '));
    } catch (e) { add('Afvalkalender', false, e.message); }
    const vac = Object.values(devices).find(d => d.capabilitiesObj && d.capabilitiesObj.vacuumcleaner_state);
    if (vac) {
      try {
        const id = `homey:device:${vac.id}:start_multi_room_cleaning_simple`, uri = `homey:device:${vac.id}`;
        const r = await api(`/manager/flow/flowcardaction/${encodeURIComponent(uri)}/${encodeURIComponent(id)}/autocomplete?name=rooms&query=`);
        const list = Array.isArray(r) ? r : (r && r.results) || [];
        add('Stofzuiger-kamers', list.length > 0, list.length ? list.filter(x => /rooms:\d+$/.test(String(x.id))).map(x => String(x.name).replace(/\s*\(.*\)$/, '')).join(', ') : 'geen kamers');
      } catch (e) { add('Stofzuiger-kamers', false, e.message); }
    }
    try { const r = await request(DEFAULT_REDIRECT + 'index.html?t=' + Date.now()); add('Nieuwste dashboard (GitHub)', r.status === 200, r.status === 200 ? (this.htmlSource || '') : 'HTTP ' + r.status); } catch (e) { add('Nieuwste dashboard (GitHub)', false, e.message); }
    if (this.sp.refresh) { try { await this.spotifyToken(); add('Spotify', true, 'gekoppeld, toegangscode ververst'); } catch (e) { add('Spotify', false, e.message); } }
    else add('Spotify', !!this.sp.clientId, this.sp.clientId ? 'Client ID staat erin, nog niet ingelogd' : 'nog niet ingesteld');
    add('Gekoppelde apparaten', this.devices.length > 0, this.devices.map(d => d.name).join(', ') || 'nog geen — tik hierboven op “Apparaat koppelen”');
    const tabs = Object.entries(this.tablets || {}).filter(([id, t]) => Date.now() - t.at < 24 * 3600e3 && this.devices.some(d => d.id === id)).map(([, t]) => t);
    if (!tabs.length) add('Tablets', false, 'nog geen dashboard geopend sinds de app startte');
    for (const t of tabs) {
      const min = Math.round((Date.now() - t.at) / 60e3);
      add('Tablet ' + (t.name || t.ip || ''), true, [t.fully ? 'Fully Kiosk' : 'browser', t.screen, t.fully ? (t.brightness ? 'helderheid ✓' : 'helderheid ✗') : '', t.tts ? 'spraak ✓' : 'spraak ✗', t.fully && !t.brightness ? '(zet in Fully: JavaScript-interface aan)' : '', min ? 'gezien ' + min + ' min geleden' : 'nu open'].filter(Boolean).join(' · '));
    }
    this.homey.settings.set('selftest', { running: false, at: Date.now(), results });
  }

  /* ---------- Tijdlijn ----------
     Homey laat apps de tijdlijn niet lezen (recht homey.notifications.readonly). Een flow stuurt nieuwe meldingen daarom door:
     als “Een notificatie is gemaakt”, dan “Zet een bericht op de tijdlijn”. */
  get notes() { return this.homey.settings.get('notes') || []; }      // [{ id, text, at }], oudste eerst
  addNote(text) {
    text = String(text || '').trim().slice(0, 300); if (!text) throw new Error('Geen tekst');
    const notes = this.notes.concat({ id: crypto.randomBytes(6).toString('hex'), text, at: Date.now() }).slice(-60);
    this.homey.settings.set('notes', notes); this.broadcast({ t: 'notes', notes });
  }

  /* ---------- Flowkaarten: Homey stuurt het dashboard aan ---------- */
  get flowState() { return this.homey.settings.get('flowState') || { messages: [], night: 'auto' }; }
  setFlowState(fs) { this.homey.settings.set('flowState', fs); this.broadcast({ t: 'flowstate', ...fs }); }

  pages() { const st = this.store; return st.dash && Array.isArray(st.dash.pages) ? st.dash.pages : []; }
  buttons() {
    const out = [];
    for (const pg of this.pages()) for (const t of pg.tiles || []) if (t.type === 'button') out.push({ id: t.id, name: t.label || 'Knop', description: pg.name });
    return out;
  }
  isNight() {
    const fs = this.flowState; if (fs.night === 'on') return true; if (fs.night === 'off') return false;
    const set = this.store.settings || {}; if (set.nightOn === 'off') return false;
    const hm = (x, d) => { const m = String(x || d).match(/(\d+):(\d+)/); return m ? +m[1] * 60 + +m[2] : 0; };
    const from = hm(set.nightFrom, '22:30'), to = hm(set.nightTo, '07:00'), d = new Date(), now = d.getHours() * 60 + d.getMinutes();
    // Homey draait in UTC-tijd van de klok van Homey zelf; gebruik de tijdzone van Homey
    let local = now;
    try { const tz = this.homey.clock.getTimezone(); const p = new Intl.DateTimeFormat('nl-NL', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(d).split(':'); local = +p[0] * 60 + +p[1]; } catch (err) { /* lokale tijd */ }
    return from <= to ? local >= from && local < to : local >= from || local < to;
  }
  sweepMessages() {
    const fs = this.flowState, now = Date.now(), keep = fs.messages.filter(m => !m.until || m.until > now);
    if (keep.length !== fs.messages.length) this.setFlowState({ ...fs, messages: keep });
  }
  untilFor(mode) {
    if (mode === '10m') return Date.now() + 10 * 60e3;
    if (mode === '1h') return Date.now() + 60 * 60e3;
    if (mode === 'today') {
      let tz = 'Europe/Amsterdam'; try { tz = this.homey.clock.getTimezone() || tz; } catch (err) { /* standaard */ }
      const now = new Date(), p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(now).split(':').map(Number);
      return now.getTime() + ((24 * 3600 - (p[0] * 3600 + p[1] * 60 + p[2])) * 1000);
    }
    return null;
  }
  registerFlow() {
    const f = this.homey.flow;
    this.buttonTrigger = f.getTriggerCard('button_pressed');
    this.buttonTrigger.registerRunListener(async (args, state) => args.button && args.button.id === state.id);
    this.buttonTrigger.registerArgumentAutocompleteListener('button', async q => this.buttons().filter(b => b.name.toLowerCase().includes(String(q || '').toLowerCase())));

    f.getConditionCard('night_active').registerRunListener(async () => this.isNight());

    f.getActionCard('show_message').registerRunListener(async args => {
      const text = String(args.message || '').trim(); if (!text) throw new Error('Geen tekst');
      const msg = { id: crypto.randomBytes(6).toString('hex'), text, icon: args.icon || 'info', color: args.color || 'blue', mode: args.mode || 'sticky', at: Date.now(), until: this.untilFor(args.mode) };
      const fs = this.flowState;
      const messages = fs.messages.filter(m => m.text !== text).concat(msg).slice(-20);   // zelfde tekst: vervangen
      this.setFlowState({ ...fs, messages });
      this.broadcast({ t: 'msg', msg });
    });
    f.getActionCard('clear_messages').registerRunListener(async args => {
      const q = String(args.match || '').trim().toLowerCase(), fs = this.flowState;
      this.setFlowState({ ...fs, messages: q ? fs.messages.filter(m => !m.text.toLowerCase().includes(q)) : [] });
    });
    f.getActionCard('timeline_add').registerRunListener(async args => this.addNote(args.message));
    const pageAction = f.getActionCard('show_page');
    pageAction.registerArgumentAutocompleteListener('page', async q => this.pages().map((p, i) => ({ id: i, name: p.name || 'Pagina ' + (i + 1) }))
      .filter(p => p.name.toLowerCase().includes(String(q || '').toLowerCase())));
    pageAction.registerRunListener(async args => {
      const i = this.pages().findIndex((p, n) => n === Number(args.page && args.page.id) || p.name === (args.page && args.page.name));
      if (i < 0) throw new Error('Pagina bestaat niet meer');
      this.broadcast({ t: 'do', do: 'page', page: i });
    });
    f.getActionCard('night_mode').registerRunListener(async args => this.setFlowState({ ...this.flowState, night: args.mode || 'auto' }));
    f.getActionCard('wake_screen').registerRunListener(async () => this.broadcast({ t: 'do', do: 'wake' }));
    f.getActionCard('speak').registerRunListener(async args => this.broadcast({ t: 'do', do: 'speak', text: String(args.text || '') }));
    f.getActionCard('reload').registerRunListener(async () => this.broadcast({ t: 'do', do: 'reload' }));
  }

  /* ---------- Live: Homey-socket → Server-Sent Events naar de dashboards ---------- */
  events(req, res, device) {
    res.deviceId = device.id;      // om de verbinding te sluiten als dit apparaat wordt ontkoppeld
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`data: ${JSON.stringify({ t: 'live', live: this.live, err: this.rtErr })}\n\n`);
    res.write(`data: ${JSON.stringify({ t: 'flowstate', ...this.flowState })}\n\n`);
    // Na een onderbreking kan de tablet iets gemist hebben: volgnummer van de indeling en 'tijdelijk warmer' meesturen.
    res.write(`data: ${JSON.stringify({ t: 'dash', rev: this.store.rev || 0 })}\n\n`);
    res.write(`data: ${JSON.stringify({ t: 'boosts', boosts: this.boosts })}\n\n`);
    res.write(`data: ${JSON.stringify({ t: 'notes', notes: this.notes })}\n\n`);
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
