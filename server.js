'use strict';
// AkkoordKast — gitaar-songbook met capo-advies, grepen, audio en Chromecast.
// Eén Node-service: HTTP + node:sqlite + statische bestanden uit public/.
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const chordpro = require('./lib/chordpro');
const capo = require('./lib/capo');
const voorstel = require('./lib/voorstel');
const grepen = require('./lib/grepen');
const gitaar = require('./lib/gitaar');
const tijdlijn = require('./lib/tijdlijn');
const week = require('./lib/week');
const backup = require('./lib/backup');
const overgangen = require('./lib/overgangen');
const analyse = require('./lib/analyse');
const spotify = require('./lib/spotify');
const muziekbestand = require('./lib/muziekbestand');
const youtube = require('./lib/youtube');
const downloader = require('./lib/downloader');
const schijf = require('./lib/schijf');
const beheer = require('./lib/beheer');
const theorie = require('./lib/theorie');
const bron = require('./liedjes-bron');

const PORT = Number(process.env.PORT || 8090);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MEDIA_DIR = process.env.MEDIA_DIR || path.join(DATA_DIR, 'media');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'akkoordkast.db');
const CAST_PYTHON = process.env.CAST_PYTHON || 'python3';
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const { spawn: spawnKind } = require('child_process');
const CAST_HELPER = process.env.CAST_HELPER
  ? path.resolve(process.env.CAST_HELPER)
  : path.join(__dirname, 'scripts', 'cast-helper.py');
const EIGEN_START = 900000;
const GESTART = new Date().toISOString();
const VERSIE = '1.74.0';
// Een update-script binnen de container mag alleen als het er echt staat en
// uitvoerbaar is; standaard is dat niet zo, want bijwerken hoort op de host te
// gebeuren (daar zit pct en systemctl).
const UPDATE_SCRIPT = process.env.UPDATE_SCRIPT || '';

fs.mkdirSync(MEDIA_DIR, { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'audio'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'preview'), { recursive: true });

// ---------------------------------------------------------------- database ---
const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS liedjes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    titel TEXT NOT NULL,
    artiest TEXT NOT NULL DEFAULT '',
    taal TEXT NOT NULL DEFAULT 'nl',
    genre TEXT NOT NULL DEFAULT 'Eigen',
    moeilijkheid INTEGER NOT NULL DEFAULT 2,
    toonsoort TEXT NOT NULL DEFAULT '',
    tempo INTEGER NOT NULL DEFAULT 84,
    strum TEXT NOT NULL DEFAULT 'D DU UDU',
    bron TEXT NOT NULL DEFAULT '',
    youtube TEXT NOT NULL DEFAULT '',
    notitie TEXT NOT NULL DEFAULT '',
    chordpro TEXT NOT NULL,
    audio_bestand TEXT NOT NULL DEFAULT '',
    audio_titel TEXT NOT NULL DEFAULT '',
    aangemaakt TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS imports (
    pad TEXT PRIMARY KEY,
    grootte INTEGER NOT NULL DEFAULT 0,
    liedje_id INTEGER NOT NULL DEFAULT 0,
    wanneer TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS liedje_youtube (
    liedje_id INTEGER PRIMARY KEY,
    video TEXT NOT NULL,
    wanneer TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS liedje_muziek (
    liedje_id INTEGER PRIMARY KEY,
    pad TEXT NOT NULL,
    titel TEXT NOT NULL DEFAULT '',
    wanneer TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS spotify_koppelingen (
    liedje_id INTEGER PRIMARY KEY,
    uri TEXT NOT NULL DEFAULT '',
    soort TEXT NOT NULL DEFAULT 'track',
    id TEXT NOT NULL DEFAULT '',
    titel TEXT NOT NULL DEFAULT '',
    artiest TEXT NOT NULL DEFAULT '',
    embed TEXT NOT NULL DEFAULT '',
    toegevoegd TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS instellingen (
    sleutel TEXT PRIMARY KEY,
    waarde TEXT NOT NULL DEFAULT ''
  );
  -- Wie is de beheerder? Alleen de afdruk van het wachtwoord (nooit het wachtwoord zelf) en
  -- de sessies die hij heeft openstaan, met een vervaldatum.
  CREATE TABLE IF NOT EXISTS sessies (
    token TEXT PRIMARY KEY,
    tot INTEGER NOT NULL DEFAULT 0,
    wanneer TEXT NOT NULL DEFAULT ''
  );
  -- Wie er met Google inlogt: één rij per account, aan een profiel gekoppeld. Zo staan je favorieten,
  -- setlists en eigen liedjes er op elk apparaat — ze staan op deze machine, niet in de browser.
  -- Alleen het account zelf (nummer, e-mail, naam) wordt bewaard: nooit een sleutel of token.
  CREATE TABLE IF NOT EXISTS gebruikers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    onderwerp TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL DEFAULT '',
    naam TEXT NOT NULL DEFAULT '',
    profiel_id INTEGER NOT NULL DEFAULT 0,
    rol TEXT NOT NULL DEFAULT 'lid',
    aangemaakt TEXT NOT NULL DEFAULT '',
    gezien TEXT NOT NULL DEFAULT ''
  );
  -- Wie gebruikt de app: elk profiel heeft zijn eigen favorieten, labels,
  -- speelgeschiedenis en oefensessies.
  CREATE TABLE IF NOT EXISTS profielen (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    naam TEXT NOT NULL,
    aangemaakt TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS favorieten (
    profiel_id INTEGER NOT NULL,
    liedje_id INTEGER NOT NULL,
    aangeemaakt TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (profiel_id, liedje_id)
  );
  -- Wat jij zelf bij een liedje schrijft ("tweede couplet rustig", "capo 2 klinkt beter").
  -- Hoort bij het profiel, niet bij het liedje: het liedje zelf blijft voor iedereen gelijk.
  CREATE TABLE IF NOT EXISTS aantekeningen (
    profiel_id INTEGER NOT NULL,
    liedje_id INTEGER NOT NULL,
    tekst TEXT NOT NULL DEFAULT '',
    gewijzigd TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (profiel_id, liedje_id)
  );
  CREATE TABLE IF NOT EXISTS labels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profiel_id INTEGER NOT NULL,
    naam TEXT NOT NULL,
    aangemaakt TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS liedje_labels (
    profiel_id INTEGER NOT NULL,
    liedje_id INTEGER NOT NULL,
    label_id INTEGER NOT NULL,
    PRIMARY KEY (profiel_id, liedje_id, label_id)
  );
  -- Laatst gespeeld: één rij per liedje per profiel, met hoe vaak en wanneer.
  CREATE TABLE IF NOT EXISTS gespeeld (
    profiel_id INTEGER NOT NULL,
    liedje_id INTEGER NOT NULL,
    moment TEXT NOT NULL DEFAULT '',
    aantal INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (profiel_id, liedje_id)
  );
  CREATE TABLE IF NOT EXISTS oefensessies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profiel_id INTEGER NOT NULL,
    moment TEXT NOT NULL DEFAULT '',
    soort TEXT NOT NULL DEFAULT '',
    seconden INTEGER NOT NULL DEFAULT 0,
    wissels INTEGER NOT NULL DEFAULT 0,
    akkoorden TEXT NOT NULL DEFAULT ''
  );
`);

db.exec(`
  -- Een deellink: een setlist die je iemand anders kunt geven zonder de app zelf open te zetten.
  -- De link is een teken van willekeurige tekens; wie hem heeft, mag die ene setlist lezen.
  CREATE TABLE IF NOT EXISTS deellinks (
    token TEXT PRIMARY KEY,
    setlist_id INTEGER NOT NULL,
    profiel_id INTEGER NOT NULL,
    naam TEXT NOT NULL DEFAULT '',
    gemaakt TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS setlists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profiel_id INTEGER NOT NULL,
    naam TEXT NOT NULL DEFAULT '',
    gemaakt TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS setlist_liedjes (
    setlist_id INTEGER NOT NULL,
    liedje_id INTEGER NOT NULL,
    volgorde INTEGER NOT NULL DEFAULT 0
  );

  -- Filters die de beheerder zelf toevoegt (een taal of een genre), ook als er nog geen
  -- liedje bij hoort. De waarden van de meegeleverde liedjes komen uit de gegevensbestanden.
  CREATE TABLE IF NOT EXISTS filters (
    soort TEXT NOT NULL,
    waarde TEXT NOT NULL,
    gemaakt TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (soort, waarde)
  );

  -- Welke filters bij welk liedje horen. Dit geldt voor alle liedjes: de meegeleverde én de
  -- eigen liedjes. Een koppeling gaat voor de waarde die in het liedje zelf staat.
  CREATE TABLE IF NOT EXISTS liedje_filters (
    liedje_id INTEGER NOT NULL,
    soort TEXT NOT NULL,
    waarde TEXT NOT NULL,
    PRIMARY KEY (liedje_id, soort, waarde)
  );

  -- Een meegeleverd liedje kan de beheerder niet weggooien (het zit in de bestanden van de app),
  -- maar wel verbergen. Zo kan hij het uit de lijsten en de filters houden en later terugzetten.
  CREATE TABLE IF NOT EXISTS verborgen_liedjes (
    liedje_id INTEGER PRIMARY KEY,
    sinds TEXT NOT NULL DEFAULT ''
  );

  -- Verzoekjes: liedjes waar iemand om vraagt (van een ander profiel, of van iemand die even
  -- meekeek). De beheerder ziet ze in de app en vinkt ze af of gooit ze weg.
  CREATE TABLE IF NOT EXISTS verzoeken (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profiel_id INTEGER NOT NULL,
    naam TEXT NOT NULL DEFAULT '',
    liedje_id INTEGER NOT NULL,
    vraag TEXT NOT NULL DEFAULT '',
    bericht TEXT NOT NULL DEFAULT '',
    gemaakt TEXT NOT NULL,
    gedaan INTEGER NOT NULL DEFAULT 0,
    gedaan_op TEXT NOT NULL DEFAULT ''
  );
`);

// Er is altijd minstens één profiel: zonder profiel weet de app niet van wie de
// favorieten zijn.
// Een oudere database heeft deze kolom nog niet; die zetten we er zonder verlies bij.
const PROFIEL_KOLOMMEN = db.prepare('PRAGMA table_info(profielen)').all().map(k => String(k.name));
if (!PROFIEL_KOLOMMEN.includes('is_beheer')) {
  db.prepare('ALTER TABLE profielen ADD COLUMN is_beheer INTEGER NOT NULL DEFAULT 0').run();
}

if (!db.prepare('SELECT COUNT(*) AS n FROM profielen').get().n) {
  db.prepare('INSERT INTO profielen (naam, aangemaakt) VALUES (?, ?)').run('Standaard', new Date().toISOString());
}

// Migratie: een liedje kan een herkend akkoordschema per maat en een maatsoort
// hebben (gevuld door de muziekanalyse van een upload).
for (const kolom of [
  "ALTER TABLE liedjes ADD COLUMN akkoorden_per_maat TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE liedjes ADD COLUMN maatsoort INTEGER NOT NULL DEFAULT 4",
  "ALTER TABLE liedjes ADD COLUMN eerste_tel REAL NOT NULL DEFAULT 0",
  "ALTER TABLE liedjes ADD COLUMN tekst TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE liedjes ADD COLUMN tekst_van TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE liedjes ADD COLUMN gedownload INTEGER NOT NULL DEFAULT 0"
]) {
  try { db.exec(kolom); } catch (e) { /* de kolom bestaat al */ }
}

// Migratie: een liedje dat via de downloadfunctie (een link naar mp3) binnenkwam draagt vanaf nu een
// vlag. Zo vindt de beheerder ze in één keer terug en kan hij ze opruimen, ook als er later een titel
// of artiest is aangepast. Wat er al stond — artiest of genre 'Gedownload' — zetten we één keer om.
try {
  db.prepare("UPDATE liedjes SET gedownload = 1 WHERE gedownload = 0 AND (artiest = 'Gedownload' OR genre = 'Gedownload')").run();
} catch (e) { /* de kolom bestaat nog niet */ }

// Migratie: een verzoekje mag ook een vraag zijn om een liedje dat nog niet in het liedboek staat
// (vrije tekst); dan is liedje_id 0 en staat de titel in vraag.
try { db.exec("ALTER TABLE verzoeken ADD COLUMN vraag TEXT NOT NULL DEFAULT ''"); } catch (e) { /* de kolom bestaat al */ }
// Een sessie kan ook van een Google-aanmelding zijn; dan weten we wie het is en welk profiel erbij hoort.
try { db.exec('ALTER TABLE sessies ADD COLUMN gebruiker_id INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* de kolom bestaat al */ }
try { db.exec('ALTER TABLE sessies ADD COLUMN profiel_id INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* de kolom bestaat al */ }

const SLEUTELS = ['cast_apparaat', 'cast_naam', 'laatste_liedje', 'spotify_client_id', 'spotify_client_secret', 'spotify_markt', 'spotify_token', 'spotify_token_verloopt'];

function zetInstelling(sleutel, waarde) {
  db.prepare('INSERT INTO instellingen (sleutel, waarde) VALUES (?, ?) ON CONFLICT(sleutel) DO UPDATE SET waarde = excluded.waarde')
    .run(String(sleutel), String(waarde == null ? '' : waarde));
}
function leesInstelling(sleutel, standaard) {
  const rij = db.prepare('SELECT waarde FROM instellingen WHERE sleutel = ?').get(String(sleutel));
  return rij ? rij.waarde : (standaard === undefined ? '' : standaard);
}
// --- de beheerder ------------------------------------------------------------
// Lezen (zoeken, spelen, leren, je favorieten) kan iedereen. Iets toevoegen of veranderen op
// de machine hoort bij de beheerder: muziek uploaden, een map laten omzetten, een link naar
// mp3 halen, eigen liedjes bewerken, de back-up en de bijwerking.
const SESSIEKOEKJE = 'ak_beheer';
const SLEUTEL_WACHTWOORD = 'beheer_hash';
const GEVOELIGE_INSTELLINGEN = ['spotify_client_id', 'spotify_client_secret', 'spotify_token', 'spotify_token_verloopt',
  'google_client_id', 'google_client_secret'];
const MAX_POGINGEN = 10;
const POGINGVENSTER_MS = 15 * 60 * 1000;
const pogingen = new Map();   // per adres: hoeveel keer fout, en sinds wanneer

function leesCookies(req) {
  const uit = {};
  for (const stuk of String(req.headers.cookie || '').split(';')) {
    const i = stuk.indexOf('=');
    if (i < 0) continue;
    const naam = stuk.slice(0, i).trim();
    if (!naam) continue;
    uit[naam] = decodeURIComponent(stuk.slice(i + 1).trim());
  }
  return uit;
}

function wachtwoordAfdruk() {
  return leesInstelling(SLEUTEL_WACHTWOORD, '');
}

// De sessie achter dit verzoek: die van de beheerder met zijn wachtwoord, of die van iemand die
// met Google is aangemeld.
function sessieVan(req) {
  const token = leesCookies(req)[SESSIEKOEKJE] || '';
  if (!token) return null;
  let rij = null;
  try {
    rij = db.prepare('SELECT * FROM sessies WHERE token = ?').get(token);
  } catch (e) {
    return null;
  }
  if (!rij) return null;
  if (Number(rij.tot) < Date.now()) {
    db.prepare('DELETE FROM sessies WHERE token = ?').run(token);
    return null;
  }
  return rij;
}

function isBeheerder(req) {
  const rij = sessieVan(req);
  if (!rij) return false;
  const gebruikerId = Number(rij.gebruiker_id || 0);
  // Een sessie zonder gebruiker is de wachtwoordsessie van de beheerder zelf.
  if (!gebruikerId) return true;
  try {
    const g = db.prepare('SELECT rol FROM gebruikers WHERE id = ?').get(gebruikerId);
    return !!(g && String(g.rol) === 'beheerder');
  } catch (e) {
    return false;
  }
}

// Wie is er aangemeld? Leeg bij de wachtwoordsessie, anders de gebruiker erachter.
function gebruikerVanSessie(req) {
  const rij = sessieVan(req);
  const id = rij ? Number(rij.gebruiker_id || 0) : 0;
  if (!id) return null;
  try {
    return db.prepare('SELECT id, email, naam, profiel_id, rol, gezien FROM gebruikers WHERE id = ?').get(id) || null;
  } catch (e) {
    return null;
  }
}

// Een tweede koekje naast een bestaand koekje zetten (setHeader zou de eerste overschrijven).
function voegKoekjeToe(res, waarde) {
  const oud = res.getHeader('set-cookie');
  const lijst = oud ? (Array.isArray(oud) ? oud.slice() : [String(oud)]) : [];
  lijst.push(waarde);
  res.setHeader('set-cookie', lijst);
}

function beginSessie(res, extra) {
  const token = beheer.nieuwToken();
  const tot = Date.now() + beheer.SESSIE_DAGEN * 24 * 60 * 60 * 1000;
  const gebruikerId = Number((extra && extra.gebruikerId) || 0);
  const profielId = Number((extra && extra.profielId) || 0);
  db.prepare('INSERT INTO sessies (token, tot, wanneer, gebruiker_id, profiel_id) VALUES (?, ?, ?, ?, ?)')
    .run(token, tot, new Date().toISOString(), gebruikerId, profielId);
  // Oude sessies opruimen, zodat de tabel niet vol loopt.
  db.prepare('DELETE FROM sessies WHERE tot < ?').run(Date.now());
  voegKoekjeToe(res, SESSIEKOEKJE + '=' + token + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' +
    (beheer.SESSIE_DAGEN * 24 * 60 * 60));
  return token;
}

function beeindigSessie(req, res) {
  const token = leesCookies(req)[SESSIEKOEKJE] || '';
  if (token) db.prepare('DELETE FROM sessies WHERE token = ?').run(token);
  voegKoekjeToe(res, SESSIEKOEKJE + '=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
}

// --- inloggen met Google ------------------------------------------------------
// Wie met Google inlogt krijgt een sessie die aan een profiel hangt, zodat zijn gegevens op elk
// apparaat klaarstaan. Alleen accounts die de beheerder zelf aan een profiel koppelt mogen binnen:
// de app staat op internet, dus er is geen open inschrijving. Er wordt nooit een sleutel bewaard.
const GOOGLE_AUTH = process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const GOOGLE_TOKENINFO = process.env.GOOGLE_TOKENINFO_URL || 'https://oauth2.googleapis.com/tokeninfo';
const LOGINKOEKJE = 'ak_login';

function googleInstellingen() {
  return {
    clientId: leesInstelling('google_client_id', ''),
    clientSecret: leesInstelling('google_client_secret', ''),
    terugkeer: leesInstelling('google_terugkeer', '')
  };
}

function googleKlaar() {
  const inst = googleInstellingen();
  return !!(inst.clientId && inst.clientSecret);
}

// Waar Google terugkomt. Achter de tunnel staat het echte schema in x-forwarded-proto; is er een vast
// adres ingevuld, dan wint dat.
function terugkeerAdres(req) {
  const inst = googleInstellingen();
  if (inst.terugkeer) return inst.terugkeer;
  const kop = (req && req.headers) || {};
  const gastheer = String(kop['x-forwarded-host'] || kop.host || '').split(',')[0].trim() || ('localhost:' + PORT);
  const schema = String(kop['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  return schema + '://' + gastheer + '/api/inloggen/google/terug';
}

function basis64url(tekst) {
  return Buffer.from(tekst, 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function zetLoginKoekje(res, staat) {
  voegKoekjeToe(res, LOGINKOEKJE + '=' + basis64url(JSON.stringify(staat)) +
    '; HttpOnly; SameSite=Lax; Path=/; Max-Age=900');
}

function leesLoginKoekje(req) {
  const ruw = leesCookies(req)[LOGINKOEKJE] || '';
  if (!ruw) return null;
  try { return JSON.parse(Buffer.from(ruw, 'base64').toString('utf8')); } catch (e) { return null; }
}

function wisLoginKoekje(res) {
  voegKoekjeToe(res, LOGINKOEKJE + '=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
}

// Terug naar de app zelf, met een korte boodschap die de pagina kan laten zien.
function naarDeApp(res, melding, extra) {
  const p = new URLSearchParams(Object.assign({ inloggen: melding }, extra || {}));
  res.writeHead(302, { location: '/?' + p.toString() });
  res.end();
}

function googleStart(req, res, query) {
  const inst = googleInstellingen();
  if (!googleKlaar()) { naarDeApp(res, 'niet-ingesteld'); return; }
  const koppel = String(query.get('koppel') || '').trim();
  if (koppel && !isBeheerder(req)) { naarDeApp(res, 'alleen-beheerder'); return; }
  const staat = beheer.nieuwToken();
  const verifier = beheer.nieuwToken() + beheer.nieuwToken();
  zetLoginKoekje(res, { staat: staat, verifier: verifier, koppel: koppel });
  const p = new URLSearchParams({
    client_id: inst.clientId,
    redirect_uri: terugkeerAdres(req),
    response_type: 'code',
    scope: 'openid email profile',
    state: staat,
    code_challenge: basis64url(crypto.createHash('sha256').update(verifier, 'utf8').digest('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')),
    code_challenge_method: 'S256',
    prompt: 'select_account'
  });
  res.writeHead(302, { location: GOOGLE_AUTH + '?' + p.toString() });
  res.end();
}

async function googleTerug(req, res, query) {
  const inst = googleInstellingen();
  const koekje = leesLoginKoekje(req);
  const mis = (reden) => naarDeApp(res, 'mis', { reden: reden });
  if (!googleKlaar()) return mis('niet-ingesteld');
  if (String(query.get('error') || '')) return mis(String(query.get('error')));
  if (!koekje || !koekje.staat || !koekje.verifier) return mis('geen-aanmelding');
  if (String(query.get('state') || '') !== String(koekje.staat)) return mis('state-klopt-niet');
  const code = String(query.get('code') || '');
  if (!code) return mis('geen-code');

  let token = null;
  try {
    const antwoord = await fetch(GOOGLE_TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: code,
        client_id: inst.clientId,
        client_secret: inst.clientSecret,
        redirect_uri: terugkeerAdres(req),
        grant_type: 'authorization_code',
        code_verifier: String(koekje.verifier)
      })
    });
    token = await antwoord.json();
  } catch (e) {
    return mis('google-onbereikbaar');
  }
  if (!token || !token.id_token) return mis(token && token.error ? String(token.error) : 'geen-bewijs');

  let info = null;
  try {
    const antwoord = await fetch(GOOGLE_TOKENINFO + '?id_token=' + encodeURIComponent(String(token.id_token)));
    info = await antwoord.json();
  } catch (e) {
    return mis('google-onbereikbaar');
  }
  // Het bewijs moet bij deze app horen, van Google komen en een bevestigd adres hebben.
  if (!info || String(info.aud || '') !== String(inst.clientId)) return mis('ander-app');
  if (String(info.email_verified || '') === 'false') return mis('adres-niet-bevestigd');
  const onderwerp = String(info.sub || '').trim();
  if (!onderwerp) return mis('geen-account');
  const email = String(info.email || '').slice(0, 160);
  const naam = String(info.name || info.email || '').slice(0, 80);
  const nu = new Date().toISOString();

  let rij = null;
  try { rij = db.prepare('SELECT * FROM gebruikers WHERE onderwerp = ?').get(onderwerp); } catch (e) { rij = null; }

  // Koppelen (alleen vanaf het beheerderscherm): dit account aan een profiel hangen.
  const koppelAan = Number(koekje.koppel || 0);
  if (koppelAan) {
    if (!isBeheerder(req)) return mis('alleen-beheerder');
    const profiel = db.prepare('SELECT id FROM profielen WHERE id = ?').get(koppelAan);
    if (!profiel) return mis('profiel-bestaat-niet');
    const rol = Number(koppelAan) === Number(beheerProfiel().id) ? 'beheerder' : 'lid';
    if (rij) {
      db.prepare('UPDATE gebruikers SET email = ?, naam = ?, profiel_id = ?, rol = ?, gezien = ? WHERE id = ?')
        .run(email, naam, koppelAan, rol, nu, rij.id);
    } else {
      db.prepare('INSERT INTO gebruikers (onderwerp, email, naam, profiel_id, rol, aangemaakt, gezien) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(onderwerp, email, naam, koppelAan, rol, nu, nu);
    }
    try { rij = db.prepare('SELECT * FROM gebruikers WHERE onderwerp = ?').get(onderwerp); } catch (e) { rij = null; }
  }

  if (!rij) { wisLoginKoekje(res); return mis('niet-gekoppeld'); }
  db.prepare('UPDATE gebruikers SET gezien = ?, email = ?, naam = ? WHERE id = ?').run(nu, email, naam, rij.id);
  beginSessie(res, { gebruikerId: Number(rij.id), profielId: Number(rij.profiel_id) });
  wisLoginKoekje(res);
  naarDeApp(res, koppelAan ? 'gekoppeld' : 'aangemeld', { profiel: String(Number(rij.profiel_id)) });
}

// Te veel foute pogingen van hetzelfde adres? Dan even niet meer.
function teVeelPogingen(req) {
  const adres = String(req.socket && req.socket.remoteAddress || '?');
  const nu = Date.now();
  const staat = pogingen.get(adres);
  if (!staat || nu - staat.sinds > POGINGVENSTER_MS) {
    pogingen.set(adres, { aantal: 0, sinds: nu });
    return false;
  }
  return staat.aantal >= MAX_POGINGEN;
}

function telPoging(req, goed) {
  const adres = String(req.socket && req.socket.remoteAddress || '?');
  if (goed) {
    pogingen.delete(adres);
    return;
  }
  const staat = pogingen.get(adres) || { aantal: 0, sinds: Date.now() };
  staat.aantal += 1;
  pogingen.set(adres, staat);
}

// Wat de beheerder wel en niet mag: alles wat iets toevoegt of verandert.
function beheerNodig(pad, methode) {
  if (methode === 'GET' || methode === 'HEAD') return false;
  if (pad === '/api/beheer' || pad.startsWith('/api/beheer/')) return false;
  if (pad === '/api/mappen' || pad === '/api/mappen/weg') return true;
  if (pad === '/api/muziek' || pad === '/api/youtube') return true;
  if (pad === '/api/wachter') return true;
  if (pad === '/api/downloadbestemmingen') return true;
  if (pad === '/api/cloud') return true;
  if (pad === '/api/inloggen/instellingen' || pad === '/api/gebruikers/los') return true;
  if (pad === '/api/handleiding') return true;
  if (/^\/api\/(upload|download|scan|backup|update|analyse|import)/.test(pad)) return true;
  if (/^\/api\/liedjes(\/|$)/.test(pad)) return true;
  if (/^\/api\/media\//.test(pad)) return true;
  if (/^\/api\/spotify\//.test(pad)) return true;
  return false;
}

function alleInstellingen() {
  const uit = {};
  for (const rij of db.prepare('SELECT sleutel, waarde FROM instellingen').all()) uit[rij.sleutel] = rij.waarde;
  return uit;
}

// ----------------------------------------------------------------- profielen ---
// Het beheerdersprofiel: het profiel waarin je muziek toevoegt. Het bestaat altijd en kan niet
// worden weggegooid, zodat je gewone profielen (voor het gezin, per persoon, voor een optreden)
// schoon blijven: daar staat het gereedschap om iets toe te voegen niet in.
const BEHEER_PROFIEL_NAAM = 'Admin';

function beheerProfiel() {
  let rij = db.prepare('SELECT id, naam FROM profielen WHERE is_beheer = 1 ORDER BY id LIMIT 1').get();
  if (rij) return { id: Number(rij.id), naam: String(rij.naam) };
  db.prepare('INSERT INTO profielen (naam, aangemaakt, is_beheer) VALUES (?, ?, 1)')
    .run(BEHEER_PROFIEL_NAAM, new Date().toISOString());
  rij = db.prepare('SELECT id, naam FROM profielen WHERE is_beheer = 1 ORDER BY id LIMIT 1').get();
  return { id: Number(rij.id), naam: String(rij.naam) };
}

// Is het profiel dat deze bezoeker gebruikt het beheerdersprofiel?
function isBeheerProfiel(req, query) {
  const baas = beheerProfiel();
  if (!baas) return false;
  return Number(profielVan(req, query)) === Number(baas.id);
}

function profielLijst() {
  beheerProfiel();   // bestaat hij nog niet, dan komt hij hier te staan
  return db.prepare('SELECT id, naam, aangemaakt, is_beheer FROM profielen ORDER BY id').all()
    .map(rij => ({
      id: Number(rij.id),
      naam: String(rij.naam),
      aangemaakt: String(rij.aangemaakt || ''),
      beheer: !!rij.is_beheer
    }));
}

// Welk profiel hoort bij dit verzoek? De pagina stuurt 'x-profiel' mee; onbekend of
// ontbrekend valt terug op het eerste profiel. Zo blijft een oude bladwijzer werken.
function profielVan(req, query) {
  const gevraagd = Number((req && req.headers && req.headers['x-profiel']) || (query && query.get('profiel')) || 0);
  const baas = beheerProfiel();
  // Het beheerdersprofiel zit achter het wachtwoord. Zonder beheerderssessie doen we alsof er om
  // een gewoon profiel is gevraagd, zodat niemand in andermans beheerdersprofiel kan rondkijken
  // (favorieten, geschiedenis) door simpelweg om die profiel-id te vragen.
  const afgesloten = (id) => !!baas && Number(id) === Number(baas.id) && !isBeheerder(req);
  if (gevraagd) {
    const rij = db.prepare('SELECT id FROM profielen WHERE id = ?').get(gevraagd);
    if (rij && !afgesloten(rij.id)) return rij.id;
  }
  const gewoon = db.prepare('SELECT id FROM profielen WHERE is_beheer = 0 ORDER BY id LIMIT 1').get();
  if (gewoon) return Number(gewoon.id);
  const eerste = db.prepare('SELECT MIN(id) AS id FROM profielen').get();
  return Number(eerste && eerste.id) || 1;
}

// Alles wat de pagina van dit profiel nodig heeft om sterretjes, labels en de
// geschiedenis te tonen — in één keer, zodat de liedlijst niet per liedje hoeft te
// vragen.
function persoonlijk(profielId) {
  const favorieten = db.prepare('SELECT liedje_id FROM favorieten WHERE profiel_id = ?').all(profielId)
    .map(r => Number(r.liedje_id));
  const labels = db.prepare(`SELECT l.id, l.naam, COUNT(ll.liedje_id) AS aantal
      FROM labels l LEFT JOIN liedje_labels ll ON ll.label_id = l.id AND ll.profiel_id = l.profiel_id
      WHERE l.profiel_id = ? GROUP BY l.id ORDER BY l.naam`).all(profielId)
    .map(r => ({ id: Number(r.id), naam: r.naam, aantal: Number(r.aantal) }));
  const perLiedje = {};
  for (const rij of db.prepare('SELECT liedje_id, label_id FROM liedje_labels WHERE profiel_id = ?').all(profielId)) {
    const id = Number(rij.liedje_id);
    if (!perLiedje[id]) perLiedje[id] = [];
    perLiedje[id].push(Number(rij.label_id));
  }
  const gespeeld = {};
  for (const rij of db.prepare('SELECT liedje_id, moment, aantal FROM gespeeld WHERE profiel_id = ?').all(profielId)) {
    gespeeld[Number(rij.liedje_id)] = { moment: rij.moment, aantal: Number(rij.aantal) };
  }
  const aantekeningen = {};
  for (const rij of db.prepare('SELECT liedje_id, tekst FROM aantekeningen WHERE profiel_id = ?').all(profielId)) {
    if (rij.tekst) aantekeningen[Number(rij.liedje_id)] = rij.tekst;
  }
  return { favorieten, labels, perLiedje, gespeeld, aantekeningen };
}

// De oefensessies van dit profiel: per dag de tijd en de wissels, plus een reeks
// voor de grafiek en de akkoorden waarop het meest geoefend is.
function oefenstatistieken(profielId, dagen) {
  const aantalDagen = Math.max(1, Math.min(365, Number(dagen) || 14));
  const perDag = {};
  let totaalSeconden = 0;
  let totaalWissels = 0;
  const akkoordTelling = {};
  for (const rij of db.prepare(`SELECT moment, soort, seconden, wissels, akkoorden FROM oefensessies
      WHERE profiel_id = ? ORDER BY moment`).all(profielId)) {
    const dag = String(rij.moment || '').slice(0, 10);
    if (!dag) continue;
    if (!perDag[dag]) perDag[dag] = { dag, seconden: 0, wissels: 0, sessies: 0 };
    perDag[dag].seconden += Number(rij.seconden) || 0;
    perDag[dag].wissels += Number(rij.wissels) || 0;
    perDag[dag].sessies += 1;
    totaalSeconden += Number(rij.seconden) || 0;
    totaalWissels += Number(rij.wissels) || 0;
    for (const akkoord of String(rij.akkoorden || '').split(/\s+/).filter(Boolean)) {
      akkoordTelling[akkoord] = (akkoordTelling[akkoord] || 0) + 1;
    }
  }
  // De laatste N dagen op een rij, ook de dagen zonder oefening (voor de grafiek).
  const reeks = [];
  for (let i = aantalDagen - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const sleutel = d.toISOString().slice(0, 10);
    reeks.push(perDag[sleutel] || { dag: sleutel, seconden: 0, wissels: 0, sessies: 0 });
  }
  // Hoeveel dagen op een rij is er geoefend, tot en met vandaag of gisteren?
  let reeksDagen = 0;
  const vandaag = new Date();
  for (let i = 0; i < 400; i++) {
    const d = new Date(vandaag);
    d.setDate(d.getDate() - i);
    const sleutel = d.toISOString().slice(0, 10);
    const gehad = perDag[sleutel] && perDag[sleutel].seconden > 0;
    if (gehad) reeksDagen++;
    else if (i > 0 || true) { if (i === 0 && !gehad) continue; break; }
  }
  const lastige = Object.entries(akkoordTelling)
    .map(([akkoord, aantal]) => ({ akkoord, aantal }))
    .sort((a, b) => b.aantal - a.aantal || a.akkoord.localeCompare(b.akkoord))
    .slice(0, 8);
  return {
    dagen: reeks,
    vandaag: reeks[reeks.length - 1],
    totaalSeconden,
    totaalWissels,
    aantalDagenGeoefend: Object.keys(perDag).length,
    reeksDagen,
    geoefendeAkkoorden: lastige
  };
}

// ------------------------------------------------------------------- versie ---
// Is de versie op GitHub een andere dan die hier draait? De een kan een korte en de ander een lange
// commit zijn; alleen als ze duidelijk verschillen zeggen we dat er iets nieuws is.
function isNieuwereVersie(vanGitHub, vanHier) {
  const a = String(vanGitHub || '').toLowerCase();
  const b = String(vanHier || '').toLowerCase();
  if (!a || !b) return false;      // niet weten = niets beweren
  return !(a.startsWith(b) || b.startsWith(a));
}

// Welke versie draait hier? Een installatie uit een archief heeft geen .git, dus git alleen is niet
// genoeg: het bijwerkscript laat de commit achter in de gegevensmap, en anders kan de omgeving het weten.
// Zonder deze volgorde wist de app het niet en meldde hij "Je draait de nieuwste versie ()".
function korteCommit() {
  const kort = (waarde) => {
    const schoon = String(waarde || '').trim().split(/\s+/)[0].replace(/[^0-9a-fA-F]/g, '').toLowerCase();
    return schoon.length >= 7 ? schoon.slice(0, 7) : '';
  };
  const uitOmgeving = kort(process.env.GIT_COMMIT || process.env.VERSIE_COMMIT || '');
  if (uitOmgeving) return uitOmgeving;
  for (const bestand of [path.join(DATA_DIR, 'commit.txt'), path.join(__dirname, 'commit.txt')]) {
    try {
      if (fs.existsSync(bestand)) {
        const uitBestand = kort(fs.readFileSync(bestand, 'utf8'));
        if (uitBestand) return uitBestand;
      }
    } catch (e) { /* dan maar zonder */ }
  }
  const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: __dirname, encoding: 'utf8', timeout: 5000 });
  return r && r.status === 0 ? kort(r.stdout) : '';
}

function updateMogelijk() {
  if (!UPDATE_SCRIPT) return false;
  try {
    return fs.existsSync(UPDATE_SCRIPT) && !!(fs.statSync(UPDATE_SCRIPT).mode & 0o111);
  } catch (e) { return false; }
}

// De opdracht die de gebruiker op de host moet draaien als bijwerken vanuit de app
// niet kan. Bewust letterlijk, zodat hij hem kan kopiëren.
function updateCommando() {
  return 'bash -c "$(curl -fsSL https://raw.githubusercontent.com/Theberas04/akkoordkast/main/deploy/proxmox/update-from-github.sh)" <CTID>';
}

// Wat staat er op GitHub? Alleen om te melden dat er iets nieuws is; lukt het niet
// (geen internet), dan zeggen we dat gewoon.
async function laatsteVersieOpGitHub() {
  const controller = new AbortController();
  const stop = setTimeout(() => controller.abort(), 6000);
  try {
    const antwoord = await fetch('https://api.github.com/repos/Theberas04/akkoordkast/commits/main', {
      headers: { 'accept': 'application/vnd.github+json', 'user-agent': 'akkoordkast' },
      signal: controller.signal
    });
    if (!antwoord.ok) throw new Error('GitHub antwoordde ' + antwoord.status);
    const data = await antwoord.json();
    return {
      sha: String(data.sha || '').slice(0, 7),
      boodschap: String((data.commit && data.commit.message) || '').split('\n')[0].slice(0, 120),
      datum: String((data.commit && data.commit.author && data.commit.author.date) || '')
    };
  } catch (e) {
    return { fout: 'Kon GitHub niet bereiken: ' + e.message };
  } finally {
    clearTimeout(stop);
  }
}

// ------------------------------------------------------------ eigen liedjes ---
function normaliseerLiedje(invoer) {
  const tekst = String(invoer.chordpro || '').trim();
  if (!tekst) throw new Error('Het liedje heeft geen ChordPro-tekst.');
  const model = chordpro.parse(tekst);
  const titel = String(invoer.titel || model.meta.titel || '').trim();
  if (!titel) throw new Error('Geef het liedje een titel.');
  return {
    titel: titel.slice(0, 160),
    artiest: String(invoer.artiest || model.meta.artiest || '').slice(0, 160),
    taal: (String(invoer.taal || 'nl').toLowerCase().slice(0, 5)) || 'nl',
    genre: String(invoer.genre || 'Eigen').slice(0, 40),
    moeilijkheid: Math.max(1, Math.min(5, parseInt(invoer.moeilijkheid, 10) || 2)),
    toonsoort: String(invoer.toonsoort || model.meta.toonsoort || model.akkoorden[0] || 'C').slice(0, 8),
    tempo: Math.max(40, Math.min(200, parseInt(invoer.tempo, 10) || model.meta.tempo || 84)),
    strum: String(invoer.strum || model.meta.strum || 'D DU UDU').slice(0, 40),
    bron: String(invoer.bron || '').slice(0, 200),
    youtube: String(invoer.youtube || '').slice(0, 300),
    notitie: String(invoer.notitie || '').slice(0, 500),
    chordpro: tekst.slice(0, 20000)
  };
}

function eigenRij(id) {
  const rij = db.prepare('SELECT * FROM liedjes WHERE id = ?').get(Number(id));
  if (!rij) return null;
  let model = chordpro.parse(rij.chordpro);
  // Geen akkoorden in de bron, maar wél een akkoordschema uit de muziek gehaald (de analyse van een
  // opname)? Dan zijn dat de akkoorden van dit liedje.
  let akkoordenBron = 'bron';
  const perMaat = leesAkkoordenPerMaat(rij.akkoorden_per_maat);
  if (!model.akkoorden.length && perMaat.length) {
    model = { meta: model.meta, regels: model.regels, akkoorden: theorie.uniek(perMaat.filter(Boolean)) };
    akkoordenBron = 'opname';
  }
  // Nog steeds geen akkoorden? Dan een voorstel in de toonaard van het liedje, zodat een opgehaald
  // nummer tóch grepen, begeleiding en meespelen krijgt (met de melding dat het een voorstel is).
  if (!model.akkoorden.length) {
    const v = voorstel.voorstelReeks(rij.toonsoort || '');
    model = { meta: model.meta, regels: model.regels, akkoorden: v.akkoorden.slice() };
    akkoordenBron = 'voorstel';
  }
  const toonsoort = rij.toonsoort || model.meta.toonsoort || model.akkoorden[0] || 'C';
  return {
    id: EIGEN_START + rij.id,
    rijId: rij.id,
    titel: rij.titel,
    artiest: rij.artiest,
    taal: rij.taal,
    genre: rij.genre,
    moeilijkheid: rij.moeilijkheid,
    toonsoort,
    tempo: rij.tempo,
    strum: rij.strum,
    bron: rij.bron || 'Eigen invoer',
    youtube: rij.youtube,
    notitie: rij.notitie,
    chordpro: rij.chordpro,
    maatsoort: Math.max(2, Math.min(12, Number(rij.maatsoort) || 4)),
    eersteTel: Number(rij.eerste_tel) || 0,
    akkoordenPerMaat: leesAkkoordenPerMaat(rij.akkoorden_per_maat),
    tekst: rij.tekst || '',
    tekst_van: rij.tekst_van || '',
    noten: [],
    audio_bestand: rij.audio_bestand,
    audio_titel: rij.audio_titel,
    eigen: true,
    model,
    akkoordenBron,
    advies: capo.advies(model.akkoorden, toonsoort)
  };
}

function leesAkkoordenPerMaat(tekst) {
  if (!tekst) return [];
  try {
    const lijst = JSON.parse(tekst);
    return Array.isArray(lijst) ? lijst.filter(a => typeof a === 'string' && a) : [];
  } catch (e) { return []; }
}

// Het akkoordschema als ChordPro-schema: vier maten per regel.
function schemaAlsChordpro(titel, toonsoort, tempo, perMaat) {
  const regels = [];
  for (let i = 0; i < perMaat.length; i += 4) {
    regels.push(perMaat.slice(i, i + 4).map(a => `[${a}]\u2014\u2014\u2014`).join('   '));
    regels.push('');
  }
  return `{title: ${titel}}\n{key: ${toonsoort}}\n{tempo: ${tempo}}\n\n${regels.join('\n').trim()}`;
}

function eigenLiedjes() {
  return db.prepare('SELECT id FROM liedjes ORDER BY titel COLLATE NOCASE').all().map(r => eigenRij(r.id));
}

function vindLiedje(id) {
  const n = Number(id);
  if (!Number.isFinite(n)) return null;
  if (n >= EIGEN_START) return eigenRij(n - EIGEN_START);
  const lied = bron.vind(n);
  return lied ? Object.assign({}, lied, { eigen: false, audio_bestand: '', audio_titel: '', notitie: '', youtube: lied.youtube || '' }) : null;
}

// ------------------------------------------------------------------ weergave ---
// Bouwt het complete beeld van een liedje: model, capo-advies, grepen en audio.
function weergave(lied, opties) {
  const o = Object.assign({ transpose: 0, capoStand: null, beheer: false, beheerProfiel: false }, opties || {});
  const stappen = Math.max(-11, Math.min(11, parseInt(o.transpose, 10) || 0));
  const mol = theorie.toonsoortVoorkeur(lied.toonsoort || 'C', stappen);
  const bron = modelMetVoorstel(lied);
  const model = stappen ? chordpro.transponeerModel(bron.model, stappen, mol) : bron.model;
  const toonsoort = theorie.transponeerToonsoort(lied.toonsoort || 'C', stappen);
  const advies = capo.advies(model.akkoorden, toonsoort);
  const gekozenCapo = o.capoStand === null || o.capoStand === '' || o.capoStand === undefined
    ? advies.capo
    : Math.max(0, Math.min(12, parseInt(o.capoStand, 10) || 0));

  const akkoorden = theorie.uniek(model.akkoorden).map(naam => {
    const vorm = theorie.transponeer(naam, -gekozenCapo, false);
    const greepInfo = grepen.greep(vorm);
    return {
      naam,
      vorm,
      barre: grepen.isBarre(vorm),
      heeftDiagram: grepen.heeftGreep(vorm),
      frets: greepInfo ? greepInfo.frets : [],
      vingers: greepInfo ? greepInfo.vingers : [],
      svg: grepen.svgDiagram(vorm, { capo: gekozenCapo, toonNaam: naam === vorm ? naam : `${vorm} → ${naam}` })
    };
  });

  const reeks = reeksUitModel(model, 8);
  return {
    id: lied.id,
    titel: lied.titel,
    artiest: lied.artiest,
    taal: lied.taal,
    genre: lied.genre,
    moeilijkheid: lied.moeilijkheid,
    toonsoort,
    bron: lied.bron,
    youtube: lied.youtube,
    notitie: lied.notitie || '',
    eigen: !!lied.eigen,
    chordpro: lied.chordpro,
    tempo: lied.tempo,
    strum: lied.strum,
    transpositie: stappen,
    capo: gekozenCapo,
    advies,
    akkoorden,
    // 'bron' = de akkoorden komen uit het liedje zelf, 'voorstel' = de app stelt ze voor omdat het
    // liedje er geen had; de app laat dat verschil zien.
    akkoordenBron: (lied.akkoordenBron === 'opname') ? 'opname' : (bron.voorstel ? 'voorstel' : 'bron'),
    bladmuziek: (opties && opties.volledig) ? bladmuziekVanLiedje(lied.id) : null,
    akkoordenReeks: reeks,
    model,
    heeftMelodie: !!(lied.noten && lied.noten.length),
    melodie: lied.noten || [],
    // een liedje dat uit een upload is herkend, heeft een akkoordschema per maat
    akkoordenPerMaat: lied.akkoordenPerMaat || [],
    heeftEigenOpname: !!(lied.audio_bestand && lied.akkoordenPerMaat && lied.akkoordenPerMaat.length),
    tekst: lied.tekst || '',
    tekstVan: lied.tekst_van || '',
    spotify: koppelingVan(lied.id),
    maatsoort: lied.maatsoort || 4,
    licentie: lied.licentie || '',
    heeftMuziek: !!muziekVoorLiedje(lied),
    heeftVideo: !!videoVanLiedje(lied.id),
    beheer: !!o.beheer,
    beheerProfiel: !!o.beheerProfiel,
    // Waar een opgehaald mp3-bestand terechtkomt (de app laat dat pad zien bij het plakken
    // van een link).
    download: Object.assign({ ytdlp: OPHAAL.ytdlp }, downloadStand()),
    muziek: muziekBeeld(lied),
    video: videoBeeld(lied),
    audio: {
      opname: lied.audio_bestand ? `/media/audio/${lied.audio_bestand}` : '',
      opnameTitel: lied.audio_titel || '',
      preview: `/api/audio/preview?liedje=${lied.id}&capo=${gekozenCapo}&transpose=${stappen}&tempo=${lied.tempo}&strum=${encodeURIComponent(lied.strum)}`,
      youtube: lied.youtube || `https://www.youtube.com/results?search_query=${encodeURIComponent(`${lied.titel} ${lied.artiest}`)}`
    }
  };
}

// De filters die de beheerder zelf heeft toegevoegd, en de koppelingen per liedje. We houden ze
// bij in het geheugen: ze veranderen alleen als de beheerder iets doet, en elke lijstvraag heeft
// ze nodig.
var FILTERS = { waarden: { taal: [], genre: [] }, perLiedje: {}, verborgen: {}, versie: 0 };

// De filters en de koppelingen uit de database halen. De app doet dit bij het starten en na elke
// wijziging van de beheerder.
function laadFilters() {
  const waarden = { taal: [], genre: [] };
  for (const rij of db.prepare('SELECT soort, waarde, gemaakt FROM filters ORDER BY waarde').all()) {
    if (!waarden[rij.soort]) waarden[rij.soort] = [];
    waarden[rij.soort].push({ waarde: rij.waarde, gemaakt: rij.gemaakt });
  }
  const perLiedje = {};
  for (const rij of db.prepare('SELECT liedje_id, soort, waarde FROM liedje_filters').all()) {
    const id = Number(rij.liedje_id);
    if (!perLiedje[id]) perLiedje[id] = { taal: [], genre: [] };
    if (!perLiedje[id][rij.soort]) perLiedje[id][rij.soort] = [];
    if (perLiedje[id][rij.soort].indexOf(rij.waarde) < 0) perLiedje[id][rij.soort].push(rij.waarde);
  }
  const verborgen = {};
  for (const rij of db.prepare('SELECT liedje_id FROM verborgen_liedjes').all()) verborgen[Number(rij.liedje_id)] = true;
  FILTERS = { waarden: waarden, perLiedje: perLiedje, verborgen: verborgen, versie: FILTERS.versie + 1 };
  return FILTERS;
}

// Bij het starten meteen inlezen, zodat de lijsten en de filters meteen kloppen.
laadFilters();

function isVerborgen(id) {
  return !!FILTERS.verborgen[Number(id)];
}

// Welke taal of welk genre hoort bij dit liedje? Wat de beheerder heeft gekoppeld gaat voor op wat
// er in het liedje zelf staat; zo kan hij een liedje bij een eigen genre indelen.
function filterVan(lied, soort) {
  const gekoppeld = (FILTERS.perLiedje[lied.id] || {})[soort];
  if (gekoppeld && gekoppeld.length) return gekoppeld[0];
  return soort === 'taal' ? lied.taal : lied.genre;
}

function filtersVan(lied) {
  const uit = {};
  for (const soort of ['taal', 'genre']) {
    const gekoppeld = (FILTERS.perLiedje[lied.id] || {})[soort];
    uit[soort] = (gekoppeld && gekoppeld.length) ? gekoppeld.slice() : [(soort === 'taal' ? lied.taal : lied.genre)].filter(Boolean);
  }
  return uit;
}

// Een eigen liedje helemaal weghalen: de rij uit de database, de muziek die eraan hing, de opname,
// de koppelingen met filters en labels, de favoriet en de speelgeschiedenis. Wat de beheerder
// weghaalt hoort nergens meer te blijven staan.
function verwijderEigenLiedje(liedjeId) {
  const id = Number(liedjeId);
  const rijId = id - EIGEN_START;
  const rij = db.prepare('SELECT audio_bestand FROM liedjes WHERE id = ?').get(rijId);
  if (!rij) return false;
  const muziek = db.prepare('SELECT pad FROM liedje_muziek WHERE liedje_id = ?').get(id);
  if (muziek && muziek.pad) {
    try {
      const mappen = leesMappen().concat(downloadMappen()).filter(Boolean);
      if (muziekbestand.veilig(muziek.pad, mappen)) fs.unlinkSync(muziek.pad);
    } catch (e) {}
  }
  if (rij.audio_bestand) {
    try { fs.unlinkSync(path.join(MEDIA_DIR, 'audio', rij.audio_bestand)); } catch (e) {}
  }
  for (const tabel of ['liedje_muziek', 'liedje_youtube', 'liedje_filters', 'liedje_labels', 'favorieten', 'gespeeld', 'aantekeningen']) {
    db.prepare(`DELETE FROM ${tabel} WHERE liedje_id = ?`).run(id);
  }
  db.prepare('DELETE FROM setlist_liedjes WHERE liedje_id = ?').run(id);
  db.prepare('DELETE FROM liedjes WHERE id = ?').run(rijId);
  return true;
}

// De naam van een filter die de beheerder intypt: kort, zonder rare tekens.
function schoneFilterNaam(soort, waarde) {
  if (soort !== 'taal' && soort !== 'genre') throw new Error('Je kunt alleen een taal of een genre toevoegen.');
  const schoon = String(waarde || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!schoon) throw new Error('Vul een naam in voor dit filter.');
  if (/[<>\u0000-\u001f]/.test(schoon)) throw new Error('Gebruik geen vreemde tekens in de naam van een filter.');
  return schoon;
}

// Alle talen en genres die er zijn: die van de liedjes én die de beheerder zelf heeft toegevoegd,
// met hoeveel liedjes eronder vallen.
function filterOverzicht() {
  const st = statistiekenMetEigen();
  const uit = { taal: [], genre: [] };
  for (const soort of ['taal', 'genre']) {
    const telling = soort === 'taal' ? st.talen : st.genres;
    const eigen = {};
    for (const w of (FILTERS.waarden[soort] || [])) eigen[w.waarde] = true;
    for (const waarde of Object.keys(telling)) {
      uit[soort].push({ waarde, aantal: telling[waarde], eigen: !!eigen[waarde] });
    }
    uit[soort].sort((a, b) => String(a.waarde).localeCompare(String(b.waarde), 'nl'));
  }
  return uit;
}

function lijstItem(lied) {
  const advies = lied.advies;
  return {
    id: lied.id,
    titel: lied.titel,
    artiest: lied.artiest,
    taal: filterVan(lied, 'taal'),
    genre: filterVan(lied, 'genre'),
    eigenTaal: lied.taal,
    eigenGenre: lied.genre,
    verborgen: isVerborgen(lied.id),
    moeilijkheid: lied.moeilijkheid,
    toonsoort: lied.toonsoort,
    akkoorden: theorie.uniek(lied.model.akkoorden),
    akkoordenBron: lied.akkoordenBron || 'bron',
    capo: advies.capo,
    capoTekst: advies.capo === 0 ? 'Zonder capo' : `Capo ${advies.capo} · ${advies.vormToonsoort}`,
    zonderCapo: advies.capo === 0,
    barrés: advies.akkoorden.filter(a => a.barre).length,
    bron: lied.bron,
    eigen: !!lied.eigen,
    heeftOpname: !!lied.audio_bestand,
    youtube: lied.youtube || '',
    tempo: lied.tempo,
    // Van het actieve profiel: is dit een favoriet, welke labels hangen eraan en
    // wanneer is het voor het laatst gespeeld?
    favoriet: !!lied.favoriet,
    labels: lied.labels || [],
    gespeeld: lied.gespeeld || '',
    aantekening: lied.aantekening || ''
  };
}

// Zet bij een liedje wat dit profiel ermee te maken heeft: favoriet, labels en
// wanneer het voor het laatst gespeeld is.
function metPersoonlijk(lied, persoon) {
  return Object.assign({}, lied, {
    favoriet: persoon.favorieten.includes(lied.id),
    aantekening: persoon.aantekeningen[lied.id] || '',
    labels: (persoon.perLiedje[lied.id] || []).map(id => {
      const label = persoon.labels.find(l => l.id === id);
      return label ? label.naam : '';
    }).filter(Boolean),
    gespeeld: (persoon.gespeeld[lied.id] || {}).moment || ''
  });
}

function zoekLiedjes(query, profielId, opties) {
  const o = opties || {};
  const q = (query.get('zoek') || '').trim().toLowerCase();
  const taal = (query.get('taal') || '').trim().toLowerCase();
  const genre = (query.get('genre') || '').trim().toLowerCase();
  const artiest = (query.get('artiest') || '').trim().toLowerCase();
  const capoFilter = (query.get('capo') || '').trim().toLowerCase();
  const moeilijk = parseInt(query.get('moeilijkheid'), 10);
  const eigenFilter = (query.get('eigen') || '').trim();

  let uit = bron.alle().map(l => Object.assign({}, l, { eigen: false, audio_bestand: '', youtube: l.youtube || '', notitie: '' }));
  uit = uit.concat(eigenLiedjes());

  if (q) {
    uit = uit.filter(l => {
      const hooiberg = l.eigen
        ? [l.titel, l.artiest, l.genre, l.chordpro.replace(/\{[^}]*\}/g, ' ').replace(/\[[^\]]*\]/g, ' ')].join(' ').toLowerCase()
        : bron.zoekTekst(l);
      return hooiberg.includes(q);
    });
  }
  // Verborgen liedjes horen niet in de lijsten; alleen de beheerder kan ze opvragen.
  if (!o.verborgen) uit = uit.filter(l => !isVerborgen(l.id));
  else if (!o.ookZichtbaar) uit = uit.filter(l => isVerborgen(l.id));
  if (taal) uit = uit.filter(l => String(filterVan(l, 'taal') || '').toLowerCase() === taal);
  if (genre) uit = uit.filter(l => String(filterVan(l, 'genre') || '').toLowerCase() === genre);
  // op artiest zoeken we met een gedeeltelijke overeenkomst: in de grote bundels
    // staat de verzameling als "artiest"
  if (artiest) uit = uit.filter(l => (l.artiest || '').toLowerCase().includes(artiest));
  if (eigenFilter === '1') uit = uit.filter(l => l.eigen);
  if (eigenFilter === '0') uit = uit.filter(l => !l.eigen);
  if (Number.isFinite(moeilijk)) uit = uit.filter(l => l.moeilijkheid === moeilijk);
  if (capoFilter === 'ja') uit = uit.filter(l => l.advies.capo > 0);
  if (capoFilter === 'nee') uit = uit.filter(l => l.advies.capo === 0);

  // De filters van dit profiel: alleen mijn favorieten, of juist één label.
  const alleenFavoriet = (query.get('favoriet') || '').trim() === '1';
  const labelFilter = parseInt(query.get('label'), 10);
  const gesorteerd = (query.get('sorteer') || '').trim().toLowerCase();
  if (alleenFavoriet || Number.isFinite(labelFilter)) {
    const persoon = persoonlijk(profielId || 1);
    if (alleenFavoriet) {
      uit = uit.filter(l => persoon.favorieten.includes(l.id));
    }
    if (Number.isFinite(labelFilter)) {
      uit = uit.filter(l => (persoon.perLiedje[l.id] || []).includes(labelFilter));
    }
  }
  // 'Laatst gespeeld' laat zien wat je het laatst onder handen had, nieuwste eerst.
  if (gesorteerd === 'gespeeld') {
    const persoon = persoonlijk(profielId || 1);
    uit = uit.filter(l => persoon.gespeeld[l.id])
      .sort((a, b) => String(persoon.gespeeld[b.id].moment).localeCompare(String(persoon.gespeeld[a.id].moment)));
  }
  return uit;
}

// ------------------------------------------------------------------- helpers ---
function json(res, code, data, extraKop) {
  const body = Buffer.from(JSON.stringify(data));
  const kop = Object.assign({
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store'
  }, extraKop || {});
  res.writeHead(code, kop);
  res.end(body);
}

function leesBody(req, limiet) {
  return new Promise((resolve, reject) => {
    const stukken = [];
    let lengte = 0;
    req.on('data', d => {
      lengte += d.length;
      if (lengte > (limiet || 4 * 1024 * 1024)) { reject(new Error('Verzoek te groot')); req.destroy(); return; }
      stukken.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(stukken)));
    req.on('error', reject);
  });
}

// ------------------------------------------------------------------ setlists ---
// Een setlist is een rij liedjes in een vaste volgorde, per profiel: wat je op een
// optreden achter elkaar speelt. De volgorde wordt na elke wijziging opnieuw
// genummerd, zodat omhoog en omlaag altijd klopt.

function setlistVan(profielId, id) {
  const rij = db.prepare('SELECT * FROM setlists WHERE id = ? AND profiel_id = ?').get(Number(id), profielId);
  if (!rij) return null;
  const ids = db.prepare('SELECT liedje_id FROM setlist_liedjes WHERE setlist_id = ? ORDER BY volgorde ASC').all(rij.id)
    .map(r => r.liedje_id);
  return { id: rij.id, naam: rij.naam, gemaakt: rij.gemaakt, liedjes: ids };
}

function setlistsVan(profielId) {
  return db.prepare('SELECT id, naam, gemaakt FROM setlists WHERE profiel_id = ? ORDER BY naam COLLATE NOCASE ASC').all(profielId)
    .map(r => ({
      id: r.id,
      naam: r.naam,
      gemaakt: r.gemaakt,
      aantal: db.prepare('SELECT COUNT(*) AS n FROM setlist_liedjes WHERE setlist_id = ?').get(r.id).n
    }));
}

// De verzoekjes: wat er gevraagd is, wie het vroeg en of het al gedaan is. Open verzoeken eerst,
// daarbinnen het nieuwste bovenaan; afgedane verzoekjes blijven nog even staan zodat je ziet wat er
// net gebeurd is. De titel komt uit de liedjesbron (niet uit de databank: de meegeleverde liedjes
// staan in bestanden) en is dus altijd actueel.
function verzoekenLijst() {
  return db.prepare(`SELECT v.id, v.profiel_id, v.naam, v.liedje_id, v.vraag, v.bericht, v.gemaakt, v.gedaan, v.gedaan_op
    FROM verzoeken v
    ORDER BY v.gedaan ASC, v.id DESC LIMIT 60`).all()
    .map(r => {
      const lied = vindLiedje(r.liedje_id);
      return {
        id: Number(r.id),
        profiel: Number(r.profiel_id),
        naam: String(r.naam || ''),
        liedje: Number(r.liedje_id),
        vraag: String(r.vraag || ''),
        titel: lied ? String(lied.titel || '') : '',
        bericht: String(r.bericht || ''),
        gemaakt: String(r.gemaakt || ''),
        gedaan: !!r.gedaan,
        gedaanOp: String(r.gedaan_op || '')
      };
    });
}

// Wat de app van een setlist nodig heeft: de liedjes met toonsoort, capo, tempo en
// grepen, zodat de setlist te printen is zonder elk liedje apart op te halen.
function setlistBeeld(setlist) {
  const liedjes = setlist.liedjes.map(id => {
    const lied = vindLiedje(id);
    if (!lied) return null;
    const w = weergave(lied);
    return {
      id: w.id,
      titel: w.titel,
      artiest: w.artiest,
      toonsoort: w.toonsoort,
      capo: w.capo,
      tempo: w.tempo,
      strum: w.strum,
      moeilijkheid: w.moeilijkheid,
      maatsoort: w.maatsoort,
      akkoorden: theorie.uniek(w.model.akkoorden),
      bron: w.bron,
      licentie: w.licentie,
      eigen: w.eigen
    };
  }).filter(Boolean);
  return { id: setlist.id, naam: setlist.naam, gemaakt: setlist.gemaakt, aantal: liedjes.length, liedjes };
}

// De volgorde van een setlist opnieuw wegschrijven.
function bewaarVolgorde(setlistId, ids) {
  db.prepare('DELETE FROM setlist_liedjes WHERE setlist_id = ?').run(setlistId);
  const invoegen = db.prepare('INSERT INTO setlist_liedjes (setlist_id, liedje_id, volgorde) VALUES (?, ?, ?)');
  ids.forEach((liedjeId, i) => invoegen.run(setlistId, liedjeId, i));
}

function leesJsonBody(req) {
  return leesBody(req, 1024 * 1024).then(b => {
    if (!b.length) return {};
    try { return JSON.parse(b.toString('utf8')); } catch (e) { throw new Error('Ongeldige JSON in het verzoek.'); }
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.webm': 'audio/webm',
  '.mp4': 'video/mp4'
};

function stuurBestand(req, res, bestand, mime, kop) {
  let stat;
  try { stat = fs.statSync(bestand); } catch (e) { json(res, 404, { fout: 'Niet gevonden' }); return; }
  const type = mime || MIME[path.extname(bestand).toLowerCase()] || 'application/octet-stream';
  const bereik = req.headers.range;
  const hoofd = Object.assign({
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=300'
  }, kop || {});
  if (bereik) {
    const m = /bytes=(\d*)-(\d*)/.exec(bereik);
    if (m) {
      const van = m[1] ? parseInt(m[1], 10) : 0;
      const tot = m[2] ? parseInt(m[2], 10) : stat.size - 1;
      if (van >= stat.size || tot >= stat.size || van > tot) {
        res.writeHead(416, { 'content-range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      hoofd['content-range'] = `bytes ${van}-${tot}/${stat.size}`;
      hoofd['content-length'] = tot - van + 1;
      res.writeHead(206, hoofd);
      fs.createReadStream(bestand, { start: van, end: tot }).pipe(res);
      return;
    }
  }
  hoofd['content-length'] = stat.size;
  res.writeHead(200, hoofd);
  fs.createReadStream(bestand).pipe(res);
}

// --------------------------------------------------------------------- audio ---
function veiligeNaam(naam) {
  return String(naam || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
}

const audioBezig = new Map();

function hashVan(obj) {
  return crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

// Genereert (met cache) een mp3/wav van de akkoordenreeks van een liedje.
function maakPreview(opties) {
  const sleutel = hashVan(opties);
  const mp3 = path.join(MEDIA_DIR, 'preview', `${sleutel}.mp3`);
  const wav = path.join(MEDIA_DIR, 'preview', `${sleutel}.wav`);
  if (fs.existsSync(mp3)) return { bestand: mp3, type: 'audio/mpeg' };
  if (fs.existsSync(wav)) return { bestand: wav, type: 'audio/wav' };
  if (audioBezig.has(sleutel)) return audioBezig.get(sleutel);

  const wavBuffer = gitaar.maakWav({
    akkoorden: opties.akkoorden,
    capo: opties.capo,
    bpm: opties.tempo,
    strum: opties.strum,
    rondes: opties.rondes
  });
  fs.writeFileSync(wav, wavBuffer);
  const omzetten = spawnSync(FFMPEG, ['-v', 'error', '-y', '-i', wav, '-codec:a', 'libmp3lame', '-b:a', '128k', mp3], { timeout: 30000 });
  if (omzetten.status === 0 && fs.existsSync(mp3)) {
    try { fs.unlinkSync(wav); } catch (e) {}
    return { bestand: mp3, type: 'audio/mpeg' };
  }
  return { bestand: wav, type: 'audio/wav' };
}

function previewVoorLiedje(lied, query) {
  const capoStand = query.get('capo');
  const stappen = parseInt(query.get('transpose'), 10) || 0;
  const mol = theorie.toonsoortVoorkeur(lied.toonsoort || 'C', stappen);
  const model = stappen ? chordpro.transponeerModel(lied.model, stappen, mol) : lied.model;
  const advies = capo.advies(model.akkoorden, theorie.transponeerToonsoort(lied.toonsoort || 'C', stappen));
  const gebruikCapo = capoStand === null || capoStand === '' ? advies.capo : Math.max(0, Math.min(12, parseInt(capoStand, 10) || 0));
  const eigenReeks = (query.get('reeks') || '').split(/[\s,]+/).filter(a => grepen.heeftGreep(theorie.transponeer(a, 0, false)));
  const reeks = eigenReeks.length ? eigenReeks.map(a => theorie.transponeer(a, 0, false)) : chordpro.akkoordenReeks(model, 8);
  return maakPreview({
    liedje: lied.id,
    akkoorden: reeks,
    capo: gebruikCapo,
    tempo: Math.max(40, Math.min(200, parseInt(query.get('tempo'), 10) || lied.tempo || 84)),
    strum: query.get('strum') || lied.strum || 'D DU UDU',
    rondes: Math.max(1, Math.min(6, parseInt(query.get('rondes'), 10) || 2))
  });
}

// ---------------------------------------------------------------- meespelen ---
// Eén plan bepaalt zowel de audio als de tijdlijn: het beeld kan daardoor niet
// losraken van het geluid.

// Zet een WAV-buffer om naar mp3 (met ffmpeg) en bewaar hem in de cache.
function bewaarAudio(sleutel, wavBuffer) {
  const mp3 = path.join(MEDIA_DIR, 'preview', `${sleutel}.mp3`);
  const wav = path.join(MEDIA_DIR, 'preview', `${sleutel}.wav`);
  if (fs.existsSync(mp3)) return { bestand: mp3, type: 'audio/mpeg' };
  if (fs.existsSync(wav)) return { bestand: wav, type: 'audio/wav' };
  fs.writeFileSync(wav, wavBuffer);
  const omzetten = spawnSync(FFMPEG, ['-v', 'error', '-y', '-i', wav, '-codec:a', 'libmp3lame', '-b:a', '128k', mp3], { timeout: 30000 });
  if (omzetten.status === 0 && fs.existsSync(mp3)) {
    try { fs.unlinkSync(wav); } catch (e) {}
    return { bestand: mp3, type: 'audio/mpeg' };
  }
  return { bestand: wav, type: 'audio/wav' };
}

function waarheidsgetrouw(query, naam, standaard, min, max) {
  const waarde = query.get(naam);
  if (waarde === null || waarde === '') return standaard;
  return Math.max(min, Math.min(max, parseInt(waarde, 10) || standaard));
}

// Welk akkoordmodel hoort bij dit liedje? Heeft de bron akkoorden, dan die. Heeft het liedje er
// geen (een opgehaald nummer, of een liedje waarvan de bron alleen tekst heeft), dan een voorstel in
// de toonaard van het liedje — zodat er altijd grepen, begeleiding en meespelen mogelijk zijn. De app
// zegt er zelf bij dat het een voorstel is.
function modelMetVoorstel(lied) {
  const eigen = lied.model && lied.model.akkoorden && lied.model.akkoorden.length;
  // Heeft de bron van het liedje het al bepaald (een liedje uit de database weet of zijn schema een
  // voorstel is), dan nemen we dat over.
  if (eigen) return { model: lied.model, voorstel: lied.akkoordenBron === 'voorstel' };
  const v = voorstel.voorstelReeks(lied.toonsoort || 'C');
  return {
    model: {
      meta: (lied.model && lied.model.meta) || {},
      regels: (lied.model && lied.model.regels) || [],
      akkoorden: v.akkoorden.slice()
    },
    voorstel: true,
    toonsoortVoorstel: v.toonsoort
  };
}

// De akkoordenreeks om mee te spelen: uit de regels van het liedje als die er zijn, anders de
// akkoorden van het model zelf. Een voorstel (of een zelf ingevulde reeks) heeft geen regels, want de
// akkoorden staan dan los van de tekst.
function reeksUitModel(model, aantal) {
  const uitRegels = (model && model.regels && model.regels.length)
    ? chordpro.akkoordenReeks(model, aantal)
    : [];
  if (uitRegels.length) return uitRegels;
  return ((model && model.akkoorden) || []).slice(0, aantal);
}

// Een akkoordenreeks die de gebruiker zelf heeft ingevuld (uit het invulveld in de app). Alleen
// nette akkoordnamen komen erdoor; onzin wordt genegeerd.
function reeksUitQuery(query) {
  const ruw = String((query && query.get && query.get('reeks')) || '').trim();
  if (!ruw) return [];
  const naam = /^[A-G][#b]?(maj7|m7|m|7)?$/;
  return ruw.split(/[\s,;|]+/).map(x => x.trim()).filter(x => naam.test(x)).slice(0, 32);
}

// Het plan van een liedje in de meespeelstand.
function meespeelPlan(lied, query) {
  const gekozenReeks = reeksUitQuery(query);
  const stappen = parseInt(query.get('transpose'), 10) || 0;
  const mol = theorie.toonsoortVoorkeur(lied.toonsoort || 'C', stappen);
  const bron = modelMetVoorstel(lied);
  let model = bron.model;
  // Een zelf ingevulde reeks gaat vóór het voorstel.
  if (gekozenReeks.length) {
    model = { meta: model.meta || {}, regels: model.regels || [], akkoorden: gekozenReeks.slice() };
  }
  if (stappen) model = chordpro.transponeerModel(model, stappen, mol);
  const advies = capo.advies(model.akkoorden, theorie.transponeerToonsoort(lied.toonsoort || 'C', stappen));
  const capoRuw = query.get('capo');
  const gebruikCapo = capoRuw === null || capoRuw === '' || capoRuw === 'auto'
    ? advies.capo
    : Math.max(0, Math.min(12, parseInt(capoRuw, 10) || 0));
  const tempo = waarheidsgetrouw(query, 'tempo', lied.tempo || 84, 40, 200);
  const maatsoort = waarheidsgetrouw(query, 'maatsoort', lied.maatsoort || 4, 2, 8);
  const strum = query.get('strum') || lied.strum || 'D DU UDU';
  const heeftMelodie = !!(lied.noten && lied.noten.length);

  // Akkoorden per maat: bij een liedje met melodie liggen de akkoorden vast per maat,
  // anders speelt elk akkoord van de reeks één maat en herhaalt het aantal rondes.
  // Wat de gebruiker zelf invult wint van alles; anders het schema van het liedje; anders het
  // voorstel (of de reeks van het model).
  const perMaat = gekozenReeks.length
    ? gekozenReeks.map(a => theorie.transponeer(a, stappen, mol))
    : ((lied.akkoordenPerMaat && lied.akkoordenPerMaat.length)
      ? lied.akkoordenPerMaat.map(a => theorie.transponeer(a, stappen, mol))
      : reeksUitModel(model, 8));
  // een liedje met melodie en een eigen opname spelen één keer: het beeld moet
  // bij de muziek blijven horen
  const rondes = (heeftMelodie || meespeelEigenAudio(lied)) ? 1 : waarheidsgetrouw(query, 'rondes', 3, 1, 8);

  const metEigenAudio = meespeelEigenAudio(lied) && query.get('bron') !== 'synth';
  if (!perMaat.length) {
    throw new Error('Van dit liedje is alleen de tekst overgeleverd: er is geen melodie of ' +
      'akkoordschema om mee te spelen.');
  }
  const plan = tijdlijn.maakPlan({
    akkoorden: perMaat,
    rondes: rondes,
    capo: gebruikCapo,
    bpm: tempo,
    maatsoort: maatsoort,
    strum: strum,
    // de melodie schuift mee met de transpose, niet met de capo: je zingt even hoog
    noten: (lied.noten || []).map(n => ({ start: n.start, duur: n.duur, midi: n.midi + stappen })),
    aftellen: metEigenAudio ? false : query.get('aftellen') !== '0',
    klik: query.get('klik') === '1',
    // de opname begint niet altijd op de eerste tel: schuif de maten op
    vertraging: metEigenAudio ? (lied.eersteTel || 0) : 0
  });
  return plan;
}

function meespeelVoorLiedje(lied, query) {
  return meespeelPlan(lied, query);
}

// Welke muziek speelt er mee bij dit liedje? Een eigen opname (die je uploadde, met het
// herkende akkoordschema) gaat voor; anders een muziekbestand uit je eigen map — dan speel
// je mee met de echte muziek in plaats van met de gitaarsynthesizer.
function eigenAudioUrl(lied) {
  if (lied.audio_bestand && lied.akkoordenPerMaat && lied.akkoordenPerMaat.length) {
    return `/media/audio/${lied.audio_bestand}`;
  }
  const m = muziekVoorLiedje(lied);
  if (m && m.bestaat) return `/api/muziek/bestand?liedje=${lied.id}`;
  return '';
}

// Speelt dit liedje met eigen audio mee? Dan is die audio de muziek en loopt het
// akkoordschema daarlangs.
function meespeelEigenAudio(lied) {
  return !!eigenAudioUrl(lied);
}

// Dezelfde query, maar dan voor het audio-adres onder de tijdlijn.
function meespeelQuery(query) {
  const params = new URLSearchParams();
  for (const sleutel of ['liedje', 'capo', 'transpose', 'tempo', 'maatsoort', 'strum', 'rondes', 'aftellen', 'klik']) {
    const waarde = query.get(sleutel);
    if (waarde !== null && waarde !== '') params.set(sleutel, waarde);
  }
  return params.toString();
}

function maakMeespeelAudio(lied, query) {
  const plan = meespeelPlan(lied, query);
  const sleutel = hashVan({
    soort: 'meespelen',
    liedje: lied.id,
    capo: plan.capo,
    bpm: plan.bpm,
    maatsoort: plan.maatsoort,
    strum: plan.strum,
    aftellen: plan.aftellen.aan,
    klik: plan.klik,
    maten: plan.maten.map(m => m.akkoord),
    noten: plan.noten.map(n => [n.midi, n.startSeconden, n.duurSeconden]),
    duur: plan.duurSeconden
  });
  const mp3 = path.join(MEDIA_DIR, 'preview', `${sleutel}.mp3`);
  const wav = path.join(MEDIA_DIR, 'preview', `${sleutel}.wav`);
  if (fs.existsSync(mp3)) return { bestand: mp3, type: 'audio/mpeg' };
  if (fs.existsSync(wav)) return { bestand: wav, type: 'audio/wav' };
  if (audioBezig.has(sleutel)) return audioBezig.get(sleutel);
  const resultaat = bewaarAudio(sleutel, gitaar.maakPlanWav(plan));
  audioBezig.set(sleutel, resultaat);
  return resultaat;
}

// ------------------------------------------------------------------ spotify ---
function spotifyInstellingen() {
  const inst = alleInstellingen();
  return {
    clientId: String(inst.spotify_client_id || ''),
    clientSecret: String(inst.spotify_client_secret || ''),
    markt: String(inst.spotify_markt || 'NL').toUpperCase().slice(0, 2) || 'NL'
  };
}

// Een token voor de Web API, met cache. Alleen als de gebruiker zelf een
// Client ID en Secret heeft ingevuld.
async function spotifyToken() {
  const inst = spotifyInstellingen();
  if (!inst.clientId || !inst.clientSecret) return '';
  const bewaard = String(alleInstellingen().spotify_token || '');
  const verloopt = Number(alleInstellingen().spotify_token_verloopt || 0);
  if (bewaard && verloopt > Date.now() + 30000) return bewaard;
  const nieuw = await spotify.tokenMetClientId(inst.clientId, inst.clientSecret);
  zetInstelling('spotify_token', nieuw.token);
  zetInstelling('spotify_token_verloopt', String(nieuw.verloopt));
  return nieuw.token;
}

function koppelingVan(liedjeId) {
  const rij = db.prepare('SELECT * FROM spotify_koppelingen WHERE liedje_id = ?').get(Number(liedjeId));
  if (!rij) return null;
  return {
    liedje: rij.liedje_id,
    uri: rij.uri,
    soort: rij.soort,
    id: rij.id,
    titel: rij.titel,
    artiest: rij.artiest,
    embed: rij.embed,
    url: `https://open.spotify.com/${rij.soort}/${rij.id}`
  };
}

// --------------------------------------------------- muziek- en videoanalyse ---

// Bestandsnaam opschonen tot een titel die je kunt herkennen.
function titelUitBestandsnaam(naam) {
  return String(naam || '')
    .replace(/\.[A-Za-z0-9]{2,5}$/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s*-\s*/g, ' - ')
    .replace(/\b(official|video|lyrics|lyric|audio|hd|hq|4k|mp3|mp4|live|clip|remaster(ed)?)\b/gi, ' ')
    .replace(/\(\s*\)|\[\s*\]/g, ' ')               // lege haakjes na het schrappen
    .replace(/^\s*\d{1,3}[\s.\-]+/, '')
    .replace(/[\s\-_(]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 120) || 'Eigen opname';
}

function zonderLidwoorden(tekst) {
  return String(tekst || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(de|het|een|the|a|an|van|of|my|mijn)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Lijkt de bestandsnaam op een liedje uit de bibliotheek? Dan kunnen we meteen
// het bestaande akkoordschema en de grepen laten zien.
function zoekInBibliotheek(titel) {
  const gezocht = zonderLidwoorden(titel);
  if (gezocht.length < 4) return null;
  let beste = null;
  for (const lied of bron.alle()) {
    const naam = zonderLidwoorden(lied.titel);
    if (!naam) continue;
    if (naam === gezocht) return { id: lied.id, titel: lied.titel, toonsoort: lied.toonsoort, soort: 'gelijk' };
    if (naam.length >= 6 && (gezocht.includes(naam) || naam.includes(gezocht))) {
      const verschil = Math.abs(naam.length - gezocht.length);
      if (!beste || verschil < beste.verschil) {
        beste = { id: lied.id, titel: lied.titel, toonsoort: lied.toonsoort, soort: 'lijkt-op', verschil };
      }
    }
  }
  return beste;
}

// De woorden van een liedje uit de bibliotheek, zonder de akkoorden erboven.
function woordenVan(gevonden) {
  if (!gevonden) return { tekst: '', van: '' };
  const lied = bron.vind(gevonden.id);
  if (!lied) return { tekst: '', van: '' };
  const woorden = chordpro.zonderAkkoorden(lied.chordpro || '');
  return { tekst: woorden.slice(0, 8000), van: `${lied.titel} (${lied.id})` };
}

// Geluid uit een upload halen en daar een akkoordschema van maken.
function analyseerUpload(bestandPad, opties) {
  const o = Object.assign({ maatsoort: 0 }, opties || {});
  const wavPad = path.join(MEDIA_DIR, 'preview', `upload-${Date.now()}.wav`);
  const omzetten = spawnSync(FFMPEG, ['-v', 'error', '-y', '-i', bestandPad, '-ac', '1', '-ar', '22050', '-vn', wavPad], { timeout: 180000 });
  if (omzetten.status !== 0 || !fs.existsSync(wavPad)) {
    throw new Error('Het geluid uit dit bestand kon niet worden gelezen. Is het een echt geluids- of videobestand?');
  }
  try {
    const { samples, rate } = analyse.leesWav(fs.readFileSync(wavPad));
    return analyse.analyseer(samples, rate, o);
  } finally {
    try { fs.unlinkSync(wavPad); } catch (e) {}
  }
}

// Dezelfde analyse, maar in een apart proces. Zo blijft de app zelf gewoon werken terwijl er op de
// achtergrond een liedje wordt uitgezocht — het rekenen van een hele opname duurt namelijk lang.
function analyseerUploadAsync(bestandPad, opties) {
  const maatsoort = parseInt((opties || {}).maatsoort, 10) || 0;
  return new Promise((oplossen, weigeren) => {
    const kind = spawnKind(process.execPath,
      [path.join(__dirname, 'scripts', 'analyseer-bestand.js'), bestandPad, String(maatsoort)],
      { timeout: 300000 });
    let uit = '';
    let fout = '';
    kind.stdout.on('data', (d) => { uit += d; });
    kind.stderr.on('data', (d) => { fout += d; });
    kind.on('error', (e) => weigeren(e));
    kind.on('close', (code) => {
      let antwoord = null;
      const begin = uit.indexOf('{');
      if (begin !== -1) { try { antwoord = JSON.parse(uit.slice(begin)); } catch (e) { antwoord = null; } }
      if (antwoord && antwoord.uitslag) { oplossen(antwoord.uitslag); return; }
      if (antwoord && antwoord.fout) { weigeren(new Error(antwoord.fout)); return; }
      if (code !== 0) {
        weigeren(new Error(String(fout || 'De akkoorden konden niet uit de muziek worden gehaald.').trim().slice(0, 200)));
        return;
      }
      weigeren(new Error('De analyse gaf geen leesbaar antwoord.'));
    });
  });
}

function maakMp3Van(bestandPad, naam) {
  const mp3Pad = path.join(MEDIA_DIR, 'audio', naam);
  const omzetten = spawnSync(FFMPEG, ['-v', 'error', '-y', '-i', bestandPad, '-vn', '-codec:a', 'libmp3lame', '-b:a', '128k', mp3Pad], { timeout: 180000 });
  if (omzetten.status !== 0 || !fs.existsSync(mp3Pad)) {
    try { fs.unlinkSync(mp3Pad); } catch (e) {}
    return null;
  }
  return naam;
}

// ------------------------------------------------- een hele muziekmap in één keer ---
// Dezelfde herkenning als bij één upload, maar dan over een map op deze machine.
const AUDIO_EXT = ['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.flac', '.webm', '.mp4', '.m4v', '.mov', '.mkv'];
const MAX_DIEPTE = 4;
const MAX_PER_RONDE = 500;

// Welke geluids- en videobestanden liggen er in deze map?
// Eén ronde van de mapscanner: pak de eerste open bestanden en zet ze om. Dezelfde
// code loopt ook op de achtergrond (de wachter hieronder), zodat je er niet aan hoeft
// te denken als er nieuwe muziek in de map staat.
function scanRonde(mapPad, limiet) {
  const uit = scanBestanden(mapPad);
  if (uit.fout) return { fout: uit.fout };
  const teDoen = uit.open.slice(0, limiet);
  const gedaan = [];
  const mislukt = [];
  for (const bestand of teDoen) {
    try {
      gedaan.push(herkenBestand(bestand));
    } catch (e) {
      mislukt.push({ bestand: bestand.naam, pad: bestand.pad, fout: e.message });
      db.prepare('INSERT INTO imports (pad, grootte, liedje_id, wanneer) VALUES (?,?,0,?) ON CONFLICT(pad) DO NOTHING')
        .run(bestand.pad, bestand.grootte, new Date().toISOString());
    }
  }
  const na = scanBestanden(mapPad);
  return {
    map: uit.map,
    gedaan: gedaan.length,
    mislukt: mislukt.length,
    klaar: na.nieuw === 0,
    rest: na.nieuw,
    totaal: na.aantal,
    liedjes: gedaan,
    fouten: mislukt,
    wanneer: new Date().toISOString()
  };
}

// De map die de app zelf voorstelt: met MUSIC_DIR in de omgeving (bijvoorbeeld een
// NAS- of Drive-koppeling) hoef je dat pad niet elke keer in te typen.
const STANDAARD_MUZIEKMAP = String(process.env.MUSIC_DIR || '').trim();
const NOOD_DIR = path.join(DATA_DIR, 'gedownload');
const DOWNLOAD_DIR_ENV = String(process.env.DOWNLOAD_DIR || '').trim();
const DOWNLOAD_BESTEMMINGEN_SLEUTEL = 'download_bestemmingen';
const DOWNLOAD_BESTEMMING_ACTIEF_SLEUTEL = 'download_bestemming_actief';
const DOWNLOAD_SOORTEN = ['lokaal', 'nas', 'google-drive', 'onedrive'];
const MAX_DOWNLOAD_BESTEMMINGEN = 12;

// Zoek het diepste koppelpunt dat een pad bevat. Google Drive en OneDrive via rclone zijn FUSE-mounts;
// een gewone map onder /tmp mag dus nooit voor een werkende cloudkoppeling doorgaan.
function mountpuntVoor(pad, gegevens) {
  const absoluut = path.resolve(String(pad || ''));
  let tekst = gegevens;
  if (tekst === undefined) {
    try { tekst = fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch (e) { tekst = ''; }
  }
  const uitpakken = waarde => String(waarde || '').replace(/\\(040|011|012|134)/g, (heel, code) => ({
    '040': ' ', '011': '\t', '012': '\n', '134': '\\'
  }[code] || heel));
  let diepste = null;
  for (const regel of String(tekst || '').split(/\r?\n/)) {
    const scheiding = regel.indexOf(' - ');
    if (scheiding < 0) continue;
    const links = regel.slice(0, scheiding).trim().split(/\s+/);
    const rechts = regel.slice(scheiding + 3).trim().split(/\s+/);
    const koppelpunt = uitpakken(links[4]);
    const soort = String(rechts[0] || '');
    if (!koppelpunt) continue;
    const binnen = absoluut === koppelpunt || koppelpunt === path.parse(absoluut).root ||
      absoluut.startsWith(koppelpunt + path.sep);
    if (binnen && (!diepste || koppelpunt.length > diepste.pad.length)) {
      diepste = { pad: koppelpunt, type: soort, bron: uitpakken(rechts[1] || '') };
    }
  }
  return diepste;
}

function leesEigenDownloadBestemmingen() {
  let lijst = [];
  try { lijst = JSON.parse(leesInstelling(DOWNLOAD_BESTEMMINGEN_SLEUTEL, '[]')); } catch (e) { lijst = []; }
  if (!Array.isArray(lijst)) return [];
  return lijst.slice(0, MAX_DOWNLOAD_BESTEMMINGEN).filter(x => x &&
    /^extra-[a-f0-9]{16}$/.test(String(x.id || '')) &&
    DOWNLOAD_SOORTEN.includes(String(x.type || '')) &&
    String(x.naam || '').trim() && path.isAbsolute(String(x.pad || ''))
  ).map(x => ({
    id: String(x.id), naam: String(x.naam).trim().slice(0, 40),
    type: String(x.type), pad: path.resolve(String(x.pad))
  }));
}

function downloadBestemmingen() {
  const lijst = [{ id: 'lokaal', naam: 'Lokale opslag van AkkoordKast', type: 'lokaal', pad: NOOD_DIR, ingebouwd: true }];
  const voegToe = doel => {
    if (!doel || !doel.pad) return;
    const pad = path.resolve(doel.pad);
    if (lijst.some(x => x.pad === pad || x.id === doel.id)) return;
    lijst.push(Object.assign({}, doel, { pad }));
  };
  if (STANDAARD_MUZIEKMAP) {
    voegToe({ id: 'muziekmap', naam: 'Muziekmap (NAS of gekoppelde cloud)', type: 'muziekmap',
      pad: path.join(STANDAARD_MUZIEKMAP, 'Gedownload'), ingebouwd: true });
  }
  if (DOWNLOAD_DIR_ENV) {
    voegToe({ id: 'server', naam: 'Door de server ingestelde map', type: 'muziekmap',
      pad: DOWNLOAD_DIR_ENV, ingebouwd: true });
  }
  for (const doel of leesEigenDownloadBestemmingen()) voegToe(doel);
  return lijst;
}

function standaardDownloadBestemming(lijst) {
  const gevraagd = DOWNLOAD_DIR_ENV
    ? path.resolve(DOWNLOAD_DIR_ENV)
    : (STANDAARD_MUZIEKMAP ? path.resolve(path.join(STANDAARD_MUZIEKMAP, 'Gedownload')) : NOOD_DIR);
  return lijst.find(x => x.pad === gevraagd) || lijst[0];
}

function downloadBestemmingFout(doel, schrijfproef) {
  if (!doel) return 'Kies eerst een downloadbestemming.';
  let pad;
  try { pad = fs.realpathSync(path.resolve(doel.pad)); }
  catch (e) { return 'De map bestaat niet of is niet bereikbaar.'; }
  const wortel = path.parse(pad).root;
  if (pad === wortel) return 'Kies een downloadmap, niet de hoofdmap van de schijf.';
  if (doel.type === 'google-drive' || doel.type === 'onedrive') {
    const mount = mountpuntVoor(pad, cloudMountTekst());
    if (!mount || mount.pad === wortel || !/(fuse|rclone)/i.test(mount.type)) {
      return 'Geen actieve rclone-koppeling gevonden. Koppel de cloudmap eerst in de LXC.';
    }
  } else if (doel.type === 'nas' || doel.type === 'muziekmap') {
    const mount = mountpuntVoor(pad);
    const pseudo = /^(proc|sysfs|tmpfs|devtmpfs|overlay|squashfs|cgroup2?|mqueue|securityfs|tracefs|configfs|debugfs|autofs|ramfs)$/i;
    if (!mount || mount.pad === wortel || pseudo.test(mount.type)) {
      return 'Dit pad staat niet op een actieve opslagkoppeling (NAS of rclone).';
    }
  }
  let proef = '';
  try {
    if (!fs.statSync(pad).isDirectory()) return 'Het gekozen pad is geen map.';
    fs.accessSync(pad, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    if (schrijfproef) proef = fs.mkdtempSync(path.join(pad, '.akkoordkast-schrijfproef-'));
    return '';
  } catch (e) {
    return 'AkkoordKast kan niet in deze map schrijven (' + (e && e.code ? e.code : 'mapfout') + ').';
  } finally {
    if (proef) { try { fs.rmSync(proef, { recursive: true, force: true }); } catch (e) {} }
  }
}

// De oude automatische terugval blijft gelden zolang de beheerder nog geen eigen keuze heeft gemaakt.
function mapSchrijfFout(pad) {
  try {
    fs.mkdirSync(pad, { recursive: true });
    fs.accessSync(pad, fs.constants.W_OK);
    const proef = fs.mkdtempSync(path.join(pad, '.schrijfproef-'));
    fs.rmSync(proef, { recursive: true, force: true });
    return '';
  } catch (e) {
    return e && e.message ? e.message : String(e);
  }
}

let DOWNLOAD_DIR_GEVRAAGD = '';
let DOWNLOAD_DIR = '';
let DOWNLOAD_TERUGVAL = null;
let DOWNLOAD_BESTEMMING_EXPLICIET = false;
let ACTIEVE_DOWNLOAD_BESTEMMING_ID = '';
let OPHAAL = null;

function actieveDownloadBestemming() {
  const lijst = downloadBestemmingen();
  const gevonden = lijst.find(x => x.id === ACTIEVE_DOWNLOAD_BESTEMMING_ID);
  if (gevonden) return gevonden;
  return DOWNLOAD_BESTEMMING_EXPLICIET ? null : standaardDownloadBestemming(lijst);
}

function stelDownloaderIn(doel, legacyTerugval) {
  DOWNLOAD_DIR_GEVRAAGD = path.resolve(doel.pad);
  DOWNLOAD_DIR = DOWNLOAD_DIR_GEVRAAGD;
  DOWNLOAD_TERUGVAL = null;
  let noodmap = '';
  if (legacyTerugval) {
    const fout = mapSchrijfFout(DOWNLOAD_DIR_GEVRAAGD);
    if (!fout) {
      noodmap = NOOD_DIR;
    } else if (NOOD_DIR !== DOWNLOAD_DIR_GEVRAAGD && !mapSchrijfFout(NOOD_DIR)) {
      console.warn('LET OP: de map ' + DOWNLOAD_DIR_GEVRAAGD + ' is niet bereikbaar (' + fout +
        '). Nieuwe muziek komt in ' + NOOD_DIR + ' terecht.');
      DOWNLOAD_TERUGVAL = { gevraagd: DOWNLOAD_DIR_GEVRAAGD, map: NOOD_DIR, fout };
      DOWNLOAD_DIR = NOOD_DIR;
      noodmap = NOOD_DIR;
    }
  }
  OPHAAL = downloader.maakDownloader({ map: DOWNLOAD_DIR, noodmap, ytdlp: process.env.YTDLP || 'yt-dlp' });
}

const DOWNLOAD_DOELEN_BIJ_START = downloadBestemmingen();
const BEWAARDE_DOWNLOAD_BESTEMMING = String(leesInstelling(DOWNLOAD_BESTEMMING_ACTIEF_SLEUTEL, '') || '');
const BEWAARDE_DOWNLOAD_BESTEMMING_DOEL = DOWNLOAD_DOELEN_BIJ_START.find(x => x.id === BEWAARDE_DOWNLOAD_BESTEMMING);
const BEGIN_DOWNLOAD_BESTEMMING = BEWAARDE_DOWNLOAD_BESTEMMING_DOEL ||
  standaardDownloadBestemming(DOWNLOAD_DOELEN_BIJ_START);
ACTIEVE_DOWNLOAD_BESTEMMING_ID = BEWAARDE_DOWNLOAD_BESTEMMING && !BEWAARDE_DOWNLOAD_BESTEMMING_DOEL
  ? BEWAARDE_DOWNLOAD_BESTEMMING : BEGIN_DOWNLOAD_BESTEMMING.id;
DOWNLOAD_BESTEMMING_EXPLICIET = !!BEWAARDE_DOWNLOAD_BESTEMMING;
stelDownloaderIn(BEGIN_DOWNLOAD_BESTEMMING, !DOWNLOAD_BESTEMMING_EXPLICIET);

function ophaalMap() {
  try {
    return OPHAAL && OPHAAL.gebruikteMap ? OPHAAL.gebruikteMap() : DOWNLOAD_DIR;
  } catch (e) {
    return DOWNLOAD_DIR;
  }
}

function downloadMappen() {
  const lijst = [DOWNLOAD_DIR, ophaalMap()];
  return lijst.filter((m, i) => m && lijst.indexOf(m) === i);
}

function downloadStand() {
  const doel = actieveDownloadBestemming();
  if (!doel) {
    return {
      id: ACTIEVE_DOWNLOAD_BESTEMMING_ID, naam: 'Onbekende bestemming', type: '', pad: '',
      map: '', gevraagd: '', terugval: false, fout: '', bestemmingBeschikbaar: false,
      bestemmingFout: 'De opgeslagen downloadbestemming staat niet meer in de keuzelijst. Kies een nieuwe bestemming.'
    };
  }
  const nu = ophaalMap();
  const doelFout = downloadBestemmingFout(doel, false);
  return {
    id: doel.id, naam: doel.naam, type: doel.type, pad: doel.pad,
    map: nu, gevraagd: doel.pad, terugval: nu !== doel.pad,
    fout: DOWNLOAD_TERUGVAL ? DOWNLOAD_TERUGVAL.fout : '',
    bestemmingBeschikbaar: !doelFout, bestemmingFout: doelFout
  };
}

function downloadBestemmingenBeeld() {
  const lijst = downloadBestemmingen().map(doel => {
    const fout = downloadBestemmingFout(doel, false);
    return Object.assign({}, doel, { beschikbaar: !fout, fout });
  });
  return { bestemmingen: lijst, actief: ACTIEVE_DOWNLOAD_BESTEMMING_ID, download: downloadStand() };
}

function startDownload(link, opties) {
  if (DOWNLOAD_BESTEMMING_EXPLICIET) {
    const doel = actieveDownloadBestemming();
    if (!doel) {
      return { ok: false, fout: 'De opgeslagen downloadbestemming ontbreekt in de keuzelijst. Kies eerst een nieuwe bestemming.' };
    }
    const fout = downloadBestemmingFout(doel, true);
    if (fout) return { ok: false, fout: 'De gekozen bestemming ' + doel.naam + ' is niet beschikbaar: ' + fout };
  }
  return OPHAAL.start(link, opties);
}

// ------------------------------------------------ cloudopslag koppelen (rclone) ---
// De beheerder koppelt hier zijn Google Drive of OneDrive aan de app: de app schrijft de aanmelding
// weg in rclone.conf (alleen deze gebruiker kan het lezen), start de koppeling als rclone mount en
// houdt hem in de gaten. Het klaarzetten van rclone en fuse op de machine zelf kan de app niet (dat
// vraagt root): daarvoor staat het hostcommando klaar in hetzelfde blok in de app.
// Cloudopslag koppelen (rclone): er kunnen twee koppelingen naast elkaar staan — bijvoorbeeld
// Google Drive voor de muziek en OneDrive voor de back-up. Elke koppeling heeft een eigen
// aanmelding (remote) in rclone.conf, een eigen koppelmap en een eigen waker. Slot 1 houdt de
// oude naam (cloud_koppeling), zodat een bestaande koppeling gewoon blijft werken.
const CLOUD_BASIS = path.resolve(String(process.env.CLOUD_BASIS || '').trim() || os.homedir());
const CLOUD_CONF = path.join(CLOUD_BASIS, '.config', 'rclone', 'rclone.conf');
const CLOUD_MOUNT = path.join(CLOUD_BASIS, 'muziek');
const CLOUD_RCLONE = String(process.env.RCLONE_PRG || '').trim() || 'rclone';
const CLOUD_FUSERMOUNT = String(process.env.FUSERMOUNT_PRG || '').trim() || 'fusermount3';
const CLOUD_FUSE = String(process.env.FUSE_PAD || '').trim() || '/dev/fuse';
const CLOUD_FUSE_CONF = String(process.env.FUSE_CONF || '').trim() || '/etc/fuse.conf';
const CLOUD_WACHT_MS = Math.max(500, Math.min(120000, parseInt(process.env.CLOUD_WACHT_MS || '', 10) || 20000));
const CLOUD_SOORTEN = {
  gdrive: { type: 'drive', naam: 'Google Drive', bestemming: 'google-drive' },
  onedrive: { type: 'onedrive', naam: 'OneDrive', bestemming: 'onedrive' }
};
const CLOUD_SLOTS = [1, 2];
const CLOUD_HOSTCOMMANDO = 'CTID=106 bash -c "$(curl -fsSL https://raw.githubusercontent.com/Theberas04/akkoordkast/main/deploy/proxmox/drive-koppelen-lxc.sh)"';

// Slot 1 woont in de oude sleutel; slot 2 in een eigen sleutel. Zo hoeft er niets gemigreerd te worden.
function cloudSlotVan(waarde) { return Number(waarde) === 2 ? 2 : 1; }
function cloudSleutel(slot) { return cloudSlotVan(slot) === 2 ? 'cloud_koppeling_2' : 'cloud_koppeling'; }
function cloudMountVoor(slot) { return cloudSlotVan(slot) === 2 ? path.join(CLOUD_BASIS, 'muziek-2') : CLOUD_MOUNT; }
// De remote in rclone.conf: slot 1 heet naar zijn soort (zoals altijd), slot 2 krijgt er -2 achter.
function cloudRemoteNaam(slot, soort) { return cloudSlotVan(slot) === 2 ? soort + '-2' : soort; }

let CLOUD_KIND = { 1: null, 2: null };            // het rclone-proces per koppeling dat deze app zelf startte
let CLOUD_LAATSTE_FOUT = { 1: '', 2: '' };
let CLOUD_POGINGEN = { 1: 0, 2: 0 };

function rcloneVersie() {
  const uit = spawnSync(CLOUD_RCLONE, ['version'], { timeout: 5000, encoding: 'utf8' });
  if (uit.error || uit.status !== 0 || !uit.stdout) return { aanwezig: false, versie: '' };
  const eerste = String(uit.stdout).split('\n')[0] || '';
  return { aanwezig: true, versie: (eerste.match(/v[\d.]+/) || [''])[0] };
}

function leesCloudKoppeling(slot) {
  const n = cloudSlotVan(slot);
  let staat = null;
  try { staat = JSON.parse(leesInstelling(cloudSleutel(n), 'null')); } catch (e) { staat = null; }
  if (!staat || typeof staat !== 'object' || Array.isArray(staat)) return { slot: n, aan: false, soort: 'gdrive', pad: '' };
  const soort = CLOUD_SOORTEN[String(staat.soort || '')] ? String(staat.soort) : 'gdrive';
  return { slot: n, aan: staat.aan === true, soort, pad: String(staat.pad || '').slice(0, 200) };
}

function bewaarCloudKoppeling(staat) {
  const n = cloudSlotVan(staat.slot);
  zetInstelling(cloudSleutel(n), JSON.stringify({ aan: staat.aan === true, soort: staat.soort, pad: staat.pad || '' }));
}

// Waar de proeven (en een handmatige controle) een andere kijk op de koppelingen kunnen geven.
function cloudMountTekst() {
  const pad = String(process.env.CLOUD_MOUNTS || '').trim();
  if (!pad) return undefined;
  try { return fs.readFileSync(pad, 'utf8'); } catch (e) { return ''; }
}

// Hangt er op de koppelmap echt een rclone-koppeling? Een gewone lege map is geen bewijs.
function cloudGemount(pad) {
  const doelPad = path.resolve(pad || CLOUD_MOUNT);
  const mount = mountpuntVoor(doelPad, cloudMountTekst());
  return !!mount && mount.pad === doelPad && /fuse|rclone/i.test(mount.type);
}

// Een koppeling die dood is (de verbinding viel weg) blijft als leeg hulpstuk staan; daar kan niets
// meer in en hij moet eerst weg. Alleen ENOTCONN betekent "dood"; een geweigerde blik zegt niets.
function cloudMapLeeft(pad) {
  try { fs.readdirSync(pad || CLOUD_MOUNT); return true; }
  catch (e) { return !(e && e.code === 'ENOTCONN'); }
}

function leesCloudRemoteKlaar(slot, soort) {
  const remote = cloudRemoteNaam(slot, soort);
  try {
    if (!fs.existsSync(CLOUD_CONF)) return false;
    const tekst = fs.readFileSync(CLOUD_CONF, 'utf8');
    return new RegExp('^\\[' + remote + '\\][ \\t]*$', 'm').test(tekst);
  } catch (e) { return false; }
}

// Een eigen OAuth-sleutel (client-ID + geheim) is optioneel: laat de beheerder beide leeg, dan
// gebruikt rclone zijn eigen, gedeelde sleutel. Die faseert Google in 2026 uit, en een eigen
// OAuth-app in de status 'Testing' laat zijn sleutel na zeven dagen verlopen — vandaar deze velden.
function leesCloudSleutel(idRuw, geheimRuw) {
  const id = String(idRuw == null ? '' : idRuw).trim();
  const geheim = String(geheimRuw == null ? '' : geheimRuw).trim();
  if (!id && !geheim) return { sleutel: null };
  if (!id || !geheim) {
    return { fout: 'Vul de client-ID én het geheim in, of laat allebei leeg — dan gebruikt de app de ' +
      'gedeelde sleutel van rclone.' };
  }
  if (id.length > 250 || geheim.length > 250) {
    return { fout: 'Deze sleutel is te lang. Kopieer alleen de client-ID en het geheim uit de console.' };
  }
  // Nooit iets met witruimte of aanhalingstekens in de config schrijven: dat breekt het bestand en kan
  // zelfs een tweede remote-regel invoegen.
  if (/[\s"'\\]/.test(id) || /[\s"'\\]/.test(geheim)) {
    return { fout: 'De client-ID en het geheim mogen geen spaties of aanhalingstekens bevatten.' };
  }
  return { sleutel: { id: id, geheim: geheim } };
}

// Draagt deze remote een eigen client-ID? Dan is het de sleutel van de beheerder zelf en niet de
// gedeelde sleutel van rclone.
function leesCloudRemoteSleutel(slot, soort) {
  const remote = cloudRemoteNaam(slot, soort);
  try {
    if (!fs.existsSync(CLOUD_CONF)) return '';
    const blok = fs.readFileSync(CLOUD_CONF, 'utf8').split(/\n(?=\[)/)
      .filter(d => d.split('\n')[0].trim() === '[' + remote + ']')[0];
    if (!blok) return '';
    const m = blok.match(/^client_id[ \t]*=[ \t]*(.+)$/m);
    return m ? m[1].trim() : '';
  } catch (e) { return ''; }
}

// Het beeld van één koppeling voor het scherm in de app.
function cloudSlotBeeld(slot) {
  const koppeling = leesCloudKoppeling(slot);
  const info = CLOUD_SOORTEN[koppeling.soort];
  const mount = cloudMountVoor(koppeling.slot);
  return {
    slot: koppeling.slot,
    soort: koppeling.soort,
    naam: info.naam,
    bestemmingType: info.bestemming,
    aan: koppeling.aan,
    pad: koppeling.pad,
    mount: mount,
    downloadPad: path.join(mount, 'Gedownload'),
    gemount: cloudGemount(mount),
    aanmelding: { klaar: leesCloudRemoteKlaar(koppeling.slot, koppeling.soort), soort: koppeling.soort },
    eigenSleutel: leesCloudRemoteSleutel(koppeling.slot, koppeling.soort),
    laatsteFout: CLOUD_LAATSTE_FOUT[koppeling.slot]
  };
}

function cloudStand() {
  return {
    rclone: rcloneVersie(),
    fuse: { aanwezig: fs.existsSync(CLOUD_FUSE), pad: CLOUD_FUSE },
    slots: CLOUD_SLOTS.map(cloudSlotBeeld),
    hostcommando: CLOUD_HOSTCOMMANDO
  };
}

// De sleutel die `rclone authorize "drive"` op een computer met browser teruggeeft: één JSON-blok.
function leesCloudToken(ruw) {
  const tekst = String(ruw || '').trim();
  if (!tekst) return { fout: 'Plak eerst de sleutel die rclone teruggaf.' };
  if (tekst.length > 20000) return { fout: 'Dit is te groot voor één aanmelding; kopieer alleen de regel met de sleutel.' };
  let obj;
  try { obj = JSON.parse(tekst); } catch (e) {
    return { fout: 'Dit lijkt geen sleutel van rclone. Kopieer de hele regel die met { begint en met } eindigt uit de terminal.' };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { fout: 'De sleutel hoort één blok tussen { en } te zijn.' };
  }
  if (typeof obj.access_token !== 'string' && typeof obj.refresh_token !== 'string') {
    return { fout: 'In deze sleutel staat geen aanmelding (access_token). Kopieer alles wat rclone teruggaf.' };
  }
  return { token: obj };
}

// Vervang het blok [remote] in een rclone-config, of zet het erachter. Andere remotes blijven staan.
function vervangRemoteBlok(tekst, remote, nieuwBlok) {
  const delen = String(tekst || '').split(/\n(?=\[)/);
  const uit = [];
  let gedaan = false;
  for (const deel of delen) {
    const eerste = deel.split('\n')[0].trim();
    const kop = eerste.match(/^\[([^\]]+)\]$/);
    if (kop && kop[1].trim() === remote) {
      if (!gedaan) { uit.push(nieuwBlok); gedaan = true; }
      continue;
    }
    if (deel.trim()) uit.push(deel.replace(/^\s+|\s+$/g, ''));
  }
  if (!gedaan) uit.push(nieuwBlok);
  return uit.join('\n\n').trim() + '\n';
}

function schrijfCloudRemote(slot, soort, tokenObj, sleutel) {
  const n = cloudSlotVan(slot);
  const info = CLOUD_SOORTEN[soort];
  if (!info) throw new Error('Onbekende soort cloudopslag.');
  const remote = cloudRemoteNaam(n, soort);
  const map = path.dirname(CLOUD_CONF);
  fs.mkdirSync(map, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(map, 0o700); } catch (e) {}
  let bestaand = '';
  try { if (fs.existsSync(CLOUD_CONF)) bestaand = fs.readFileSync(CLOUD_CONF, 'utf8'); } catch (e) { bestaand = ''; }
  const regels = ['[' + remote + ']', 'type = ' + info.type];
  // Een eigen OAuth-sleutel hoort vóór het token te staan: rclone leest het blok van boven naar beneden.
  if (sleutel && sleutel.id && sleutel.geheim) {
    regels.push('client_id = ' + sleutel.id);
    regels.push('client_secret = ' + sleutel.geheim);
  }
  if (info.type === 'drive') regels.push('scope = drive');
  regels.push('token = ' + JSON.stringify(tokenObj));
  const inhoud = vervangRemoteBlok(bestaand, remote, regels.join('\n'));
  // Eerst schrijven naar een tijdelijk bestand en dan pas omzetten: een half bestand kan zo nooit
  // de aanmelding van een andere remote slopen.
  const tijdelijk = CLOUD_CONF + '.deel';
  fs.writeFileSync(tijdelijk, inhoud, { mode: 0o600 });
  fs.renameSync(tijdelijk, CLOUD_CONF);
  try { fs.chmodSync(CLOUD_CONF, 0o600); } catch (e) {}
  return inhoud;
}

// Een kort hulpcommando met tijdslimiet (bijvoorbeeld de aanmelding controleren).
function draaiHulp(programma, argumenten, opties) {
  const o = Object.assign({ timeout: 30000 }, opties || {});
  return new Promise((oplossen) => {
    let kind;
    try { kind = spawnKind(programma, argumenten, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { oplossen({ code: -1, uit: '', fout: e.message || String(e) }); return; }
    let uit = '';
    let fout = '';
    let klaar = false;
    const af = (code, foutTekst) => {
      if (klaar) return;
      klaar = true;
      clearTimeout(tik);
      oplossen({ code, uit, fout: foutTekst !== undefined ? foutTekst : fout });
    };
    const tik = setTimeout(() => {
      try { kind.kill('SIGKILL'); } catch (e) {}
      af(-2, String(fout || '').trim() || 'Het duurde te lang.');
    }, o.timeout);
    if (tik.unref) tik.unref();
    kind.stdout.on('data', d => { uit += d; if (uit.length > 20000) uit = uit.slice(-20000); });
    kind.stderr.on('data', d => { fout += d; if (fout.length > 20000) fout = fout.slice(-20000); });
    kind.on('error', e => af(-1, e.message || String(e)));
    kind.on('close', code => af(code));
  });
}

// Mag de koppeling ook voor andere gebruikers (zoals root) leesbaar zijn? Dat vraagt één regel in
// /etc/fuse.conf; die zet het hostcommando klaar.
function fuseRuimVoorAnderen() {
  try { return /^\s*user_allow_other\s*$/m.test(fs.readFileSync(CLOUD_FUSE_CONF, 'utf8')); }
  catch (e) { return false; }
}

function cloudMountArgumenten(koppeling) {
  const slot = cloudSlotVan(koppeling && koppeling.slot);
  const mount = cloudMountVoor(slot);
  const bron = cloudRemoteNaam(slot, koppeling.soort) + ':' + (koppeling.pad || '');
  const argumenten = ['mount', bron, mount, '--config', CLOUD_CONF,
    '--vfs-cache-mode', 'writes', '--dir-cache-time', '1m', '--poll-interval', '15s', '--umask', '002'];
  if (fuseRuimVoorAnderen()) argumenten.push('--allow-other');
  return argumenten;
}

function maakCloudDownloadmap(slot) {
  try { fs.mkdirSync(path.join(cloudMountVoor(slot), 'Gedownload'), { recursive: true }); } catch (e) {}
}

async function cloudKoppelAan(koppeling) {
  const staat = koppeling || leesCloudKoppeling(1);
  const slot = cloudSlotVan(staat.slot);
  const mount = cloudMountVoor(slot);
  const info = CLOUD_SOORTEN[staat.soort] || CLOUD_SOORTEN.gdrive;
  if (!rcloneVersie().aanwezig) {
    return { ok: false, fout: 'rclone staat nog niet op deze machine. Draai eerst het hostcommando uit dit blok op je Proxmox-host.' };
  }
  if (!fs.existsSync(CLOUD_FUSE)) {
    return { ok: false, fout: 'Deze container heeft nog geen /dev/fuse. Draai eerst het hostcommando uit dit blok op je Proxmox-host.' };
  }
  if (!leesCloudRemoteKlaar(slot, staat.soort)) {
    return { ok: false, fout: 'De aanmelding is nog niet ingesteld. Plak eerst de sleutel van ' + info.naam + ' en druk op Aanmelding opslaan.' };
  }
  if (cloudGemount(mount)) {
    if (cloudMapLeeft(mount)) {
      staat.aan = true;
      bewaarCloudKoppeling(staat);
      maakCloudDownloadmap(slot);
      return { ok: true, al: true };
    }
    // Een dode koppeling eerst opruimen; anders kan de nieuwe er niet overheen.
    await draaiHulp(CLOUD_FUSERMOUNT, ['-uz', mount], { timeout: 10000 });
  }
  try { fs.mkdirSync(mount, { recursive: true }); } catch (e) {}
  let kind;
  try {
    kind = spawnKind(CLOUD_RCLONE, cloudMountArgumenten(staat), { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    return { ok: false, fout: 'De koppeling kon niet worden gestart: ' + (e.message || e) };
  }
  CLOUD_KIND[slot] = kind;
  let fout = '';
  kind.stderr.on('data', d => { fout += d; if (fout.length > 4000) fout = fout.slice(-4000); });
  kind.on('close', () => { if (CLOUD_KIND[slot] === kind) CLOUD_KIND[slot] = null; });
  const tot = Date.now() + CLOUD_WACHT_MS;
  let opgekomen = false;
  while (Date.now() < tot) {
    if (cloudGemount(mount)) { opgekomen = true; break; }
    if (kind.exitCode !== null) break;
    await new Promise(r => setTimeout(r, 250));
  }
  if (!opgekomen) {
    try { kind.kill('SIGTERM'); } catch (e) {}
    if (CLOUD_KIND[slot] === kind) CLOUD_KIND[slot] = null;
    const reden = String(fout || '').split('\n').map(r => r.trim()).filter(Boolean).slice(-2).join(' ');
    // De bekende fuse-weigering ("fusermount: mount failed: Operation not permitted") komt doordat
    // de container het fuse-recht nog mist; het hostcommando zet dat goed (fuse=1). Zeg dat erbij,
    // en bewaar de melding zodat de kaart het hostcommando meteen kan tonen.
    const fuseRecht = /fusermount/i.test(fout) && /(not permitted|denied)/i.test(fout);
    const raad = fuseRecht
      ? ' Het fuse-recht ontbreekt nog in de container: draai op je Proxmox-host het hostcommando uit dit blok opnieuw (dat zet fuse=1 in de container) en probeer het daarna weer.'
      : '';
    const bericht = 'De koppeling kwam niet op' +
      (reden ? ': ' + reden.slice(0, 240) : '. Probeer het nog een keer; blijft het misgaan, kijk dan op de machine met "journalctl -u akkoordkast -n 30".') +
      raad;
    CLOUD_LAATSTE_FOUT[slot] = bericht;
    return { ok: false, fout: bericht };
  }
  staat.aan = true;
  bewaarCloudKoppeling(staat);
  CLOUD_LAATSTE_FOUT[slot] = '';
  CLOUD_POGINGEN[slot] = 0;
  maakCloudDownloadmap(slot);
  return { ok: true, al: false };
}

async function cloudKoppelUit(slot) {
  const n = cloudSlotVan(slot);
  const mount = cloudMountVoor(n);
  if (CLOUD_KIND[n]) {
    try { CLOUD_KIND[n].kill('SIGTERM'); } catch (e) {}
    CLOUD_KIND[n] = null;
  }
  if (cloudGemount(mount)) {
    let uit = await draaiHulp(CLOUD_FUSERMOUNT, ['-u', mount], { timeout: 10000 });
    if (uit.code !== 0) uit = await draaiHulp(CLOUD_FUSERMOUNT, ['-uz', mount], { timeout: 10000 });
    if (uit.code !== 0 && cloudGemount(mount)) {
      const reden = String(uit.fout || '').split('\n').map(r => r.trim()).filter(Boolean).slice(-1).join(' ');
      return { ok: false, fout: 'De koppeling liet zich niet losmaken' + (reden ? ': ' + reden.slice(0, 200) : '.') };
    }
  }
  const staat = leesCloudKoppeling(n);
  staat.aan = false;
  bewaarCloudKoppeling(staat);
  CLOUD_POGINGEN[n] = 0;
  return { ok: true };
}

// Eén ronde van de waker: staat een koppeling aan, maar is de map weg of dood, zet hem dan terug.
// Na vijf mislukte pogingen stopt die koppeling en zegt dat; losmaken met de hand kan altijd nog.
function cloudZorgSlot(slot) {
  const n = cloudSlotVan(slot);
  const staat = leesCloudKoppeling(n);
  if (!staat.aan) return Promise.resolve({ gedaan: false, reden: 'uit' });
  const mount = cloudMountVoor(n);
  if (cloudGemount(mount) && cloudMapLeeft(mount)) return Promise.resolve({ gedaan: false, reden: 'gekoppeld' });
  if (CLOUD_POGINGEN[n] >= 5) return Promise.resolve({ gedaan: false, reden: 'opgegeven', fout: CLOUD_LAATSTE_FOUT[n] });
  CLOUD_POGINGEN[n] += 1;
  return cloudKoppelAan(staat).then(uit => {
    if (!uit.ok) {
      CLOUD_LAATSTE_FOUT[n] = uit.fout;
      console.warn('cloudkoppeling ' + n + ': ' + uit.fout);
      if (CLOUD_POGINGEN[n] >= 5) console.warn('cloudkoppeling ' + n + ': ik stop met proberen; kijk in de app bij Cloudopslag koppelen.');
    }
    return { gedaan: true, ok: uit.ok, fout: uit.fout || '' };
  }).catch(e => {
    CLOUD_LAATSTE_FOUT[n] = e.message || String(e);
    return { gedaan: true, ok: false, fout: CLOUD_LAATSTE_FOUT[n] };
  });
}

// De waker loopt alle koppelingen langs (één voor één, zodat ze elkaar niet in de weg zitten).
function cloudZorg() {
  return CLOUD_SLOTS.reduce(
    (keten, slot) => keten.then(uitslagen => cloudZorgSlot(slot).then(u => { uitslagen[slot] = u; return uitslagen; })),
    Promise.resolve({})
  ).then(uitslagen => ({ gedaan: true, slots: uitslagen }));
}

// Zorg dat het beheerdersprofiel bestaat zodra de app start, zodat het in de profielenlijst staat.
if (typeof beheerProfiel === 'function') beheerProfiel();
let ophaalLiedje = 0;
let ophaalWacht = null;
// Als je een link ophaalt als *nieuwe muziek* (zonder bestaand liedje), maken we het liedje pas
// zodra het bestand binnen is. Hier staat dan welk liedje dat geworden is (en of dat mislukte).
let ophaalNieuweLiedje = 0;
let ophaalNieuweFout = '';
// En voor een hele reeks (afspeellijst of kanaal): welk liedje is er van welk bestand gemaakt?
let ophaalReeksGedaan = new Set();
let ophaalReeksLiedjes = [];
let ophaalReeksFouten = 0;

// Zodra het ophalen klaar is, hangt de app het bestand meteen aan het liedje, zodat je het
// kunt meespelen. Ligt het bestand buiten de mappen die de app kent, dan wordt de
// downloadmap eerst toegevoegd — anders mag de app het bestand niet openen (dat is de
// veiligheidsregel: alleen bestanden binnen de aangewezen mappen).
function bewaakOphaal(liedjeId) {
  if (ophaalWacht) clearInterval(ophaalWacht);
  ophaalWacht = setInterval(() => {
    const stand = OPHAAL.standVan();
    if (stand.status === 'bezig') return;
    clearInterval(ophaalWacht);
    ophaalWacht = null;
    if (stand.status !== 'klaar' || !stand.bestand) return;
    try {
      const mappen = leesMappen();
      if (!muziekbestand.veilig(stand.bestand, downloadMappen())) {
        console.log('opgehaald bestand valt buiten de downloadmap; ik koppel het niet:', stand.bestand);
        return;
      }
      if (!mappen.includes(ophaalMap())) zetMappen(mappen.concat([ophaalMap()]));
      zetLiedjeMuziek(liedjeId, stand.bestand, path.basename(stand.bestand));
      console.log('opgehaald en gekoppeld aan liedje ' + liedjeId + ': ' + path.basename(stand.bestand));
    } catch (fout) {
      console.log('koppelen van het opgehaalde bestand mislukte:', fout.message);
    }
  }, 700);
}

// Een link ophalen als nieuwe muziek: het bestand wordt een eigen liedje in de bibliotheek, met de
// muziek eraan. Zo kun je het meteen spelen en meespelen, zonder eerst een liedje te kiezen. De
// bladmuziek staat er nog niet in — die vul je later aan met het tabblad Toevoegen.
// Liedjes die uit een link zijn opgehaald kregen een melding in de tekst: "De bladmuziek staat er nog
// niet in...". Zodra de akkoorden er later wel zijn (uit de opname gehaald) klopt die regel niet meer,
// maar hij bleef staan - waardoor de app akkoorden toonde boven een tekst die zei dat er niets was.
function isOphaalTekst(chordpro) {
  const tekst = String(chordpro || '').toLowerCase();
  return tekst.includes('opgehaald uit een link') || tekst.includes('bladmuziek staat er nog niet in');
}

function ophaalVervolg(metAkkoorden) {
  if (metAkkoorden) {
    return 'De akkoorden van dit nummer zijn uit de opname gehaald; ze lopen mee als je in het ' +
      'speelscherm op Meespelen met de muziek drukt. Er zit geen liedtekst bij dit nummer, dus speel ' +
      'op gehoor mee en pas de akkoorden gerust aan waar het beter kan.';
  }
  return 'De akkoorden konden niet uit deze opname worden gehaald (drums en zang maken dat lastig). ' +
    'De muziek hoor je wel met Meespelen met de muziek. Zet de akkoorden er zelf bij als je ze weet.';
}

// Staat er eigen liedtekst in dit liedje? De meldingen van de app tellen niet mee.
function heeftEigenTekst(chordpro) {
  if (isOphaalTekst(chordpro)) return false;
  const romp = String(chordpro || '').split('\n').filter(r => !/^\s*\{/.test(r)).join(' ');
  return /[A-Za-zÀ-ÿ]{3,}/.test(romp);
}

// De akkoorden uit de opname op een blad zetten: vier maten per regel, zoals een akkoordenschema.
// Een nummer zonder liedtekst hoort dit te laten zien - geen lap uitleg.
function akkoordBlad(lied, perMaat) {
  const maten = (Array.isArray(perMaat) ? perMaat : []).map(m => String(m || '').trim());
  const titel = String((lied && lied.titel) || 'Zonder titel').replace(/[\r\n{}]/g, ' ').trim();
  const uit = ['{title: ' + titel + '}'];
  if (lied && lied.toonsoort) uit.push('{key: ' + lied.toonsoort + '}');
  const tempo = parseInt((lied && lied.tempo) || 0, 10);
  if (tempo) uit.push('{tempo: ' + tempo + '}');
  uit.push('');
  if (maten.filter(Boolean).length) {
    uit.push('{comment: Akkoorden uit de opname - pas ze gerust aan waar het beter klinkt.}');
    uit.push('');
    for (let i = 0; i < maten.length; i += 4) {
      let regel = '';
      for (const maat of maten.slice(i, i + 4)) {
        if (!maat) continue;
        for (const akkoord of maat.split(/\s+/).filter(Boolean)) regel += '|[' + akkoord + ']   ';
        regel += ' ';
      }
      uit.push(regel.trim());
    }
  } else {
    uit.push('{comment: De akkoorden konden niet uit deze opname worden gehaald.}');
  }
  return uit.join('\n') + '\n';
}

// De melding vervangen, met de kop ({title: ...}) erboven intact.
function vervangOphaalTekst(chordpro, metAkkoorden) {
  const regels = String(chordpro || '').split('\n');
  const kop = [];
  while (regels.length && /^\s*\{/.test(regels[0])) kop.push(regels.shift());
  return kop.join('\n') + '\n\n' + ophaalVervolg(metAkkoorden);
}

function maakLiedjeVanDownload(bestand, titel, url) {
  const schoon = (waarde) => String(waarde || '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
  const uitBestand = path.basename(bestand, path.extname(bestand)).replace(/_+/g, ' ');
  const naam = (schoon(titel) || schoon(uitBestand) || 'Gedownload').slice(0, 160);
  const videoId = youtube.videoId(url || '');
  const tekst = '{title: ' + naam + '}\n' +
    '\nDit liedje is opgehaald uit een link. De bladmuziek staat er nog niet in, maar de muziek\n' +
    'wel: druk in het speelscherm op Meespelen met de muziek om hem te horen. Akkoorden heeft dit\n' +
    'liedje niet, dus er loopt niets mee \u2014 speel op gehoor mee, of zet er zelf akkoorden bij.';
  const gegevens = normaliseerLiedje({
    titel: naam, artiest: 'Gedownload', taal: 'nl', genre: 'Gedownload',
    youtube: videoId || '', chordpro: tekst
  });
  const nu = new Date().toISOString();
  // gedownload = 1: dit liedje komt uit een link, zodat de beheerder ze later in één keer kan opruimen.
  const info = db.prepare(`INSERT INTO liedjes (titel, artiest, taal, genre, moeilijkheid, toonsoort, tempo, strum, bron, youtube, notitie, chordpro, aangemaakt, gedownload)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`).run(
    gegevens.titel, gegevens.artiest, gegevens.taal, gegevens.genre, gegevens.moeilijkheid,
    gegevens.toonsoort, gegevens.tempo, gegevens.strum, gegevens.bron, gegevens.youtube,
    gegevens.notitie, gegevens.chordpro, nu);
  const nieuwId = EIGEN_START + Number(info.lastInsertRowid);
  zetLiedjeMuziek(nieuwId, bestand, path.basename(bestand));
  if (videoId) zetLiedjeVideo(nieuwId, videoId);
  // Meteen kijken of dit liedje al in de eigen bibliotheek staat (dan komt er echte bladmuziek bij).
  zoekBladmuziekInBibliotheek(nieuwId);
  return nieuwId;
}

// ---- Bladmuziek bij een liedje: je eigen blad (foto of PDF) -------------------------------
// De verzameling zelf bevat alleen liedjes waarvan de akkoorden uit publiek domein komen. Voor een
// liedje waarvoor je zelf de bladmuziek hebt (gekocht, gekregen, of zelf uitgeschreven) kun je hier
// je eigen blad bij het liedje zetten. Dat blijft in jouw eigen app: er gaat niets naar buiten en
// er wordt niets van een website overgenomen.
const BLADM_DIR = path.join(MEDIA_DIR, 'bladmuziek');
const BLADM_SOORTEN = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'application/pdf': '.pdf'
};

function bladmuziekTabel() {
  db.exec('CREATE TABLE IF NOT EXISTS liedje_bladmuziek (liedje_id INTEGER PRIMARY KEY, bestand TEXT NOT NULL, ' +
    "soort TEXT NOT NULL DEFAULT '', titel TEXT NOT NULL DEFAULT '', wanneer TEXT NOT NULL DEFAULT '')");
}

function bladmuziekVanLiedje(liedjeId) {
  try {
    bladmuziekTabel();
    const rij = db.prepare('SELECT bestand, soort, titel, wanneer FROM liedje_bladmuziek WHERE liedje_id = ?')
      .get(Number(liedjeId) || 0);
    if (!rij || !rij.bestand) return null;
    let bestaat = false;
    try { bestaat = fs.statSync(path.join(BLADM_DIR, String(rij.bestand))).isFile(); } catch (e) { bestaat = false; }
    return {
      bestand: String(rij.bestand), soort: String(rij.soort || ''), titel: String(rij.titel || ''),
      wanneer: String(rij.wanneer || ''), bestaat,
      isPdf: String(rij.soort || '') === 'application/pdf',
      url: '/api/liedjes/' + Number(liedjeId) + '/eigen-blad'
    };
  } catch (e) { return null; }
}

// Van een meegeleverd liedje een eigen kopie maken. Met `vervang` kunnen meteen andere gegevens
// meegegeven worden (dat gebruikt het aanpassen van een liedje).
function maakEigenKopie(bronLied, vervang) {
  const v = vervang || {};
  const gegevens = normaliseerLiedje({
    titel: v.titel || `${bronLied.titel} (eigen kopie)`,
    artiest: v.artiest !== undefined ? v.artiest : bronLied.artiest,
    taal: v.taal || bronLied.taal,
    genre: v.genre || 'Eigen',
    moeilijkheid: v.moeilijkheid || bronLied.moeilijkheid,
    toonsoort: v.toonsoort !== undefined ? v.toonsoort : bronLied.toonsoort,
    tempo: v.tempo || bronLied.tempo,
    strum: v.strum !== undefined ? v.strum : bronLied.strum,
    bron: bronLied.bron,
    youtube: v.youtube !== undefined ? v.youtube : bronLied.youtube,
    chordpro: bronLied.chordpro
  });
  const info = db.prepare(`INSERT INTO liedjes (titel, artiest, taal, genre, moeilijkheid, toonsoort, tempo, maatsoort, strum, bron, youtube, notitie, chordpro, aangemaakt)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    gegevens.titel, gegevens.artiest, gegevens.taal, gegevens.genre, gegevens.moeilijkheid,
    gegevens.toonsoort, gegevens.tempo,
    Math.max(2, Math.min(12, parseInt(v.maatsoort, 10) || bronLied.maatsoort || 4)), gegevens.strum, gegevens.bron,
    gegevens.youtube, v.notitie || gegevens.notitie || '', gegevens.chordpro, new Date().toISOString());
  const nieuwId = EIGEN_START + Number(info.lastInsertRowid);
  // Muziek en video gaan mee naar de kopie, zodat je hem meteen kunt spelen.
  const muziek = muziekVanLiedje(bronLied.id);
  if (muziek && muziek.bestaat) zetLiedjeMuziek(nieuwId, muziek.pad, muziek.titel || '');
  const video = videoVanLiedje(bronLied.id);
  if (video && video.videoId) zetLiedjeVideo(nieuwId, video.videoId);
  return nieuwId;
}

// ---- Opruimen (beheerder) ----------------------------------------------------------------
// Eerst kijken wat er op te ruimen valt, dan pas opruimen. Niets wordt weggehaald wat niet in dat
// overzicht staat, en de meegeleverde verzameling blijft altijd ongemoeid.
const OPRUIM_SOORTEN = ['dubbelen', 'leeg', 'zonderMuziek', 'gedownload', 'wees', 'backups', 'sessies', 'verborgen'];

function isBestand(pad) {
  try { return fs.statSync(pad).isFile(); } catch (e) { return false; }
}

function isMap(pad) {
  try { return fs.statSync(pad).isDirectory(); } catch (e) { return false; }
}

function ophaalMappenLijst() {
  const uit = [];
  const voegToe = (m) => { const t = String(m || '').trim(); if (t && uit.indexOf(t) === -1) uit.push(t); };
  try {
    const d = downloadMappen();
    if (typeof d === 'string') voegToe(d);
    else if (d) { voegToe(d.map); voegToe(d.terugval); voegToe(d.gevraagd); }
  } catch (e) { /* geen downloadmap: dan slaan we het opruimen van losse bestanden over */ }
  try { voegToe(ophaalMap()); } catch (e) { /* niets */ }
  voegToe(NOOD_DIR);
  voegToe(MEDIA_DIR);
  return uit.filter(isMap);
}

// --- Bladmuziek uit de muziek halen voor alle liedjes tegelijk ------------------------------
// Een opgehaald nummer heeft de muziek er vaak wel bij, maar nog geen akkoorden. Eén liedje kan de
// beheerder met de hand uit de muziek laten halen; deze ronde doet hetzelfde voor alle liedjes die
// muziek hebben en nog geen akkoorden, met een teller zodat je ziet hoever het is.
const OPNAME_RONDE = {
  loopt: false, totaal: 0, gedaan: 0, gelukt: 0, mislukt: 0,
  nu: '', gestart: '', klaar: false, laatsteFout: ''
};

function heeftAkkoordenInTekst(chordpro) {
  return /\[[A-G][#b]?[^\]]*\]/.test(String(chordpro || ''));
}

// Welke eigen liedjes hebben muziek maar nog geen akkoorden? Liedjes waar de akkoorden al in de
// tekst staan (zelf ingevoerd) blijven ongemoeid: die zijn al klaar.
function opnameKandidaten() {
  const rijen = db.prepare('SELECT id, titel, artiest, chordpro, akkoorden_per_maat FROM liedjes ORDER BY id').all();
  const uit = [];
  for (const rij of rijen) {
    if (heeftAkkoordenInTekst(rij.chordpro)) continue;
    const perMaat = String(rij.akkoorden_per_maat || '').trim();
    if (perMaat && perMaat !== '[]' && perMaat !== 'null') continue;
    const muziek = muziekVanEigenLiedje(rij.id);
    if (!muziek || !muziek.bestaat) continue;
    uit.push({
      id: EIGEN_START + Number(rij.id), titel: String(rij.titel || ''),
      artiest: String(rij.artiest || ''), pad: muziek.pad
    });
  }
  return uit;
}

// De akkoorden uit de analyse vastleggen. Geeft terug wat er gebeurd is, zodat de app het eerlijk
// kan vertellen: de akkoorden, of de reden waarom het niets werd (dan blijft het voorstel staan).
function zetOpnameAkkoorden(lied, uitslag) {
  const schoon = (uitslag.akkoordenPerMaat || []).filter(Boolean);
  if (!schoon.length) {
    console.log('geen akkoorden uit de muziek bij liedje ' + lied.id + ': geen enkele maat kwam uit (' +
      (uitslag.aantalMaten || 0) + ' maten, zekerheid ' + (uitslag.gemiddeldeZekerheid || 0) + ')');
    return { akkoorden: [], reden: 'leeg', zekerheid: 0, maten: uitslag.aantalMaten || 0 };
  }
  if (uitslag.bruikbaar === false) {
    console.log('geen akkoorden uit de muziek bij liedje ' + lied.id + ': onduidelijk (zekerheid ' +
      (uitslag.gemiddeldeZekerheid || 0) + ', ' + (uitslag.aantalVerschillende || 0) + ' verschillende, ' +
      (uitslag.aandeelMeest || 0) + ' aandeel meest)');
    // Eén enkel akkoord voor de hele opname, of te weinig zekerheid: dan zeggen we dat liever dan
    // dat we een schema opleveren dat nergens op slaat. Het voorstel blijft dan staan.
    return {
      akkoorden: [], reden: 'onduidelijk',
      zekerheid: uitslag.gemiddeldeZekerheid || 0,
      gevonden: schoon.length
    };
  }
  if (!heeftEigenTekst(lied.chordpro)) {
    // Er is geen liedtekst: dan hoort er een akkoordblad te staan in plaats van een uitleg. Welke
    // melding er ook stond (van het ophalen of van een eerdere versie), die gaat er nu uit.
    db.prepare('UPDATE liedjes SET chordpro = ? WHERE id = ?').run(
      akkoordBlad({ titel: lied.titel, toonsoort: uitslag.toonsoort || lied.toonsoort, tempo: lied.tempo },
        uitslag.akkoordenPerMaat),
      Number(lied.id) - EIGEN_START);
  }
  db.prepare('UPDATE liedjes SET akkoorden_per_maat = ?, toonsoort = ?, tempo = ?, maatsoort = ? WHERE id = ?')
    .run(JSON.stringify(uitslag.akkoordenPerMaat), uitslag.toonsoort || lied.toonsoort || '',
      Math.max(40, Math.min(200, parseInt(uitslag.tempo, 10) || lied.tempo || 84)),
      Math.max(2, Math.min(12, parseInt(uitslag.maatsoort, 10) || lied.maatsoort || 4)),
      Number(lied.id) - EIGEN_START);
  FILTERS.versie = (FILTERS.versie || 0) + 1;
  return {
    akkoorden: schoon,
    zekerheid: uitslag.gemiddeldeZekerheid || 0,
    toonsoort: uitslag.toonsoort || '',
    tempo: uitslag.tempo || 0,
    maatsoort: uitslag.maatsoort || 4,
    aantalVerschillende: uitslag.aantalVerschillende || 0
  };
}

// De ronde: één liedje per keer, met een kleine pauze ertussen, zodat de app bruikbaar blijft.
function startOpnameRonde() {
  if (OPNAME_RONDE.loopt) return OPNAME_RONDE;
  const kandidaten = opnameKandidaten();
  Object.assign(OPNAME_RONDE, {
    loopt: kandidaten.length > 0, totaal: kandidaten.length, gedaan: 0, gelukt: 0, mislukt: 0,
    nu: '', gestart: new Date().toISOString(), klaar: kandidaten.length === 0, laatsteFout: ''
  });
  if (!kandidaten.length) return OPNAME_RONDE;
  let i = 0;
  const volgende = () => {
    if (i >= kandidaten.length) {
      OPNAME_RONDE.loopt = false; OPNAME_RONDE.nu = ''; OPNAME_RONDE.klaar = true;
      console.log('bladmuziek uit de muziek: ' + OPNAME_RONDE.gelukt + ' van ' + OPNAME_RONDE.totaal + ' gelukt' +
        (OPNAME_RONDE.laatsteFout ? ' (laatste fout: ' + OPNAME_RONDE.laatsteFout + ')' : ''));
      return;
    }
    const kand = kandidaten[i++];
    OPNAME_RONDE.nu = kand.titel;
    const lied = vindLiedje(kand.id) || { id: kand.id };
    analyseerUploadAsync(kand.pad, {}).then((uitslag) => {
      if (zetOpnameAkkoorden(lied, uitslag).akkoorden.length > 0) OPNAME_RONDE.gelukt += 1;
      else OPNAME_RONDE.mislukt += 1;
    }).catch((e) => {
      OPNAME_RONDE.laatsteFout = kand.titel + ': ' + e.message;
      OPNAME_RONDE.mislukt += 1;
    }).then(() => {
      OPNAME_RONDE.gedaan += 1;
      setTimeout(volgende, 40);
    });
  };
  setTimeout(volgende, 20);
  return OPNAME_RONDE;
}

// --- De app vult het zelf aan, zonder dat je ergens op hoeft te klikken -----------------------
// Op de achtergrond pakt hij één liedje per keer: kijken wat er nog geen akkoorden heeft, en daar de
// akkoorden uit de muziek halen. Wat niet lukt wordt overgeslagen en niet eindeloos opnieuw geprobeerd.
const OPNAME_AUTO = {
  aan: leesInstelling('opname_auto', 'aan') !== 'uit' && process.env.OPNAME_AUTO_UIT !== '1',
  loopt: false, geprobeerd: 0, gelukt: 0, laatste: '', laatsteReden: '',
  mislukt: [], wachtrij: [], laatsteScan: 0,
  perStart: Math.max(1, parseInt(process.env.OPNAME_AUTO_MAX || '150', 10) || 150),
  wachttijd: Math.max(200, parseInt(process.env.OPNAME_AUTO_MS || '15000', 10) || 15000)
};

// De kandidaten uitzoeken kost even (het kijkt van elk liedje of het bestand er nog is), dus dat doen
// we niet bij elk liedje opnieuw: één keer, en daarna alleen als de wachtrij leeg is.
function opnameWachtrij() {
  const nu = Date.now();
  if (!OPNAME_AUTO.wachtrij.length || nu - OPNAME_AUTO.laatsteScan > 600000) {
    OPNAME_AUTO.wachtrij = opnameKandidaten();
    OPNAME_AUTO.laatsteScan = nu;
  }
  return OPNAME_AUTO.wachtrij.filter((k) => OPNAME_AUTO.mislukt.indexOf(k.id) === -1);
}

function opnameAutoStap() {
  if (!OPNAME_AUTO.aan || OPNAME_AUTO.loopt || OPNAME_RONDE.loopt) return;
  if (OPNAME_AUTO.geprobeerd >= OPNAME_AUTO.perStart) return;
  let kandidaten = [];
  try { kandidaten = opnameWachtrij(); } catch (e) { OPNAME_AUTO.laatsteReden = e.message; return; }
  if (!kandidaten.length) { OPNAME_AUTO.laatste = ''; return; }
  const kand = kandidaten[0];
  OPNAME_AUTO.loopt = true;
  OPNAME_AUTO.laatste = kand.titel;
  const lied = vindLiedje(kand.id) || { id: kand.id };
  analyseerUploadAsync(kand.pad, {}).then((uitslag) => {
    const uitkomst = zetOpnameAkkoorden(lied, uitslag);
    OPNAME_AUTO.geprobeerd += 1;
    if (uitkomst.akkoorden.length) {
      OPNAME_AUTO.gelukt += 1;
      OPNAME_AUTO.laatsteReden = '';
    } else {
      OPNAME_AUTO.mislukt.push(kand.id);
      OPNAME_AUTO.laatsteReden = uitkomst.reden === 'onduidelijk'
        ? 'geen duidelijke akkoordwisselingen te vinden'
        : 'geen akkoorden herkend';
    }
  }).catch((e) => {
    OPNAME_AUTO.geprobeerd += 1;
    OPNAME_AUTO.mislukt.push(kand.id);
    OPNAME_AUTO.laatsteReden = String((e && e.message) || e).slice(0, 200);
  }).then(() => {
    OPNAME_AUTO.wachtrij = OPNAME_AUTO.wachtrij.filter((k) => k.id !== kand.id);
    OPNAME_AUTO.loopt = false;
  });
}

let opnameAutoKlok = null;
function startOpnameAuto() {
  if (opnameAutoKlok || !OPNAME_AUTO.aan) return;
  opnameAutoKlok = setInterval(opnameAutoStap, OPNAME_AUTO.wachttijd);
  // De klok houdt het programma niet zelf levend: zo stopt de app netjes als hij afgesloten wordt.
  if (opnameAutoKlok.unref) opnameAutoKlok.unref();
  const eerste = setTimeout(opnameAutoStap, Math.min(OPNAME_AUTO.wachttijd, 5000));
  if (eerste.unref) eerste.unref();
}
function stopOpnameAuto() {
  if (opnameAutoKlok) { clearInterval(opnameAutoKlok); opnameAutoKlok = null; }
}

// Staat ffmpeg (of een ander programma) op deze machine? De app zegt het liever dan dat hij zwijgt.
let gereedschapGeheugen = { wanneer: 0, uit: {} };
function heeftGereedschap(programma) {
  const nu = Date.now();
  if (nu - gereedschapGeheugen.wanneer < 60000 && programma in gereedschapGeheugen.uit) {
    return gereedschapGeheugen.uit[programma];
  }
  let gevonden = false;
  for (const vlag of ['-version', '--version']) {
    try {
      if (spawnSync(programma, [vlag], { timeout: 5000, stdio: 'ignore' }).status === 0) { gevonden = true; break; }
    } catch (e) { /* niet gevonden */ }
  }
  gereedschapGeheugen.uit[programma] = gevonden;
  gereedschapGeheugen.wanneer = nu;
  return gevonden;
}

function eigenRijen() {
  return db.prepare('SELECT id, titel, artiest, taal, chordpro FROM liedjes').all().map(r => ({
    id: EIGEN_START + Number(r.id),
    titel: String(r.titel || ''),
    artiest: String(r.artiest || ''),
    taal: String(r.taal || 'nl'),
    chordpro: String(r.chordpro || '')
  }));
}

// Alle bestanden die ergens bij horen (muziek bij een liedje, of wat er ooit is ingelezen).
function gebruikteBestandsnamen() {
  const namen = new Set();
  const voegToe = (pad) => {
    const t = String(pad || '').trim();
    if (!t) return;
    namen.add(path.basename(t).toLowerCase());
  };
  for (const r of db.prepare('SELECT pad FROM liedje_muziek').all()) voegToe(r.pad);
  for (const r of db.prepare('SELECT pad FROM imports').all()) voegToe(r.pad);
  for (const r of db.prepare('SELECT audio_bestand FROM liedjes').all()) voegToe(r.audio_bestand);
  return namen;
}

function loopBestanden(map, diep, uit) {
  let inhoud;
  try { inhoud = fs.readdirSync(map, { withFileTypes: true }); } catch (e) { return; }
  for (const ding of inhoud) {
    const pad = path.join(map, ding.name);
    if (ding.isDirectory()) {
      if (diep > 0) loopBestanden(pad, diep - 1, uit);
    } else if (ding.isFile()) {
      let grootte = 0;
      try { grootte = fs.statSync(pad).size; } catch (e) { grootte = 0; }
      uit.push({ pad, naam: ding.name.toLowerCase(), grootte });
    }
  }
}

// Een titel op een vaste manier opschrijven, zodat 'Smoorverliefd' en 'smoorverliefd ' bij elkaar
// horen: accenten eraf, kleine letters, leestekens weg, dubbele spaties weg.
function normaliseerTitel(titel) {
  return String(titel || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Dubbele nummers bekijken: alle liedjes met dezelfde titel, uit de hele verzameling (wat er al in zat
// én je eigen liedjes). Er wordt hier niets weggehaald — de beheerder kijkt ernaar en beslist zelf.
// Titels die niets zeggen ('(untitled)', 'zonder titel') horen niet in het overzicht: die liedjes
// heten allemaal hetzelfde zonder dat ze iets met elkaar te maken hebben.
const GEEN_TITEL = ['untitled', 'zonder titel', 'naamloos', 'onbekend', 'geen titel'];

function dubbeleNummers() {
  const metMuziek = new Set(db.prepare('SELECT liedje_id FROM liedje_muziek').all().map(r => Number(r.liedje_id)));
  const groepen = new Map();
  const doen = (l, isEigen) => {
    const sleutel = normaliseerTitel(l.titel);
    if (!sleutel || GEEN_TITEL.indexOf(sleutel) !== -1) return;
    if (!groepen.has(sleutel)) groepen.set(sleutel, []);
    // Rijen met muziek kunnen onder het grote nummer van een eigen liedje staan.
    const muziek = isEigen
      ? metMuziek.has(Number(l.id)) || metMuziek.has(Number(l.id) - EIGEN_START) || !!l.heeftMuziek
      : metMuziek.has(Number(l.id)) || !!l.heeftMuziek;
    groepen.get(sleutel).push({
      id: l.id,
      titel: String(l.titel || ''),
      artiest: String(l.artiest || ''),
      eigen: !!isEigen,
      akkoorden: heeftAkkoordenInTekst(l.chordpro || ''),
      muziek: !!muziek,
      bron: isEigen ? 'eigen' : 'verzameling'
    });
  };
  try { for (const l of bron.alle()) doen(l, false); } catch (e) { /* geen verzameling: dan alleen eigen */ }
  for (const l of eigenRijen()) doen(l, true);

  const uit = [];
  groepen.forEach((liedjes, sleutel) => {
    if (liedjes.length < 2) return;
    uit.push({
      sleutel,
      titel: liedjes[0].titel,
      aantal: liedjes.length,
      liedjes: liedjes.slice(0, 12),
      meer: Math.max(0, liedjes.length - 12)
    });
  });
  uit.sort((a, b) => (b.aantal - a.aantal) || String(a.titel).localeCompare(String(b.titel), 'nl'));
  return {
    groepen: uit.slice(0, 300),
    groepenTotaal: uit.length,
    liedjesTotaal: uit.reduce((n, g) => n + g.aantal, 0)
  };
}

function scanOpruimen() {
  const uit = {
    dubbelen: [], leeg: [], zonderMuziek: [], verborgen: [],
    gedownload: [],
    wees: { aantal: 0, bytes: 0, voorbeelden: [] },
    backups: { aantal: 0, bytes: 0, namen: [] },
    sessies: { aantal: 0 },
    verzameling: { aantal: eigenRijen().length, meegeleverd: bron.alle().length }
  };
  const eigen = uit.verzameling.eigen = eigenRijen();

  // 1. Dubbelen: eigen liedjes met dezelfde titel en (vrijwel) dezelfde artiest. Van elk stel blijft
  //    het liedje met de meeste inhoud staan: eerst een liedje met akkoorden, dan met muziek, dan het
  //    oudste. Een lege artiest telt bij elke artiest van dezelfde titel.
  const rijenMuziek = new Set(db.prepare('SELECT liedje_id FROM liedje_muziek').all().map(r => Number(r.liedje_id)));
  const waarde = (l) => {
    let punt = 0;
    if (/\[[A-G][#b]?[^\]]*\]/.test(l.chordpro)) punt += 2;
    if (rijenMuziek.has(l.id)) punt += 1;
    return punt;
  };
  const perTitel = new Map();
  for (const l of eigen) {
    const sleutel = l.titel.toLowerCase().replace(/\s+/g, ' ').trim() || ('zonder titel ' + l.id);
    if (!perTitel.has(sleutel)) perTitel.set(sleutel, []);
    perTitel.get(sleutel).push(l);
  }
  const alWeg = new Set();
  perTitel.forEach((groep) => {
    if (groep.length < 2) return;
    groep.sort((a, b) => (waarde(b) - waarde(a)) || (a.id - b.id));
    const hou = groep[0];
    const weg = groep.slice(1).filter(l => {
      // Alleen echt dubbel: dezelfde artiest, of een van de twee heeft geen artiest.
      return l.artiest.toLowerCase().trim() === hou.artiest.toLowerCase().trim() || !l.artiest.trim() || !hou.artiest.trim();
    }).map(l => l.id).filter(id => !alWeg.has(id));
    if (!weg.length) return;
    for (const id of weg) alWeg.add(id);
    uit.dubbelen.push({ bewaren: hou.id, titel: hou.titel, artiest: hou.artiest, weg });
  });

  // 2. Lege eigen liedjes: geen akkoorden en vrijwel geen tekst (de aanwijzingen tussen { } en de
  //    akkoorden tussen [ ] tellen niet mee).
  for (const l of eigen) {
    const heeftAkkoord = /\[[A-G][#b]?[^\]]*\]/.test(l.chordpro);
    const tekst = l.chordpro.replace(/\[[^\]]*\]/g, ' ').replace(/\{[^}]*\}/g, ' ').replace(/\s+/g, ' ').trim();
    if (!heeftAkkoord && tekst.length < 12) uit.leeg.push({ id: l.id, titel: l.titel, artiest: l.artiest });
  }

  // 3. Muziek waarvan het bestand weg is (bijvoorbeeld omdat de NAS-map er niet meer is).
  for (const r of db.prepare('SELECT liedje_id, pad, titel FROM liedje_muziek').all()) {
    const pad = String(r.pad || '');
    if (!pad || isBestand(pad)) continue;
    const lied = vindLiedje(Number(r.liedje_id));
    uit.zonderMuziek.push({
      id: Number(r.liedje_id),
      titel: lied ? lied.titel : String(r.titel || ''),
      pad
    });
  }

  // 4. Liedjes die verborgen staan.
  for (const r of db.prepare('SELECT liedje_id, sinds FROM verborgen_liedjes').all()) {
    const lied = vindLiedje(Number(r.liedje_id));
    if (lied) uit.verborgen.push({ id: Number(r.liedje_id), titel: lied.titel, artiest: lied.artiest || '', sinds: String(r.sinds || '') });
  }

  // 4b. Gedownloade nummers: alles wat via de downloadfunctie binnenkwam. De beheerder kan ze in één
  //     keer weghalen; het muziekbestand gaat dan mee (dat doet verwijderEigenLiedje). De meegeleverde
  //     verzameling staat hier nooit in: alleen je eigen liedjes met de vlag.
  for (const r of db.prepare('SELECT id, titel, artiest FROM liedjes WHERE gedownload = 1 ORDER BY id').all()) {
    const id = EIGEN_START + Number(r.id);
    const muziek = muziekVanEigenLiedje(Number(r.id));
    uit.gedownload.push({
      id: id,
      titel: String(r.titel || ''),
      artiest: String(r.artiest || ''),
      pad: muziek ? muziek.pad : '',
      bestaat: !!(muziek && muziek.bestaat)
    });
  }

  // 5. Bestanden in de muziekmappen die bij geen enkel liedje horen.
  const gebruikt = gebruikteBestandsnamen();
  const gezien = new Set();
  const muziekSoorten = ['.mp3', '.m4a', '.wav', '.ogg', '.opus', '.flac', '.mp4', '.webm'];
  for (const map of ophaalMappenLijst()) {
    const bestanden = [];
    loopBestanden(map, 2, bestanden);
    for (const b of bestanden) {
      if (gezien.has(b.pad)) continue;
      gezien.add(b.pad);
      if (muziekSoorten.indexOf(path.extname(b.naam)) === -1) continue;
      if (gebruikt.has(b.naam)) continue;
      uit.wees.aantal++;
      uit.wees.bytes += b.grootte;
      if (uit.wees.voorbeelden.length < 8) uit.wees.voorbeelden.push(b.pad);
    }
  }

  // 6. Oude back-ups (de nieuwste vijf blijven staan).
  try {
    const namen = backupBestanden(BACKUP.map).map(b => b.naam);
    const teWeg = backup.teVerwijderen(namen, BACKUP.bewaren);
    uit.backups.aantal = teWeg.length;
    uit.backups.namen = teWeg;
    uit.backups.map = BACKUP.map || '';
    uit.backups.bewaren = BACKUP.bewaren;
    for (const naam of teWeg) {
      const pad = path.join(BACKUP.map, naam);
      if (isBestand(pad)) { try { uit.backups.bytes += fs.statSync(pad).size; } catch (e) { /* niets */ } }
    }
  } catch (e) { /* geen back-upmap: niets op te ruimen */ }

  // 7. Verlopen beheerderssessies.
  try {
    const nu = Date.now();
    uit.sessies.aantal = db.prepare('SELECT COUNT(*) AS n FROM sessies WHERE tot < ?').get(nu).n;
  } catch (e) { uit.sessies.aantal = 0; }

  return uit;
}

function voerOpruimenUit(wat) {
  const lijst = Array.isArray(wat) ? wat.filter(w => OPRUIM_SOORTEN.indexOf(w) !== -1) : [];
  const gedaan = {};
  const scan = scanOpruimen();

  if (lijst.indexOf('dubbelen') !== -1) {
    let n = 0;
    for (const groep of scan.dubbelen) {
      for (const id of groep.weg) { verwijderEigenLiedje(id); n++; }
    }
    gedaan.dubbelen = n;
  }

  if (lijst.indexOf('leeg') !== -1) {
    for (const l of scan.leeg) verwijderEigenLiedje(l.id);
    gedaan.leeg = scan.leeg.length;
  }

  if (lijst.indexOf('zonderMuziek') !== -1) {
    for (const l of scan.zonderMuziek) wisLiedjeMuziek(l.id);
    gedaan.zonderMuziek = scan.zonderMuziek.length;
  }

  // Alle gedownloade nummers in één keer weg: het liedje én het muziekbestand dat erbij hoort
  // (dat bestand wordt alleen weggehaald als het veilig in de muziek- of downloadmap staat).
  if (lijst.indexOf('gedownload') !== -1) {
    let n = 0;
    for (const l of scan.gedownload) {
      if (verwijderEigenLiedje(l.id)) n++;
    }
    gedaan.gedownload = n;
  }

  if (lijst.indexOf('wees') !== -1) {
    let n = 0;
    for (const pad of scan.wees.voorbeelden.concat([])) { /* niets: hieronder de volledige ronde */ }
    const gebruikt = gebruikteBestandsnamen();
    for (const map of ophaalMappenLijst()) {
      const bestanden = [];
      loopBestanden(map, 2, bestanden);
      for (const b of bestanden) {
        if (gebruikt.has(b.naam)) continue;
        if (['.mp3', '.m4a', '.wav', '.ogg', '.opus', '.flac', '.mp4', '.webm'].indexOf(path.extname(b.naam)) === -1) continue;
        if (!isBestand(b.pad)) continue;
        try { fs.unlinkSync(b.pad); n++; } catch (e) { /* niet gelukt: laten staan */ }
      }
    }
    gedaan.wees = n;
  }

  if (lijst.indexOf('backups') !== -1) {
    let n = 0;
    for (const naam of scan.backups.namen) {
      const pad = path.join(BACKUP.map, naam);
      if (!isBestand(pad)) continue;
      try { fs.unlinkSync(pad); n++; } catch (e) { /* niet gelukt: laten staan */ }
    }
    gedaan.backups = n;
  }

  if (lijst.indexOf('sessies') !== -1) {
    const voor = Date.now();
    db.prepare('DELETE FROM sessies WHERE tot < ?').run(voor);
    gedaan.sessies = scan.sessies.aantal;
  }

  if (lijst.indexOf('verborgen') !== -1) {
    const n = scan.verborgen.length;
    db.prepare('DELETE FROM verborgen_liedjes').run();
    laadFilters();
    gedaan.verborgen = n;
  }

  const stukjes = [];
  const namen = {
    dubbelen: ['dubbel liedje', 'dubbele liedjes'],
    leeg: ['leeg liedje', 'lege liedjes'],
    zonderMuziek: ['verwijzing naar muziek die er niet meer is', 'verwijzingen naar muziek die er niet meer is'],
    gedownload: ['gedownload nummer', 'gedownloade nummers'],
    wees: ['los muziekbestand', 'losse muziekbestanden'],
    backups: ['oude back-up', 'oude back-ups'],
    sessies: ['verlopen sessie', 'verlopen sessies'],
    verborgen: ['liedje weer zichtbaar gemaakt', 'liedjes weer zichtbaar gemaakt']
  };
  for (const soort of OPRUIM_SOORTEN) {
    const aantal = gedaan[soort];
    if (aantal === undefined || aantal === 0) continue;
    stukjes.push(aantal + ' ' + (aantal === 1 ? namen[soort][0] : namen[soort][1]));
  }
  return {
    ok: true, gedaan,
    bericht: stukjes.length ? 'Opgeruimd: ' + stukjes.join(', ') + '.' : 'Er viel niets op te ruimen.'
  };
}

// Bladmuziek zoeken bij een opgehaald nummer: staat het liedje al in de eigen bibliotheek (zelfde
// titel)? Dan nemen we die bladmuziek over — de woorden én de akkoorden. Zo krijgt een opgehaald
// volkswijsje meteen een echte akkoordenschema in plaats van een voorstel. Dit is een gewone
// zoekopdracht in de eigen gegevens, dus het kan meteen na het ophalen.
function schoonTitel(waarde) {
  return String(waarde || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Een liedje uit de eigen bibliotheek op precies dezelfde titel. De tabel wordt één keer opgebouwd
// (achtduizend titels) en daarna hergebruikt.
let titelTabel = null;
function liedjeOpTitel(titel) {
  const sleutel = schoonTitel(titel);
  if (!sleutel) return null;
  if (!titelTabel) {
    titelTabel = new Map();
    for (const l of bron.alle()) {
      const k = schoonTitel(l && l.titel);
      if (k && !titelTabel.has(k)) titelTabel.set(k, l);
    }
  }
  const gevonden = titelTabel.get(sleutel);
  if (!gevonden) return null;
  return /\[[A-G][#b]?/.test(gevonden.chordpro || '') ? gevonden : null;
}

function zoekBladmuziekInBibliotheek(liedjeId) {
  try {
    const rijId = Number(liedjeId) - EIGEN_START;
    const rij = db.prepare('SELECT id, titel, chordpro FROM liedjes WHERE id = ?').get(rijId);
    if (!rij || !rij.titel) return false;
    // Alleen een liedje met precies dezelfde titel én echte akkoorden in de tekst telt.
    const gelijk = liedjeOpTitel(rij.titel);
    if (!gelijk) return false;
    db.prepare('UPDATE liedjes SET chordpro = ?, toonsoort = ?, tempo = ?, bron = ? WHERE id = ?')
      .run(gelijk.chordpro, gelijk.toonsoort || '', gelijk.tempo || 0,
        (gelijk.bron || 'Eigen invoer') + ' (uit je bibliotheek)', rijId);
    console.log('bladmuziek uit de eigen bibliotheek bij liedje ' + liedjeId + ': ' + gelijk.titel);
    return true;
  } catch (e) {
    console.log('bladmuziek zoeken in de bibliotheek mislukte bij liedje ' + liedjeId + ':', e.message);
    return false;
  }
}

// Waken over een download die nieuwe muziek wordt: zodra het bestand er is, komt er een liedje bij.
function bewaakNieuweMuziek(titel, url) {
  if (ophaalWacht) clearInterval(ophaalWacht);
  ophaalWacht = setInterval(() => {
    const stand = OPHAAL.standVan();
    if (stand.status === 'bezig') return;
    clearInterval(ophaalWacht);
    ophaalWacht = null;
    if (stand.status !== 'klaar' || !stand.bestand) return;
    try {
      if (!muziekbestand.veilig(stand.bestand, downloadMappen())) {
        console.log('opgehaald bestand valt buiten de downloadmap; ik maak er geen liedje van:', stand.bestand);
        return;
      }
      const mappen = leesMappen();
      if (!mappen.includes(ophaalMap())) zetMappen(mappen.concat([ophaalMap()]));
      ophaalNieuweLiedje = maakLiedjeVanDownload(stand.bestand, titel, url);
      console.log('opgehaald als nieuw liedje ' + ophaalNieuweLiedje + ': ' + path.basename(stand.bestand));
      zoekBladmuziekInBibliotheek(ophaalNieuweLiedje);
    } catch (fout) {
      ophaalNieuweFout = 'Van het opgehaalde bestand kon ik geen liedje maken: ' + fout.message;
      console.log('van het opgehaalde bestand een liedje maken mislukte:', fout.message);
    }
  }, 700);
}

// De titel van een opgehaald bestand netjes maken: "03 - Mijn liedje.mp3" wordt "Mijn liedje".
function titelVanBestand(bestand) {
  return path.basename(bestand, path.extname(bestand))
    .replace(/^\s*\d+\s*[-.]\s*/, '')
    .replace(/_+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Waken over een reeks: elk bestand dat klaar is wordt meteen een eigen liedje, zodat je ze één voor
// één ziet verschijnen in plaats van pas aan het eind.
function bewaakReeks() {
  if (ophaalWacht) clearInterval(ophaalWacht);
  ophaalWacht = setInterval(() => {
    const stand = OPHAAL.standVan();
    for (const stuk of stand.bestanden) {
      if (ophaalReeksGedaan.has(stuk.bestand)) continue;
      ophaalReeksGedaan.add(stuk.bestand);
      try {
        if (!muziekbestand.veilig(stuk.bestand, downloadMappen())) {
          console.log('bestand valt buiten de downloadmap; ik maak er geen liedje van:', stuk.bestand);
          ophaalReeksFouten++;
          continue;
        }
        const mappen = leesMappen();
        if (!mappen.includes(ophaalMap())) zetMappen(mappen.concat([ophaalMap()]));
        const link = stuk.video ? ('https://www.youtube.com/watch?v=' + stuk.video) : '';
        const id = maakLiedjeVanDownload(stuk.bestand, titelVanBestand(stuk.bestand), link);
        ophaalReeksLiedjes.push({ id, titel: vindLiedje(id).titel });
        console.log('nieuw liedje uit de reeks: ' + id + ' (' + titelVanBestand(stuk.bestand) + ')');
      } catch (fout) {
        ophaalReeksFouten++;
        console.log('van een bestand uit de reeks een liedje maken mislukte:', fout.message);
      }
    }
    if (stand.status !== 'bezig') {
      clearInterval(ophaalWacht);
      ophaalWacht = null;
    }
  }, 700);
}

// Wat de app van het ophalen laat zien: de stand, plus of het bestand al aan dit liedje hangt.
function ophaalBeeld(liedjeId, opties) {
  const stand = OPHAAL.standVan();
  const o = opties || {};
  const eigen = Number(liedjeId) || 0;
  // eigen = 0 met de vlag 'los': de download die nieuwe muziek wordt (nog geen liedje).
  const vanDitLiedje = eigen ? ophaalLiedje === eigen : !!(o.los && ophaalLiedje === 0);
  const m = eigen ? muziekVanLiedje(eigen) : null;
  // Bij nieuwe muziek hoort het liedje er te zijn voordat we 'klaar' zeggen; lukte dat niet, dan
  // zeggen we dat het misging.
  let status = vanDitLiedje ? stand.status : 'leeg';
  let fout = vanDitLiedje ? stand.fout : '';
  // (Niet bij een reeks: die heeft zijn eigen regel hieronder, anders blijft hij eeuwig 'bezig'.)
  if (o.los && !stand.reeks && vanDitLiedje && stand.status === 'klaar' && !ophaalNieuweLiedje) {
    if (ophaalNieuweFout) { status = 'fout'; fout = ophaalNieuweFout; }
    else { status = 'bezig'; }
  }
  // Bij een reeks zijn we pas klaar als elk opgehaald bestand een liedje geworden is.
  if (o.reeks && vanDitLiedje && stand.status !== 'bezig' &&
      stand.bestanden.length > ophaalReeksGedaan.size) {
    status = 'bezig';
  }
  const dlNu = downloadStand();
  return {
    map: dlNu.map,
    gevraagd: dlNu.gevraagd,
    terugval: dlNu.terugval,
    terugvalFout: dlNu.fout,
    ytdlp: OPHAAL.ytdlp,
    status,
    procent: vanDitLiedje ? stand.procent : 0,
    bestand: vanDitLiedje ? (stand.bestand ? path.basename(stand.bestand) : '') : '',
    fout,
    log: vanDitLiedje ? stand.log : [],
    url: vanDitLiedje ? stand.url : '',
    bezig: stand.status === 'bezig',
    gekoppeld: !!(m && m.bestaat),
    nieuwLiedje: vanDitLiedje ? ophaalNieuweLiedje : 0,
    reeks: vanDitLiedje ? !!stand.reeks : false,
    item: vanDitLiedje ? stand.item : 0,
    totaal: vanDitLiedje ? stand.totaal : 0,
    gedaan: vanDitLiedje ? ophaalReeksGedaan.size : 0,
    nieuweLiedjes: vanDitLiedje && o.reeks ? ophaalReeksLiedjes.slice(-40) : [],
    mislukt: vanDitLiedje && o.reeks ? ophaalReeksFouten : 0
  };
}

// De app kan naar meerdere mappen kijken: de map op deze machine, de NAS-map die als
// koppeling in de container staat, enzovoort. De lijst staat in de instellingen.
function leesMappen() {
  let lijst = [];
  try { lijst = JSON.parse(leesInstelling('scan_mappen', '[]')); } catch (e) { lijst = []; }
  if (!Array.isArray(lijst)) lijst = [];
  const enkel = String(leesInstelling('scan_map', '') || '').trim();
  if (enkel) lijst.push(enkel);
  if (!lijst.length && STANDAARD_MUZIEKMAP) lijst.push(STANDAARD_MUZIEKMAP);
  const uit = [];
  for (const stuk of lijst) {
    const schoon = String(stuk || '').trim();
    if (!schoon) continue;
    const p = path.resolve(schoon);
    if (!uit.includes(p)) uit.push(p);
  }
  return uit;
}

// --- de muziek van een liedje -------------------------------------------------
// Welk audiobestand uit de muziekmappen hoort bij dit liedje? De app haalt zelf geen
// opnamen van internet (auteursrecht): je koppelt een bestand dat je al hebt, en de app
// speelt dat mee terwijl de akkoorden en de hals meelopen.

function muziekVanLiedje(liedjeId) {
  const rij = db.prepare('SELECT pad, titel, wanneer FROM liedje_muziek WHERE liedje_id = ?')
    .get(Number(liedjeId) || 0);
  if (!rij || !rij.pad) return null;
  const pad = String(rij.pad);
  let bestaat = false;
  try {
    bestaat = fs.statSync(pad).isFile();
  } catch (e) {
    bestaat = false;
  }
  return { pad, titel: String(rij.titel || ''), wanneer: String(rij.wanneer || ''), bestaat };
}

// De muziek van een EIGEN liedje. In de database staat zo'n liedje onder een klein nummer (145),
// terwijl de app het als 900145 laat zien; de muziekrij kan onder allebei bewaard zijn. Bij de
// verzameling van de gebruiker staat hij onder het grote nummer. Daarom hier allebei proberen — maar
// alleen hier: bij de meegeleverde liedjes betekent 900000+ iets heel anders, daar mag je niet omrekenen.
// De muziek van een liedje: voor een eigen liedje kan de rij onder het kleine of het grote nummer
// staan, voor een meegeleverd liedje is er maar één nummer.
function muziekVoorLiedje(lied) {
  if (!lied) return null;
  if (lied.eigen) {
    const eigen = muziekVanEigenLiedje(Number(lied.id) - EIGEN_START);
    if (eigen) return eigen;
  }
  return muziekVanLiedje(lied.id);
}

function muziekVanEigenLiedje(rijId) {
  const nummer = Number(rijId) || 0;
  for (const sleutel of [EIGEN_START + nummer, nummer]) {
    const rij = db.prepare('SELECT pad, titel, wanneer FROM liedje_muziek WHERE liedje_id = ?').get(sleutel);
    if (!rij || !rij.pad) continue;
    const pad = String(rij.pad);
    let bestaat = false;
    try { bestaat = fs.statSync(pad).isFile(); } catch (e) { bestaat = false; }
    return { pad, titel: String(rij.titel || ''), wanneer: String(rij.wanneer || ''), bestaat };
  }
  return null;
}

function zetLiedjeMuziek(liedjeId, pad, titel) {
  db.prepare('INSERT INTO liedje_muziek (liedje_id, pad, titel, wanneer) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(liedje_id) DO UPDATE SET pad = excluded.pad, titel = excluded.titel, wanneer = excluded.wanneer')
    .run(Number(liedjeId) || 0, String(pad), String(titel || ''), new Date().toISOString());
}

function wisLiedjeMuziek(liedjeId) {
  db.prepare('DELETE FROM liedje_muziek WHERE liedje_id = ?').run(Number(liedjeId) || 0);
}

// De liedjes die je zelf toevoegt (eigen liedjes en wat je uit een link haalt) horen ook in de
// filters te staan: taal, genre en artiest. De statistieken van de meegeleverde liedjes komen uit de
// bron; hier tellen we de eigen liedjes erbij op. Het aantal meegeleverde liedjes blijft daarbij
// zoals het is, zodat "8.701 meegeleverde liedjes" blijft kloppen.
function eigenTellingen() {
  const talen = {};
  const genres = {};
  const artiesten = new Map();
  let aantal = 0;
  try {
    for (const rij of db.prepare('SELECT taal, genre, artiest FROM liedjes').all()) {
      aantal++;
      const taal = String(rij.taal || 'nl') || 'nl';
      const genre = String(rij.genre || 'Eigen') || 'Eigen';
      talen[taal] = (talen[taal] || 0) + 1;
      genres[genre] = (genres[genre] || 0) + 1;
      const artiest = String(rij.artiest || '').trim();
      if (artiest) artiesten.set(artiest, (artiesten.get(artiest) || 0) + 1);
    }
  } catch (e) { /* nog geen eigen liedjes */ }
  return { aantal, talen, genres, artiesten };
}

function statistiekenMetEigen() {
  const basis = bron.statistieken();
  // We tellen opnieuw, met de waarden zoals ze nu gelden: een liedje dat de beheerder bij een eigen
  // genre heeft ingedeeld hoort daar te tellen, en een verborgen liedje telt nergens meer mee.
  const talen = {};
  const genres = {};
  let aantal = 0;
  const tel = (lied) => {
    aantal++;
    const t = filterVan(lied, 'taal') || 'onbekend';
    const g = filterVan(lied, 'genre') || 'onbekend';
    talen[t] = (talen[t] || 0) + 1;
    genres[g] = (genres[g] || 0) + 1;
  };
  for (const lied of bron.alle()) if (!isVerborgen(lied.id)) tel(lied);
  const eigen = eigenLiedjes();
  let eigenAantal = 0;
  for (const lied of eigen) {
    if (isVerborgen(lied.id)) continue;
    eigenAantal++;
    tel(lied);
  }
  // De waarden die de beheerder zelf heeft toegevoegd staan er altijd bij, ook met nul liedjes.
  for (const soort of ['taal', 'genre']) {
    for (const w of (FILTERS.waarden[soort] || [])) {
      const vak = soort === 'taal' ? talen : genres;
      if (vak[w.waarde] === undefined) vak[w.waarde] = 0;
    }
  }
  return Object.assign({}, basis, {
    talen, genres, aantal, eigenAantal,
    verborgenAantal: Object.keys(FILTERS.verborgen).length
  });
}

// De artiestenlijst voor het filter, met je eigen artiesten erbij. Die krijgen het merkje eigen,
// zodat het filter ze ook laat staan als er nog maar één liedje van is — anders kun je je eigen
// muziek niet terugvinden in het filter.
function artiestenMetEigen() {
  const eigen = eigenTellingen().artiesten;
  const uit = new Map();
  for (const a of bron.artiesten()) uit.set(a.naam, { naam: a.naam, aantal: a.aantal, eigen: false });
  for (const [naam, aantal] of eigen.entries()) {
    const bestaand = uit.get(naam);
    if (bestaand) uit.set(naam, { naam, aantal: bestaand.aantal + aantal, eigen: true });
    else uit.set(naam, { naam, aantal, eigen: true });
  }
  return [...uit.values()].sort((a, b) => b.aantal - a.aantal || a.naam.localeCompare(b.naam, 'nl'));
}

// Voor de lijst: welke liedjes hebben al muziek? Eén vraag in plaats van één per liedje.
function liedjesMetMuziek() {
  const uit = new Set();
  try {
    for (const rij of db.prepare('SELECT liedje_id FROM liedje_muziek').all()) uit.add(Number(rij.liedje_id));
  } catch (e) {
    /* geen tabel: dan niets */
  }
  return uit;
}

// --- een YouTube-video aan een liedje ----------------------------------------
// De app speelt de video via de officiele insluiting van YouTube. Hij downloadt niets: dat
// mag niet van andermans muziek, en de app hoort geen auteursrechtelijke opnamen te bewaren.

function videoVanLiedje(liedjeId) {
  const rij = db.prepare('SELECT video, wanneer FROM liedje_youtube WHERE liedje_id = ?')
    .get(Number(liedjeId) || 0);
  const id = rij ? youtube.videoId(rij.video) : '';
  if (!id) return null;
  return { video: id, wanneer: rij ? String(rij.wanneer || '') : '' };
}

function zetLiedjeVideo(liedjeId, videoId) {
  db.prepare('INSERT INTO liedje_youtube (liedje_id, video, wanneer) VALUES (?, ?, ?) ' +
    'ON CONFLICT(liedje_id) DO UPDATE SET video = excluded.video, wanneer = excluded.wanneer')
    .run(Number(liedjeId) || 0, String(videoId), new Date().toISOString());
}

function wisLiedjeVideo(liedjeId) {
  db.prepare('DELETE FROM liedje_youtube WHERE liedje_id = ?').run(Number(liedjeId) || 0);
}

function liedjesMetVideo() {
  const uit = new Set();
  try {
    for (const rij of db.prepare('SELECT liedje_id FROM liedje_youtube').all()) uit.add(Number(rij.liedje_id));
  } catch (e) {
    /* geen tabel: niets */
  }
  return uit;
}

function videoBeeld(lied) {
  const v = videoVanLiedje(lied.id);
  return {
    video: v ? v.video : '',
    insluit: v ? youtube.insluitUrl(v.video) : '',
    kijk: v ? youtube.kijkUrl(v.video) : '',
    // De zoeklink blijft bruikbaar als je nog geen video hebt gekozen.
    zoek: lied.youtube || `https://www.youtube.com/results?search_query=${encodeURIComponent(`${lied.titel} ${lied.artiest}`)}`
  };
}

function muziekBeeld(lied) {
  const m = muziekVoorLiedje(lied);
  return {
    pad: m ? m.pad : '',
    titel: m ? m.titel : '',
    bestaat: !!(m && m.bestaat),
    url: m ? `/api/muziek/bestand?liedje=${lied.id}` : '',
    mappen: leesMappen(),
  };
}

function zetMappen(lijst) {
  const schoon = [];
  for (const stuk of lijst) {
    const naam = String(stuk || '').trim();
    if (!naam) continue;
    const p = path.resolve(naam);
    if (!schoon.includes(p)) schoon.push(p);
  }
  zetInstelling('scan_mappen', JSON.stringify(schoon));
  zetInstelling('scan_map', schoon[0] || '');
  WACHTER.mappen = schoon;
  WACHTER.map = schoon[0] || '';
  return schoon;
}

// Wat de app van één map laat zien: staat hij hier, en hoeveel muziek ligt erin?
function mapBeeld(pad) {
  const p = path.resolve(String(pad || '').trim() || '.');
  const beeld = { pad: p, bestaat: false, isMap: false, aantal: 0, nieuw: 0, fout: '' };
  let stat = null;
  try { stat = fs.statSync(p); } catch (e) { stat = null; }
  if (!stat) {
    beeld.fout = 'Deze map is er niet op deze machine. Staat de koppeling naar de NAS er wel?';
    return beeld;
  }
  if (!stat.isDirectory()) {
    beeld.fout = 'Dit is geen map.';
    return beeld;
  }
  beeld.bestaat = true;
  beeld.isMap = true;
  const uit = scanBestanden(p);
  if (uit.fout) { beeld.fout = uit.fout; return beeld; }
  beeld.aantal = uit.aantal;
  beeld.nieuw = uit.nieuw;
  return beeld;
}

function mappenBeeld() {
  const mappen = leesMappen().map(mapBeeld);
  const standaardPad = STANDAARD_MUZIEKMAP ? path.resolve(STANDAARD_MUZIEKMAP) : '';
  return {
    mappen,
    standaard: STANDAARD_MUZIEKMAP,
    voorstel: standaardPad && !mappen.some(m => m.pad === standaardPad) ? standaardPad : '',
    download: downloadStand()
  };
}

const WACHTER = {
  aan: leesInstelling('wacht_map_aan', '0') === '1',
  minuten: Math.max(5, Math.min(24 * 60, parseInt(leesInstelling('wacht_map_minuten', '360'), 10) || 360)),
  map: leesInstelling('scan_map', STANDAARD_MUZIEKMAP),
  mappen: leesMappen(),
  laatste: leesInstelling('wacht_map_laatste', ''),
  verslag: leesInstelling('wacht_map_verslag', ''),
  perRonde: Math.max(1, Math.min(50, parseInt(leesInstelling('wacht_map_per_ronde', '8'), 10) || 8)),
  versieLaatste: leesInstelling('wacht_versie_laatste', ''),
  versieNieuw: leesInstelling('wacht_versie_nieuw', ''),
  bezig: false,
  timer: null
};

function wachterBeeld() {
  return {
    aan: WACHTER.aan,
    minuten: WACHTER.minuten,
    map: WACHTER.map,
    mappen: leesMappen(),
    standaardMap: STANDAARD_MUZIEKMAP,
    laatste: WACHTER.laatste,
    verslag: WACHTER.verslag,
    perRonde: WACHTER.perRonde,
    versieLaatste: WACHTER.versieLaatste,
    versieNieuw: WACHTER.versieNieuw,
    updateMogelijk: updateMogelijk(),
    updateCommando: updateCommando()
  };
}

// ------------------------------------------------------------- back-up ---
// Een kopie van alles wat je zelf hebt gemaakt — profielen, favorieten, setlists,
// oefencijfers, je eigen liedjes en de instellingen — naar een map die jij kiest,
// bijvoorbeeld op de NAS. De app bewaart de laatste N en ruimt de rest op.
// De voorgestelde back-upmap staat *in* de muziekmap. Reden: de container ziet alleen wat
// daar gekoppeld is, en een map naast de muziekmap (bijvoorbeeld /mnt/Nas/Nas-Opslag/backup)
// bestaat binnen de container niet. Zo werkt het voorstel meteen, ook op een NAS. De app
// slaat geluidsbestanden over bij het scannen, dus die JSON-bestanden storen niet.
const STANDAARD_BACKUPMAP = String(process.env.BACKUP_DIR || '').trim() ||
  (STANDAARD_MUZIEKMAP ? path.join(STANDAARD_MUZIEKMAP, 'akkoordkast-backup') : '');

const BACKUP = {
  aan: leesInstelling('backup_aan', '0') === '1',
  map: leesInstelling('backup_map', STANDAARD_BACKUPMAP),
  bewaren: Math.max(1, Math.min(100, parseInt(leesInstelling('backup_bewaren', '10'), 10) || 10)),
  laatste: leesInstelling('backup_laatste', ''),
  verslag: leesInstelling('backup_verslag', ''),
  bezig: false
};

function backupBestanden(mapPad) {
  if (!mapPad) return [];
  let namen = [];
  try {
    namen = fs.readdirSync(mapPad).filter(n => /^akkoordkast-backup-.*\.json$/.test(n));
  } catch (e) {
    return [];
  }
  return namen.map(naam => {
    const pad = path.join(mapPad, naam);
    let stat = null;
    try { stat = fs.statSync(pad); } catch (e) { stat = null; }
    return { naam, pad, grootte: stat ? stat.size : 0, wanneer: stat ? stat.mtime.toISOString() : '' };
  }).sort((a, b) => a.naam.localeCompare(b.naam));
}

function maakBackup() {
  const mapPad = BACKUP.map;
  if (!mapPad) return { ok: false, fout: 'Er is nog geen map gekozen voor de back-up.' };
  try {
    fs.mkdirSync(mapPad, { recursive: true });
  } catch (e) {
    return { ok: false, fout: 'De map ' + mapPad + ' kan ik niet maken of bereiken: ' + e.message };
  }
  const nu = new Date();
  const inhoud = backup.maakInhoud({
    liedjes: db.prepare('SELECT * FROM liedjes').all(),
    profielen: db.prepare('SELECT * FROM profielen').all(),
    favorieten: db.prepare('SELECT * FROM favorieten').all(),
    aantekeningen: db.prepare('SELECT * FROM aantekeningen').all(),
    labels: db.prepare('SELECT * FROM labels').all(),
    liedje_labels: db.prepare('SELECT * FROM liedje_labels').all(),
    gespeeld: db.prepare('SELECT * FROM gespeeld').all(),
    oefensessies: db.prepare('SELECT * FROM oefensessies').all(),
    setlists: db.prepare('SELECT * FROM setlists').all(),
    setlist_liedjes: db.prepare('SELECT * FROM setlist_liedjes').all(),
    instellingen: db.prepare('SELECT sleutel, waarde FROM instellingen').all()
  }, nu);

  const naam = backup.bestandsnaam(nu);
  const doel = path.join(mapPad, naam);
  try {
    fs.writeFileSync(doel, JSON.stringify(inhoud, null, 1), 'utf8');
  } catch (e) {
    return { ok: false, fout: 'Schrijven in ' + mapPad + ' lukt niet: ' + e.message +
      ' Controleer of de koppeling er is en of de app erin mag schrijven.' };
  }

  const weg = [];
  for (const oud of backup.teVerwijderen(backupBestanden(mapPad).map(b => b.naam), BACKUP.bewaren)) {
    try { fs.unlinkSync(path.join(mapPad, oud)); weg.push(oud); } catch (e) { /* laat staan */ }
  }

  let grootte = 0;
  try { grootte = fs.statSync(doel).size; } catch (e) { grootte = 0; }
  BACKUP.laatste = nu.toISOString();
  BACKUP.verslag = 'Back-up gemaakt (' + Math.round(grootte / 1024) + ' kB)' +
    (weg.length ? ' · ' + weg.length + ' oude opgeruimd' : '');
  zetInstelling('backup_laatste', BACKUP.laatste);
  zetInstelling('backup_verslag', BACKUP.verslag);
  return {
    ok: true,
    bestand: naam,
    pad: doel,
    grootte,
    opgeruimd: weg,
    samenvatting: backup.samenvatting(inhoud),
    verslag: BACKUP.verslag
  };
}

function backupBeeld() {
  const bestaat = !!BACKUP.map && fs.existsSync(BACKUP.map);
  return {
    aan: BACKUP.aan,
    map: BACKUP.map,
    standaardMap: STANDAARD_BACKUPMAP,
    bewaren: BACKUP.bewaren,
    bestaat,
    laatste: BACKUP.laatste,
    verslag: BACKUP.verslag,
    bestanden: bestaat ? backupBestanden(BACKUP.map).slice(-10).reverse() : []
  };
}

// De automatische ronde: één keer per dag, als het aanstaat. Wordt vanuit de wachter
// aangeroepen, die toch al elke minuut kijkt of er iets te doen is.
function misschienBackup() {
  if (!BACKUP.aan || BACKUP.bezig || !BACKUP.map) return;
  const vorige = BACKUP.laatste ? new Date(BACKUP.laatste).getTime() : 0;
  if (vorige && Date.now() - vorige < 24 * 60 * 60 * 1000) return;
  BACKUP.bezig = true;
  try {
    const uit = maakBackup();
    if (!uit.ok) {
      BACKUP.verslag = 'Let op: ' + uit.fout;
      zetInstelling('backup_verslag', BACKUP.verslag);
    }
  } catch (e) {
    BACKUP.verslag = 'Let op: ' + e.message;
    zetInstelling('backup_verslag', BACKUP.verslag);
  }
  BACKUP.bezig = false;
}

async function wachterRonde(metVersie) {
  if (WACHTER.bezig) return;
  WACHTER.bezig = true;
  const mappen = leesMappen();
  WACHTER.mappen = mappen;
  WACHTER.map = mappen[0] || '';
  if (!mappen.length) {
    WACHTER.laatste = new Date().toISOString();
    WACHTER.verslag = 'Nog geen muziekmap ingesteld.';
    zetInstelling('wacht_map_laatste', WACHTER.laatste);
    zetInstelling('wacht_map_verslag', WACHTER.verslag);
  } else {
    try {
      let gedaan = 0, mislukt = 0, rest = 0, totaal = 0;
      const ontbreekt = [];
      for (const map of mappen) {
        const uit = scanRonde(map, WACHTER.perRonde);
        if (uit.fout) { ontbreekt.push(map); continue; }
        gedaan += uit.gedaan || 0;
        mislukt += uit.mislukt || 0;
        rest += uit.rest || 0;
        totaal += uit.totaal || 0;
      }
      const delen = [];
      if (gedaan || mislukt) {
        delen.push(gedaan + ' omgezet' + (mislukt ? ', ' + mislukt + ' mislukt' : '') + ' · nog ' + rest + ' te doen');
      } else if (!ontbreekt.length) {
        delen.push('Niets nieuws in ' + (mappen.length > 1 ? 'de mappen' : 'de map') + ' (' + totaal + ' bestanden).');
      }
      if (ontbreekt.length) {
        delen.push('Let op: ' + ontbreekt.join(', ') + ' is er niet (meer). Staat de koppeling nog?');
      }
      WACHTER.laatste = new Date().toISOString();
      WACHTER.verslag = delen.join(' · ');
      zetInstelling('wacht_map_laatste', WACHTER.laatste);
      zetInstelling('wacht_map_verslag', WACHTER.verslag);
    } catch (e) {
      WACHTER.verslag = 'Let op: ' + e.message;
      zetInstelling('wacht_map_verslag', WACHTER.verslag);
    }
  }
  if (metVersie) {
    try {
      const laatste = await laatsteVersieOpGitHub();
      WACHTER.versieLaatste = new Date().toISOString();
      const hier = korteCommit();
      WACHTER.versieNieuw = (laatste && laatste.sha && hier && isNieuwereVersie(laatste.sha, hier)) ? laatste.sha : '';
      zetInstelling('wacht_versie_laatste', WACHTER.versieLaatste);
      zetInstelling('wacht_versie_nieuw', WACHTER.versieNieuw);
    } catch (e) { /* geen internet? dan proberen we het later opnieuw */ }
  }
  WACHTER.bezig = false;
}

// Elke minuut kijken of het tijd is. Een timer van een minuut is licht genoeg en
// overleeft een klok die een uurtje verspringt.
function startWachter() {
  if (WACHTER.timer) clearInterval(WACHTER.timer);
  WACHTER.timer = setInterval(() => {
    misschienBackup();
    const nu = Date.now();
    const vorigeVersie = WACHTER.versieLaatste ? Date.parse(WACHTER.versieLaatste) : 0;
    const versieToe = nu - vorigeVersie >= 6 * 3600 * 1000;
    if (WACHTER.aan) {
      const vorige = WACHTER.laatste ? Date.parse(WACHTER.laatste) : 0;
      if (nu - vorige >= WACHTER.minuten * 60000) { wachterRonde(true); return; }
    }
    // Naar een nieuwe versie kijken doet de app ook als het map-bijhouden uit staat.
    if (versieToe) wachterRonde(true);
  }, 60000);
  if (WACHTER.timer.unref) WACHTER.timer.unref();
  // Bij het starten één keer kijken of er iets nieuws is, zodat de kaart meteen klopt.
  setTimeout(() => { wachterRonde(true); }, 4000).unref();
}

function scanBestanden(mapPad) {
  const map = path.resolve(String(mapPad || '').trim());
  if (!String(mapPad || '').trim()) return { fout: 'Geef een map op, bijvoorbeeld /home/tom/muziek.' };
  if (!fs.existsSync(map)) return { fout: 'Deze map bestaat niet op deze machine: ' + map };
  let isMap = false;
  try { isMap = fs.statSync(map).isDirectory(); } catch (e) { isMap = false; }
  if (!isMap) return { fout: 'Dit is geen map: ' + map };
  const bestanden = [];
  const loop = (map2, diepte) => {
    let inhoud;
    try { inhoud = fs.readdirSync(map2, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of inhoud) {
      if (ent.name.startsWith('.')) continue;
      const vol = path.join(map2, ent.name);
      if (ent.isDirectory()) {
        if (diepte < MAX_DIEPTE) loop(vol, diepte + 1);
        continue;
      }
      if (!AUDIO_EXT.includes(path.extname(ent.name).toLowerCase())) continue;
      let grootte = 0;
      try { grootte = fs.statSync(vol).size; } catch (e) { continue; }
      if (grootte < 1024) continue;
      const al = db.prepare('SELECT liedje_id FROM imports WHERE pad = ?').get(vol);
      bestanden.push({ pad: vol, naam: ent.name, grootte, alGedaan: al ? al.liedje_id : null });
    }
  };
  loop(map, 0);
  bestanden.sort((a, b) => a.pad.localeCompare(b.pad));
  const nieuwe = bestanden.filter(b => !b.alGedaan);
  return {
    map,
    bestanden,
    aantal: bestanden.length,
    nieuw: nieuwe.length,
    alGedaan: bestanden.length - nieuwe.length,
    grootteTotaal: bestanden.reduce((n, b) => n + b.grootte, 0),
    open: nieuwe.slice(0, MAX_PER_RONDE)
  };
}

// Eén bestand uit de map herkennen en er een eigen liedje van maken.
function herkenBestand(bestand) {
  const uitkomst = analyseerUpload(bestand.pad, {});
  const titel = titelUitBestandsnaam(bestand.naam);
  const gevonden = zoekInBibliotheek(titel);
  const schoon = veiligeNaam(bestand.naam.replace(/\.[A-Za-z0-9]+$/, ''));
  const mp3Naam = 'scan-' + (schoon || 'opname') + '-' + Date.now().toString(36) + '.mp3';
  let gelukt = null;
  if (path.extname(bestand.naam).toLowerCase() === '.mp3') {
    try {
      fs.copyFileSync(bestand.pad, path.join(MEDIA_DIR, 'audio', mp3Naam));
      gelukt = mp3Naam;
    } catch (e) { gelukt = null; }
  }
  if (!gelukt) gelukt = maakMp3Van(bestand.pad, mp3Naam);
  const accordeerschema = uitkomst.akkoordenPerMaat.length
    ? schemaAlsChordpro(titel, uitkomst.toonsoort, Math.round(uitkomst.tempo), uitkomst.akkoordenPerMaat)
    : `{title: ${titel}}\n{key: ${uitkomst.toonsoort}}\n`;
  const notitie = `Automatisch herkend uit de muziekmap (${uitkomst.aantalMaten} maten, zekerheid ${Math.round(uitkomst.gemiddeldeZekerheid * 100)}%). Controleer het schema en pas het gerust aan.`;
  const nu = new Date().toISOString();
  const woorden = woordenVan(gevonden);
  const info = db.prepare(`INSERT INTO liedjes (titel, artiest, taal, genre, moeilijkheid, toonsoort, tempo, strum, bron, youtube, notitie, chordpro, aangemaakt, akkoorden_per_maat, maatsoort, eerste_tel, tekst, tekst_van)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    titel, '', 'nl', gevonden ? 'Overgenomen' : 'Eigen opname', 2, uitkomst.toonsoort,
    Math.max(40, Math.min(200, Math.round(uitkomst.tempo))), 'D DU UDU',
    gevonden ? `Herkend uit de muziekmap; lijkt op "${gevonden.titel}"` : 'Herkend uit de muziekmap',
    '', notitie, accordeerschema, nu, JSON.stringify(uitkomst.akkoordenPerMaat),
    uitkomst.maatsoort, Math.max(0, Number(uitkomst.eersteTelSeconden) || 0),
    woorden.tekst, woorden.van);
  if (gelukt) {
    db.prepare('UPDATE liedjes SET audio_bestand = ?, audio_titel = ? WHERE id = ?')
      .run(gelukt, `Opname: ${titel}`.slice(0, 120), Number(info.lastInsertRowid));
  }
  db.prepare('INSERT INTO imports (pad, grootte, liedje_id, wanneer) VALUES (?,?,?,?) ON CONFLICT(pad) DO UPDATE SET liedje_id = excluded.liedje_id, wanneer = excluded.wanneer')
    .run(bestand.pad, bestand.grootte, Number(info.lastInsertRowid), nu);
  return {
    id: EIGEN_START + Number(info.lastInsertRowid),
    titel,
    bestand: bestand.naam,
    pad: bestand.pad,
    gevonden: gevonden ? gevonden.titel : '',
    tempo: Math.round(uitkomst.tempo * 10) / 10,
    maatsoort: uitkomst.maatsoort,
    toonsoort: uitkomst.toonsoort,
    aantalMaten: uitkomst.aantalMaten,
    woorden: woorden.tekst ? woorden.tekst.split('\n').length : 0,
    zekerheid: Math.round(uitkomst.gemiddeldeZekerheid * 100),
    akkoorden: uitkomst.akkoordenPerMaat,
    heeftAudio: !!gelukt,
    metBeeld: !!gelukt
  };
}

// ---------------------------------------------------------------------- cast ---
// Het eigen netwerk (bijvoorbeeld 192.168.1), zodat de cast-hulp kan scannen als het zoeken via
// multicast niets oplevert. Dat gebeurt in containers en op netwerken die geen multicast doorlaten.
function eigenNetwerk() {
  try {
    for (const lijst of Object.values(os.networkInterfaces())) {
      for (const a of lijst || []) {
        if (a.family === 'IPv4' && !a.internal && /^\d+\.\d+\.\d+\.\d+$/.test(a.address)) {
          return a.address.split('.').slice(0, 3).join('.');
        }
      }
    }
  } catch (e) { /* geen netwerk? dan laten we het bereik leeg */ }
  return '';
}

// Het adres van deze machine in het eigen netwerk, met de poort waarop de app echt luistert. Dit is
// het adres dat we de cast geven, zodat hij het geluid rechtstreeks bij de app kan ophalen.
function castBasis() {
  const eigen = eigenNetwerk();
  if (!eigen) return null;
  let poort = 0;
  try { poort = (server && server.address() && server.address().port) || 0; } catch (e) { poort = 0; }
  if (!poort) poort = Number(PORT) || 80;
  return 'http://' + eigen + (Number(poort) === 80 ? '' : ':' + poort);
}

// Welk geluid casten we voor dit liedje? Je eigen opname als die er is (bron 'opname'), anders de
// begeleiding die de app zelf maakt. Alles wat de app maakt is binnen de app op te halen, dus een cast
// in welk netwerk dan ook kan erbij.
function castGeluid(lied, body) {
  const soort = String(body.bron || '');

  // Je eigen opname (wat je zelf hebt geüpload) gaat voor als je daar om vraagt.
  if (soort === 'opname' && lied.audio_bestand) {
    return {
      pad: `/media/audio/${lied.audio_bestand}`,
      type: lied.audio_bestand.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav',
      titel: lied.titel, artiest: lied.artiest,
      toelichting: 'je eigen opname van dit liedje'
    };
  }

  // Speelt er muziek bij dit liedje (een opgehaald nummer)? Dan casten we die muziek — precies wat de
  // speler ook doet. Zonder deze stap probeerde de app zelf begeleiding te maken en kreeg je
  // "geen bekende akkoorden om te spelen" terwijl de muziek er gewoon stond.
  if (soort !== 'meespelen') {
    const eigenMuziek = lied.eigen ? muziekVanEigenLiedje(Number(lied.id) - EIGEN_START) : null;
    const muziek = (eigenMuziek && eigenMuziek.bestaat) ? eigenMuziek : muziekVoorLiedje(lied);
    if (muziek && muziek.bestaat) {
      return {
        pad: `/api/muziek/bestand?liedje=${lied.id}`,
        type: muziekbestand.mimeVan(muziek.pad) || 'audio/mpeg',
        titel: lied.titel, artiest: lied.artiest,
        toelichting: 'de muziek die je bij dit liedje hebt'
      };
    }
  }

  // De begeleiding die de app zelf maakt (met de akkoorden van dit liedje).
  if (soort === 'meespelen') {
    const params = new URLSearchParams({
      liedje: String(lied.id),
      capo: String(body.capo == null ? '' : body.capo),
      transpose: String(body.transpose || 0),
      tempo: String(body.tempo || lied.tempo || 84),
      aftellen: body.aftellen === false ? '0' : '1',
      klik: body.klik ? '1' : '0'
    });
    return {
      pad: `/api/meespelen/audio?${params.toString()}`,
      type: 'audio/wav', titel: lied.titel, artiest: lied.artiest,
      toelichting: 'de begeleiding die de app maakt, met de akkoorden van dit liedje'
    };
  }

  // Niets anders over: dan maken we zelf begeleiding. Lukt dat niet (geen akkoorden), dan zeggen we dat
  // netjes in plaats van met een rauwe fout te stoppen.
  try {
    const resultaat = previewVoorLiedje(lied, new URLSearchParams({
      capo: String(body.capo == null ? '' : body.capo),
      transpose: String(body.transpose || 0)
    }));
    return {
      pad: `/api/audio/preview?liedje=${lied.id}&capo=${body.capo == null ? '' : body.capo}&transpose=${body.transpose || 0}`,
      type: resultaat.type || 'audio/mpeg', titel: lied.titel, artiest: lied.artiest,
      toelichting: 'de begeleiding die de app maakt'
    };
  } catch (e) {
    return {
      pad: '', type: '', titel: lied.titel, artiest: lied.artiest, toelichting: '',
      fout: 'Bij dit liedje staat geen muziek en de app kan er ook geen begeleiding van maken (' +
        e.message + '). Haal eerst de muziek op of zet de akkoorden erin.'
    };
  }
}

function castHelper(args, timeout) {
  if (!fs.existsSync(CAST_HELPER)) return { fout: 'cast-helper ontbreekt' };
  const uit = spawnSync(CAST_PYTHON, [CAST_HELPER].concat(args), {
    timeout: timeout || 25000,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024
  });
  const stdout = (uit.stdout || '').trim();
  if (!stdout) {
    const melding = (uit.stderr || '').trim().split('\n').slice(-3).join(' ') || 'onbekende fout';
    return { fout: melding };
  }
  try {
    return JSON.parse(stdout.split('\n').pop());
  } catch (e) {
    return { fout: 'Onleesbaar antwoord van de cast-helper: ' + stdout.slice(0, 200) };
  }
}

// Voor de leermodus: het diagram plus de posities en de klinkende noten. De pagina
// speelt die noten zelf met Web Audio, dus de leermodus werkt ook zonder internet
// en zonder geluidsbestanden.
function greepVoorLeren(naam) {
  const g = grepen.greep(naam) || {};
  return {
    naam,
    vorm: naam,
    frets: g.frets || [],
    vingers: g.vingers || [],
    barre: g.barre || null,
    isBarre: grepen.isBarre(naam),
    aantalVingers: grepen.aantalVingers(naam),
    noten: grepen.noten(naam, 0).map(n => n.midi),
    svg: grepen.svgDiagram(naam, { toonNaam: naam })
  };
}

// ---------------------------------------------------------------- router ---
async function verwerk(req, res) {
  const basis = 'http://localhost';
  let url;
  try {
    let pad = req.url || '/';
    if (!pad.startsWith('/')) pad = '/' + pad.replace(/^\/+/, '');
    url = new URL(pad, basis);
  } catch (e) {
    json(res, 400, { fout: 'Ongeldige aanvraag' });
    return;
  }
  const methode = req.method || 'GET';
  const pad = url.pathname;
  const query = url.searchParams;

  if (pad === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-akkoordkast': 'app' });
    res.end('ok');
    return;
  }

  // --- lesmateriaal: de grepen met hun noten, zodat de pagina ze ook kan laten horen ---
  // --- akkoordenboek: van elk akkoord alle posities over de hals ---
  const akkoordPosities = naam => ({
    naam,
    noten: grepen.noten(naam, 0).map(n => n.midi),
    isBarre: grepen.isBarre(naam),
    posities: grepen.posities(naam).map(p => ({
      naam: p.naam,
      beschrijving: p.beschrijving || '',
      vanaf: p.vanaf,
      frets: p.frets,
      vingers: p.vingers,
      barre: p.barre || null,
      noten: p.noten,
      svg: grepen.svgDiagramVanGreep(p, { toonNaam: naam })
    }))
  });
  if (pad === '/api/akkoordenboek' && methode === 'GET') {
    const een = (query.get('akkoord') || '').trim();
    if (een) {
      if (!grepen.heeftGreep(een)) { json(res, 404, { fout: 'Geen greep voor ' + een }); return; }
      json(res, 200, akkoordPosities(een));
      return;
    }
    json(res, 200, { akkoorden: grepen.alleGrepen().map(akkoordPosities) });
    return;
  }

  if (pad === '/api/grepen' && methode === 'GET') {
    json(res, 200, { grepen: grepen.alleGrepen().map(naam => greepVoorLeren(naam)) });
    return;
  }
  if (pad === '/api/greep' && methode === 'GET') {
    const naam = (query.get('akkoord') || '').trim();
    if (!grepen.heeftGreep(naam)) { json(res, 404, { fout: 'Geen greep voor ' + naam }); return; }
    json(res, 200, greepVoorLeren(naam));
    return;
  }

  // --- de openbare pagina achter een deellink ---
  const deelPagina = pad.match(/^\/d\/([a-f0-9]{6,40})$/);
  if (deelPagina && methode === 'GET') {
    const link = db.prepare('SELECT token FROM deellinks WHERE token = ?').get(deelPagina[1]);
    if (!link) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'x-akkoordkast': 'app' });
      res.end('Deze deellink werkt niet meer.');
      return;
    }
    stuurBestand(req, res, path.join(__dirname, 'public', 'delen.html'), MIME['.html'], { 'cache-control': 'no-cache' });
    return;
  }

  if (pad === '/' || pad === '/index.html') {
    stuurBestand(req, res, path.join(__dirname, 'public', 'index.html'), MIME['.html'], { 'cache-control': 'no-cache' });
    return;
  }

  // --- profielen ---
  // --------------------------- de beheerder: liedjes weghalen, filters beheren ---
  // Deze routes controleren zelf of je beheerder bent; zo werken ze ook als de sessie verlopen is.
  const eisBeheerder = (antwoord) => {
    if (isBeheerder(req)) return true;
    json(res, 403, { fout: 'Log eerst in als beheerder.' });
    return false;
  };

  // Welke liedjes zijn er, om weg te halen? Met 'verborgen=1' juist de verborgen liedjes.
  if (pad === '/api/beheer/liedjes' && methode === 'GET') {
    if (!eisBeheerder()) return;
    const verborgen = query.get('verborgen') === '1';
    const profielId = profielVan(req, query);
    const uit = zoekLiedjes(query, profielId, verborgen ? { verborgen: true } : {});
    const vanaf = Math.max(0, parseInt(query.get('vanaf'), 10) || 0);
    const aantal = Math.max(1, Math.min(100, parseInt(query.get('aantal'), 10) || 25));
    const pagina = uit.slice(vanaf, vanaf + aantal);
    json(res, 200, {
      totaal: uit.length, vanaf, aantal: pagina.length, meer: vanaf + pagina.length < uit.length,
      verborgenAantal: Object.keys(FILTERS.verborgen).length,
      liedjes: pagina.map(l => ({
        id: l.id, titel: l.titel, artiest: l.artiest, bron: l.bron,
        eigen: !!l.eigen, verborgen: isVerborgen(l.id),
        taal: filterVan(l, 'taal'), genre: filterVan(l, 'genre'),
        eigenTaal: l.taal, eigenGenre: l.genre
      }))
    });
    return;
  }

  // Een liedje weghalen: een eigen liedje echt, een meegeleverd liedje verbergen.
  if (pad === '/api/beheer/liedje/weg' && methode === 'POST') {
    if (!eisBeheerder()) return;
    const body = await leesJsonBody(req);
    const id = Number(body.id);
    if (!Number.isFinite(id)) { json(res, 400, { fout: 'Geen liedje opgegeven.' }); return; }
    if (id >= EIGEN_START) {
      const rij = db.prepare('SELECT titel FROM liedjes WHERE id = ?').get(id - EIGEN_START);
      if (!rij) { json(res, 404, { fout: 'Liedje niet gevonden.' }); return; }
      verwijderEigenLiedje(id);
      json(res, 200, { ok: true, weggehaald: 'verwijderd', titel: rij.titel });
      return;
    }
    const lied = vindLiedje(id);
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden.' }); return; }
    db.prepare('INSERT OR REPLACE INTO verborgen_liedjes (liedje_id, sinds) VALUES (?, ?)')
      .run(id, new Date().toISOString());
    laadFilters();
    json(res, 200, { ok: true, weggehaald: 'verborgen', titel: lied.titel });
    return;
  }

  // Een verborgen liedje terugzetten.
  if (pad === '/api/beheer/liedje/terug' && methode === 'POST') {
    if (!eisBeheerder()) return;
    const body = await leesJsonBody(req);
    const id = Number(body.id);
    if (!Number.isFinite(id)) { json(res, 400, { fout: 'Geen liedje opgegeven.' }); return; }
    db.prepare('DELETE FROM verborgen_liedjes WHERE liedje_id = ?').run(id);
    laadFilters();
    json(res, 200, { ok: true });
    return;
  }

  // Talen en genres opvragen, toevoegen en weghalen.
  if (pad === '/api/beheer/filters' && methode === 'GET') {
    if (!eisBeheerder()) return;
    json(res, 200, { filters: filterOverzicht() });
    return;
  }

  if (pad === '/api/beheer/filters' && methode === 'POST') {
    if (!eisBeheerder()) return;
    const body = await leesJsonBody(req);
    let naam;
    try { naam = schoneFilterNaam(String(body.soort || ''), body.waarde); }
    catch (e) { json(res, 400, { fout: e.message }); return; }
    db.prepare('INSERT OR IGNORE INTO filters (soort, waarde, gemaakt) VALUES (?, ?, ?)')
      .run(body.soort, naam, new Date().toISOString());
    laadFilters();
    json(res, 201, { ok: true, soort: body.soort, waarde: naam, filters: filterOverzicht() });
    return;
  }

  if (pad === '/api/beheer/filters/weg' && methode === 'POST') {
    if (!eisBeheerder()) return;
    const body = await leesJsonBody(req);
    const soort = String(body.soort || '');
    const waarde = String(body.waarde || '');
    if (soort !== 'taal' && soort !== 'genre') { json(res, 400, { fout: 'Onbekend filter.' }); return; }
    db.prepare('DELETE FROM filters WHERE soort = ? AND waarde = ?').run(soort, waarde);
    // De koppelingen naar deze waarde gaan mee weg; de liedjes zelf blijven staan.
    const info = db.prepare('DELETE FROM liedje_filters WHERE soort = ? AND waarde = ?').run(soort, waarde);
    laadFilters();
    json(res, 200, { ok: true, losgemaakt: Number(info.changes) || 0, filters: filterOverzicht() });
    return;
  }

  // Liedjes aan een filter koppelen of juist losmaken. Dit mag in één keer voor een hele reeks.
  if ((pad === '/api/beheer/filters/koppel' || pad === '/api/beheer/filters/los') && methode === 'POST') {
    if (!eisBeheerder()) return;
    const los = pad.endsWith('/los');
    const body = await leesJsonBody(req);
    const soort = String(body.soort || '');
    const waarde = String(body.waarde || '').trim();
    const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isFinite) : [];
    if (soort !== 'taal' && soort !== 'genre') { json(res, 400, { fout: 'Onbekend filter.' }); return; }
    if (!waarde) { json(res, 400, { fout: 'Kies eerst een taal of een genre.' }); return; }
    if (!ids.length) { json(res, 400, { fout: 'Er zijn geen liedjes opgegeven.' }); return; }
    let gedaan = 0;
    for (const id of ids) {
      if (!vindLiedje(id)) continue;
      if (los) {
        db.prepare('DELETE FROM liedje_filters WHERE liedje_id = ? AND soort = ? AND waarde = ?').run(id, soort, waarde);
      } else {
        db.prepare('INSERT OR IGNORE INTO liedje_filters (liedje_id, soort, waarde) VALUES (?, ?, ?)').run(id, soort, waarde);
      }
      gedaan++;
    }
    laadFilters();
    json(res, 200, { ok: true, aantal: gedaan, soort, waarde, los, filters: filterOverzicht() });
    return;
  }

  // --- inloggen met Google ---
  if (pad === '/api/inloggen' && methode === 'GET') {
    const g = gebruikerVanSessie(req);
    json(res, 200, {
      ingesteld: googleKlaar(),
      terugkeer: isBeheerder(req) ? terugkeerAdres(req) : '',
      aangemeld: g ? { naam: g.naam, email: g.email, profiel_id: Number(g.profiel_id), rol: g.rol } : null
    });
    return;
  }
  if (pad === '/api/inloggen/instellingen' && methode === 'POST') {
    if (!eisBeheerder()) return;
    const body = await leesJsonBody(req);
    if (Object.prototype.hasOwnProperty.call(body, 'client_id')) zetInstelling('google_client_id', String(body.client_id || '').trim().slice(0, 200));
    if (Object.prototype.hasOwnProperty.call(body, 'client_secret')) zetInstelling('google_client_secret', String(body.client_secret || '').trim().slice(0, 200));
    if (Object.prototype.hasOwnProperty.call(body, 'terugkeer')) zetInstelling('google_terugkeer', String(body.terugkeer || '').trim().slice(0, 200));
    json(res, 200, {
      ok: true,
      ingesteld: googleKlaar(),
      terugkeer: terugkeerAdres(req),
      melding: googleKlaar()
        ? 'Bewaard. Zet dit adres ook als terugkeer-URL in de Google-console en log daarna in met Google.'
        : 'Bewaard. Vul de client-ID en het geheim in om inloggen met Google aan te zetten.'
    });
    return;
  }
  if (pad === '/api/inloggen/google' && methode === 'GET') {
    googleStart(req, res, query);
    return;
  }
  if (pad === '/api/inloggen/google/terug' && methode === 'GET') {
    await googleTerug(req, res, query);
    return;
  }
  if (pad === '/api/gebruikers' && methode === 'GET') {
    if (!isBeheerder(req)) { json(res, 403, { fout: 'Alleen de beheerder ziet wie er zijn aangemeld.' }); return; }
    const rijen = db.prepare('SELECT id, email, naam, profiel_id, rol, aangemaakt, gezien FROM gebruikers ORDER BY id').all();
    json(res, 200, {
      gebruikers: rijen.map(r => ({
        id: Number(r.id), email: r.email, naam: r.naam, profiel_id: Number(r.profiel_id),
        rol: r.rol, aangemaakt: r.aangemaakt, gezien: r.gezien
      }))
    });
    return;
  }
  if (pad === '/api/gebruikers/los' && methode === 'POST') {
    if (!isBeheerder(req)) { json(res, 403, { fout: 'Alleen de beheerder kan een aanmelding losmaken.' }); return; }
    const body = await leesJsonBody(req);
    const id = Number(body.id || 0);
    const rij = id ? db.prepare('SELECT id FROM gebruikers WHERE id = ?').get(id) : null;
    if (!rij) { json(res, 404, { fout: 'Die aanmelding staat niet in de lijst.' }); return; }
    db.prepare('DELETE FROM sessies WHERE gebruiker_id = ?').run(id);
    db.prepare('DELETE FROM gebruikers WHERE id = ?').run(id);
    json(res, 200, { ok: true, melding: 'De aanmelding is losgemaakt. De gegevens van dat profiel blijven staan.' });
    return;
  }
  if (pad === '/api/profielen' && methode === 'GET') {
    json(res, 200, { profielen: profielLijst(), actief: profielVan(req, query) });
    return;
  }
  // --- beheerder: wachtwoord instellen, inloggen, uitloggen ---
  if (pad === '/api/beheer' && methode === 'GET') {
    json(res, 200, {
      ingesteld: !!wachtwoordAfdruk(),
      ingelogd: isBeheerder(req),
      minLengte: beheer.MIN_LENGTE,
      dagen: beheer.SESSIE_DAGEN
    });
    return;
  }
  // Hoe vol zit de schijf? Met de reservekopieën van het bijwerken erbij en de grootste mappen,
  // zodat je weet waar de ruimte naartoe is.
  if (pad === '/api/beheer/schijf' && methode === 'GET') {
    if (!eisBeheerder()) return;
    const ruimte = schijf.vrijeRuimte(DATA_DIR);
    const kopieen = schijf.reservekopieen(DATA_DIR);
    let grootste = [];
    try {
      grootste = fs.readdirSync(DATA_DIR, { withFileTypes: true })
        .filter(d => d.isDirectory() && d.name !== schijf.VOORVOEGSEL.slice(0, -1))
        .map(d => ({ naam: d.name, bytes: schijf.mapGrootte(path.join(DATA_DIR, d.name)) }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 8);
    } catch (e) { grootste = []; }
    json(res, 200, {
      vrij: ruimte ? ruimte.vrij : null,
      totaal: ruimte ? ruimte.totaal : null,
      vrijTekst: schijf.leesbaar(ruimte && ruimte.vrij),
      totaalTekst: schijf.leesbaar(ruimte && ruimte.totaal),
      map: DATA_DIR,
      reservekopieen: kopieen.map(k => ({ naam: k.naam, nieuwste: k.nieuwste, bytes: k.bytes, tekst: schijf.leesbaar(k.bytes), wanneer: k.wanneer })),
      grootste: grootste.map(g => ({ naam: g.naam, bytes: g.bytes, tekst: schijf.leesbaar(g.bytes) })),
    });
    return;
  }

  // De oude reservekopieën opruimen. De nieuwste blijft staan, zodat een mislukte bijwerking
  // altijd terug te draaien is.
  if (pad === '/api/beheer/schijf/opruimen' && methode === 'POST') {
    if (!eisBeheerder()) return;
    const uitkomst = schijf.ruimReserveOp(DATA_DIR);
    const ruimte = schijf.vrijeRuimte(DATA_DIR);
    json(res, 200, {
      verwijderd: uitkomst.verwijderd,
      bewaard: uitkomst.bewaard,
      vrijgemaaktTekst: schijf.leesbaar(uitkomst.vrijgemaakt),
      vrijTekst: schijf.leesbaar(ruimte && ruimte.vrij),
    });
    return;
  }

  if (pad === '/api/beheer/wachtwoord' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const nieuw = String(body.wachtwoord || '');
    const afdruk = wachtwoordAfdruk();
    // De eerste keer mag het zonder inloggen (er is nog niets om in te loggen); daarna alleen
    // als je de beheerder bent, en met het oude wachtwoord erbij.
    if (afdruk) {
      if (!isBeheerder(req)) { json(res, 403, { fout: 'Log eerst in als beheerder.' }); return; }
      if (!beheer.controleerWachtwoord(String(body.oud || ''), afdruk)) {
        json(res, 401, { fout: 'Het oude wachtwoord klopt niet.' });
        return;
      }
    }
    if (!beheer.sterkGenoeg(nieuw)) {
      json(res, 400, { fout: 'Kies een wachtwoord van minstens ' + beheer.MIN_LENGTE + ' tekens.' });
      return;
    }
    zetInstelling(SLEUTEL_WACHTWOORD, beheer.hashWachtwoord(nieuw));
    // Iedereen die nog ingelogd was moet opnieuw inloggen; deze sessie zetten we meteen klaar,
    // zodat je niet direct na het instellen weer moet inloggen.
    db.prepare('DELETE FROM sessies').run();
    beginSessie(res);
    json(res, 200, { ok: true, ingesteld: true, ingelogd: true });
    return;
  }
  if (pad === '/api/beheer/inloggen' && methode === 'POST') {
    const body = await leesJsonBody(req);
    if (teVeelPogingen(req)) {
      json(res, 429, { fout: 'Te veel foute pogingen. Probeer het over een kwartier weer.' });
      return;
    }
    const afdruk = wachtwoordAfdruk();
    if (!afdruk) { json(res, 400, { fout: 'Er is nog geen beheerderswachtwoord ingesteld.' }); return; }
    if (!beheer.controleerWachtwoord(String(body.wachtwoord || ''), afdruk)) {
      telPoging(req, false);
      json(res, 401, { fout: 'Dat wachtwoord klopt niet.' });
      return;
    }
    telPoging(req, true);
    beginSessie(res);
    json(res, 200, { ok: true, ingelogd: true });
    return;
  }
  if (pad === '/api/beheer/uitloggen' && methode === 'POST') {
    beeindigSessie(req, res);
    json(res, 200, { ok: true, ingelogd: false });
    return;
  }

  // Alles wat iets toevoegt of verandert, hoort bij de beheerder: ingelogd zijn én in het
  // beheerdersprofiel werken.
  if (beheerNodig(pad, methode) && !(isBeheerder(req) && isBeheerProfiel(req, query))) {
    const ingelogd = isBeheerder(req);
    json(res, 403, {
      fout: ingelogd
        ? 'Dit hoort bij het beheerdersprofiel (' + beheerProfiel().naam + '). Kies dat profiel en probeer het opnieuw.'
        : 'Alleen de beheerder kan muziek en liedjes toevoegen. Kies het profiel ' + beheerProfiel().naam +
          ' en log daar in (tabblad Toevoegen).',
      beheer: true,
      ingelogd
    });
    return;
  }

  if (pad === '/api/downloadbestemmingen' && methode === 'GET') {
    if (!(isBeheerder(req) && isBeheerProfiel(req, query))) {
      json(res, 403, { fout: 'Alleen Admin kan downloadbestemmingen bekijken.' });
      return;
    }
    json(res, 200, downloadBestemmingenBeeld());
    return;
  }
  if (pad === '/api/downloadbestemmingen' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const actie = String(body.actie || '');
    let eigen = leesEigenDownloadBestemmingen();

    if (actie === 'toevoegen') {
      const naam = String(body.naam || '').trim();
      const type = String(body.type || '');
      const ruwePad = String(body.pad || '').trim();
      if (!naam || naam.length > 40 || /[\u0000-\u001f\u007f]/.test(naam)) {
        json(res, 400, { fout: 'Geef de bestemming een naam van hoogstens 40 tekens.' });
        return;
      }
      if (!DOWNLOAD_SOORTEN.includes(type)) {
        json(res, 400, { fout: 'Kies Lokaal, NAS, Google Drive of OneDrive.' });
        return;
      }
      if (!path.isAbsolute(ruwePad) || ruwePad.length > 1024) {
        json(res, 400, { fout: 'Vul het volledige pad naar een bestaande map in.' });
        return;
      }
      let pad;
      try { pad = fs.realpathSync(path.resolve(ruwePad)); }
      catch (e) { json(res, 400, { fout: 'Die map bestaat nog niet of is niet bereikbaar.' }); return; }
      if (pad === path.parse(pad).root) {
        json(res, 400, { fout: 'Kies een downloadmap, niet de hoofdmap van de schijf.' });
        return;
      }
      if (eigen.length >= MAX_DOWNLOAD_BESTEMMINGEN) {
        json(res, 400, { fout: 'Je kunt hoogstens ' + MAX_DOWNLOAD_BESTEMMINGEN + ' eigen downloadmappen bewaren.' });
        return;
      }
      const bestaand = downloadBestemmingen();
      if (bestaand.some(x => x.pad === pad || x.naam.toLowerCase() === naam.toLowerCase())) {
        json(res, 409, { fout: 'Die naam of map staat al in de keuzelijst.' });
        return;
      }
      const doel = { id: 'extra-' + crypto.randomBytes(8).toString('hex'), naam, type, pad };
      const fout = downloadBestemmingFout(doel, true);
      if (fout) { json(res, 400, { fout }); return; }
      eigen.push(doel);
      zetInstelling(DOWNLOAD_BESTEMMINGEN_SLEUTEL, JSON.stringify(eigen));
      json(res, 201, Object.assign({ ok: true }, downloadBestemmingenBeeld()));
      return;
    }

    if (actie === 'selecteer') {
      if (OPHAAL.standVan().status === 'bezig') {
        json(res, 409, { fout: 'Wacht tot de download klaar is voordat je de bestemming wijzigt.' });
        return;
      }
      const id = String(body.id || '');
      const doel = downloadBestemmingen().find(x => x.id === id);
      if (!doel) { json(res, 404, { fout: 'Die downloadbestemming staat niet in de keuzelijst.' }); return; }
      const fout = downloadBestemmingFout(doel, true);
      if (fout) { json(res, 400, { fout }); return; }
      ACTIEVE_DOWNLOAD_BESTEMMING_ID = doel.id;
      DOWNLOAD_BESTEMMING_EXPLICIET = true;
      zetInstelling(DOWNLOAD_BESTEMMING_ACTIEF_SLEUTEL, doel.id);
      stelDownloaderIn(doel, false);
      json(res, 200, Object.assign({ ok: true }, downloadBestemmingenBeeld()));
      return;
    }

    if (actie === 'verwijderen') {
      const id = String(body.id || '');
      if (id === ACTIEVE_DOWNLOAD_BESTEMMING_ID) {
        json(res, 409, { fout: 'Kies eerst een andere downloadbestemming voordat je deze map verwijdert.' });
        return;
      }
      if (!eigen.some(x => x.id === id)) {
        json(res, 404, { fout: 'Alleen een zelf toegevoegde map kan worden verwijderd.' });
        return;
      }
      eigen = eigen.filter(x => x.id !== id);
      zetInstelling(DOWNLOAD_BESTEMMINGEN_SLEUTEL, JSON.stringify(eigen));
      json(res, 200, Object.assign({ ok: true }, downloadBestemmingenBeeld()));
      return;
    }

    json(res, 400, { fout: 'Onbekende actie voor de downloadbestemmingen.' });
    return;
  }

  // --- cloudopslag koppelen (rclone) ---
  if (pad === '/api/cloud' && methode === 'GET') {
    if (!(isBeheerder(req) && isBeheerProfiel(req, query))) {
      json(res, 403, { fout: 'Alleen Admin kan de cloudkoppeling bekijken.' });
      return;
    }
    json(res, 200, cloudStand());
    return;
  }
  if (pad === '/api/cloud' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const actie = String(body.actie || '');
    const slot = cloudSlotVan(body.slot);

    if (actie === 'aanmelden') {
      const soort = CLOUD_SOORTEN[String(body.soort || 'gdrive')] ? String(body.soort || 'gdrive') : 'gdrive';
      const gelezen = leesCloudToken(body.token);
      if (gelezen.fout) { json(res, 400, { fout: gelezen.fout }); return; }
      const eigen = leesCloudSleutel(body.clientId, body.clientSecret);
      if (eigen.fout) { json(res, 400, { fout: eigen.fout }); return; }
      if (!rcloneVersie().aanwezig) {
        json(res, 409, { fout: 'rclone staat nog niet op deze machine. Draai eerst het hostcommando op je Proxmox-host.' });
        return;
      }
      try { schrijfCloudRemote(slot, soort, gelezen.token, eigen.sleutel); }
      catch (e) { json(res, 500, { fout: 'De aanmelding kon niet worden opgeslagen: ' + (e.message || e) }); return; }
      // Kijken of de aanmelding echt werkt; opslaan bewijst nog geen verbinding.
      const remote = cloudRemoteNaam(slot, soort);
      const proef = await draaiHulp(CLOUD_RCLONE, ['lsd', remote + ':', '--max-depth', '1', '--config', CLOUD_CONF], { timeout: 30000 });
      const staat = leesCloudKoppeling(slot);
      staat.soort = soort;
      bewaarCloudKoppeling(staat);
      const antwoord = { ok: true, bereikbaar: proef.code === 0, stand: cloudStand() };
      if (antwoord.bereikbaar) {
        antwoord.melding = 'De aanmelding van ' + CLOUD_SOORTEN[soort].naam + ' is opgeslagen en werkt' +
          (eigen.sleutel ? ' (met je eigen sleutel)' : '') + '. Kies nu de map en druk op Koppelen.';
      } else {
        const reden = String(proef.fout || '').split('\n').map(r => r.trim()).filter(Boolean).slice(-2).join(' ').slice(0, 220);
        antwoord.fout = 'De aanmelding is opgeslagen, maar ' + CLOUD_SOORTEN[soort].naam + ' antwoordt niet' +
          (reden ? ': ' + reden : '. Controleer de internetverbinding en probeer het opnieuw.');
      }
      json(res, 200, antwoord);
      return;
    }

    if (actie === 'koppelen') {
      const staat = leesCloudKoppeling(slot);
      if (CLOUD_SOORTEN[String(body.soort || staat.soort)]) staat.soort = String(body.soort || staat.soort);
      const pad = String(body.pad || '').trim().slice(0, 200);
      if (/[\\\r\n\t]/.test(pad) || pad.startsWith('/')) {
        json(res, 400, { fout: 'Vul de naam van een map in je ' + CLOUD_SOORTEN[staat.soort].naam +
          ' in, zonder schuine strepen — bijvoorbeeld Muziek. Leeg laten mag ook (dan koppel je alles).' });
        return;
      }
      staat.pad = pad;
      bewaarCloudKoppeling(staat);
      const uit = await cloudKoppelAan(staat);
      if (!uit.ok) { json(res, 409, { fout: uit.fout, stand: cloudStand() }); return; }
      json(res, 200, {
        ok: true,
        melding: uit.al ? 'De koppeling stond al en is bereikbaar.' :
          'De koppeling is gezet en de map is bereikbaar. Nieuwe downloads kunnen hier ook naartoe.',
        stand: cloudStand()
      });
      return;
    }

    if (actie === 'los') {
      const uit = await cloudKoppelUit(slot);
      if (!uit.ok) { json(res, 409, { fout: uit.fout, stand: cloudStand() }); return; }
      json(res, 200, {
        ok: true,
        melding: 'De koppeling is losgemaakt. De aanmelding blijft bewaard, dus opnieuw koppelen kan zo.',
        stand: cloudStand()
      });
      return;
    }

    json(res, 400, { fout: 'Onbekende actie voor de cloudkoppeling.' });
    return;
  }

  if (pad === '/api/profielen' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const naam = String(body.naam || '').trim().slice(0, 40);
    if (!naam) { json(res, 400, { fout: 'Geef het profiel een naam.' }); return; }
    if (profielLijst().some(p => p.naam.toLowerCase() === naam.toLowerCase())) {
      json(res, 409, { fout: 'Er is al een profiel met die naam.' });
      return;
    }
    const info = db.prepare('INSERT INTO profielen (naam, aangemaakt) VALUES (?, ?)').run(naam, new Date().toISOString());
    json(res, 201, { ok: true, profiel: { id: Number(info.lastInsertRowid), naam }, profielen: profielLijst() });
    return;
  }
  const profielMatch = pad.match(/^\/api\/profielen\/(\d+)$/);
  if (profielMatch && (methode === 'PUT' || methode === 'PATCH')) {
    const body = await leesJsonBody(req);
    const naam = String(body.naam || '').trim().slice(0, 40);
    if (!naam) { json(res, 400, { fout: 'Geef het profiel een naam.' }); return; }
    const id = Number(profielMatch[1]);
    if (!db.prepare('SELECT id FROM profielen WHERE id = ?').get(id)) { json(res, 404, { fout: 'Profiel niet gevonden' }); return; }
    db.prepare('UPDATE profielen SET naam = ? WHERE id = ?').run(naam, id);
    json(res, 200, { ok: true, profielen: profielLijst() });
    return;
  }
  if (profielMatch && methode === 'DELETE') {
    const id = Number(profielMatch[1]);
    if (!db.prepare('SELECT id FROM profielen WHERE id = ?').get(id)) { json(res, 404, { fout: 'Profiel niet gevonden' }); return; }
    if (Number(id) === Number(beheerProfiel().id)) {
      json(res, 400, { fout: 'Het beheerdersprofiel kan niet worden verwijderd: daarin zit het gereedschap om muziek toe te voegen.' });
      return;
    }
    // het laatste profiel kan niet weg { json(res, 400, { fout: 'Het laatste profiel kun je niet verwijderen.' }); return; }
    for (const tabel of ['favorieten', 'liedje_labels', 'labels', 'gespeeld', 'oefensessies', 'aantekeningen', 'deellinks']) {
      db.prepare(`DELETE FROM ${tabel} WHERE profiel_id = ?`).run(id);
    }
    db.prepare('DELETE FROM profielen WHERE id = ?').run(id);
    json(res, 200, { ok: true, profielen: profielLijst() });
    return;
  }

  // --- wat dit profiel heeft: favorieten, labels, geschiedenis ---
  if (pad === '/api/persoonlijk' && methode === 'GET') {
    const profielId = profielVan(req, query);
    const p = persoonlijk(profielId);
    json(res, 200, {
      profiel: profielId,
      profielen: profielLijst(),
      favorieten: p.favorieten,
      labels: p.labels,
      perLiedje: p.perLiedje,
      gespeeld: p.gespeeld
    });
    return;
  }

  // --- een liedje al dan niet favoriet maken ---
  if (pad === '/api/favoriet' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const profielId = profielVan(req, query);
    if (!vindLiedje(body.liedje)) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const nummer = Number(body.liedje);
    const aan = body.aan === undefined ? true : !!body.aan;
    if (aan) {
      db.prepare('INSERT INTO favorieten (profiel_id, liedje_id, aangeemaakt) VALUES (?, ?, ?) ON CONFLICT(profiel_id, liedje_id) DO NOTHING')
        .run(profielId, nummer, new Date().toISOString());
    } else {
      db.prepare('DELETE FROM favorieten WHERE profiel_id = ? AND liedje_id = ?').run(profielId, nummer);
    }
    json(res, 200, { ok: true, favoriet: aan, liedje: nummer });
    return;
  }

  // --- je eigen aantekening bij een liedje (per profiel) ---
  if (pad === '/api/aantekening' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const profielId = profielVan(req, query);
    if (!vindLiedje(body.liedje)) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const nummer = Number(body.liedje);
    const tekst = String(body.tekst === undefined ? '' : body.tekst).trim().slice(0, 500);
    if (tekst) {
      db.prepare('INSERT INTO aantekeningen (profiel_id, liedje_id, tekst, gewijzigd) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT(profiel_id, liedje_id) DO UPDATE SET tekst = excluded.tekst, gewijzigd = excluded.gewijzigd')
        .run(profielId, nummer, tekst, new Date().toISOString());
    } else {
      db.prepare('DELETE FROM aantekeningen WHERE profiel_id = ? AND liedje_id = ?').run(profielId, nummer);
    }
    json(res, 200, { ok: true, liedje: nummer, aantekening: tekst });
    return;
  }

  // --- labels van dit profiel ---
  if (pad === '/api/labels' && methode === 'GET') {
    json(res, 200, { labels: persoonlijk(profielVan(req, query)).labels });
    return;
  }
  if (pad === '/api/labels' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const profielId = profielVan(req, query);
    const naam = String(body.naam || '').trim().slice(0, 30);
    if (!naam) { json(res, 400, { fout: 'Geef het label een naam.' }); return; }
    const bestaand = db.prepare('SELECT id FROM labels WHERE profiel_id = ? AND LOWER(naam) = LOWER(?)').get(profielId, naam);
    if (bestaand) { json(res, 200, { ok: true, id: Number(bestaand.id), labels: persoonlijk(profielId).labels }); return; }
    const info = db.prepare('INSERT INTO labels (profiel_id, naam, aangemaakt) VALUES (?, ?, ?)').run(profielId, naam, new Date().toISOString());
    json(res, 201, { ok: true, id: Number(info.lastInsertRowid), labels: persoonlijk(profielId).labels });
    return;
  }
  const labelMatch = pad.match(/^\/api\/labels\/(\d+)$/);
  if (labelMatch && methode === 'DELETE') {
    const profielId = profielVan(req, query);
    const id = Number(labelMatch[1]);
    const rij = db.prepare('SELECT id FROM labels WHERE id = ? AND profiel_id = ?').get(id, profielId);
    if (!rij) { json(res, 404, { fout: 'Label niet gevonden' }); return; }
    db.prepare('DELETE FROM liedje_labels WHERE profiel_id = ? AND label_id = ?').run(profielId, id);
    db.prepare('DELETE FROM labels WHERE id = ? AND profiel_id = ?').run(id, profielId);
    json(res, 200, { ok: true, labels: persoonlijk(profielId).labels });
    return;
  }

  // --- een label aan een liedje hangen of eraf halen ---
  if (pad === '/api/liedje-label' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const profielId = profielVan(req, query);
    if (!vindLiedje(body.liedje)) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const nummer = Number(body.liedje);
    let labelId = Number(body.label);
    if (!labelId && body.naam) {
      const naam = String(body.naam).trim().slice(0, 30);
      if (!naam) { json(res, 400, { fout: 'Geef het label een naam.' }); return; }
      const bestaand = db.prepare('SELECT id FROM labels WHERE profiel_id = ? AND LOWER(naam) = LOWER(?)').get(profielId, naam);
      labelId = bestaand ? Number(bestaand.id)
        : Number(db.prepare('INSERT INTO labels (profiel_id, naam, aangemaakt) VALUES (?, ?, ?)').run(profielId, naam, new Date().toISOString()).lastInsertRowid);
    }
    if (!db.prepare('SELECT id FROM labels WHERE id = ? AND profiel_id = ?').get(labelId, profielId)) {
      json(res, 404, { fout: 'Label niet gevonden' });
      return;
    }
    const aan = body.aan === undefined ? true : !!body.aan;
    if (aan) {
      db.prepare('INSERT INTO liedje_labels (profiel_id, liedje_id, label_id) VALUES (?, ?, ?) ON CONFLICT(profiel_id, liedje_id, label_id) DO NOTHING')
        .run(profielId, nummer, labelId);
    } else {
      db.prepare('DELETE FROM liedje_labels WHERE profiel_id = ? AND liedje_id = ? AND label_id = ?').run(profielId, nummer, labelId);
    }
    json(res, 200, { ok: true, aan, labels: persoonlijk(profielId).labels });
    return;
  }

  // --- een liedje als gespeeld noteren (voor 'laatst gespeeld') ---
  if (pad === '/api/gespeeld' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const profielId = profielVan(req, query);
    if (!vindLiedje(body.liedje)) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    db.prepare(`INSERT INTO gespeeld (profiel_id, liedje_id, moment, aantal) VALUES (?, ?, ?, 1)
        ON CONFLICT(profiel_id, liedje_id) DO UPDATE SET moment = excluded.moment, aantal = aantal + 1`)
      .run(profielId, Number(body.liedje), new Date().toISOString());
    json(res, 200, { ok: true });
    return;
  }

  // --- een oefensessie opslaan (de trainer stuurt dit na het stoppen) ---
  if (pad === '/api/oefenen' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const profielId = profielVan(req, query);
    const soort = String(body.soort || '').slice(0, 20) || 'oefening';
    const seconden = Math.max(0, Math.min(4 * 3600, Math.round(Number(body.seconden) || 0)));
    const wissels = Math.max(0, Math.min(100000, Math.round(Number(body.wissels) || 0)));
    const akkoorden = Array.isArray(body.akkoorden) ? body.akkoorden.slice(0, 40).map(a => String(a).slice(0, 8)).join(' ') : '';
    if (!seconden && !wissels) { json(res, 400, { fout: 'Een lege oefensessie slaan we niet op.' }); return; }
    db.prepare('INSERT INTO oefensessies (profiel_id, moment, soort, seconden, wissels, akkoorden) VALUES (?, ?, ?, ?, ?, ?)')
      .run(profielId, new Date().toISOString(), soort, seconden, wissels, akkoorden);
    json(res, 201, { ok: true, statistieken: oefenstatistieken(profielId, 14) });
    return;
  }

  // --- oefenstatistieken van dit profiel ---
  if (pad === '/api/oefenen/statistieken' && methode === 'GET') {
    const profielId = profielVan(req, query);
    const p = persoonlijk(profielId);
    const statistieken = oefenstatistieken(profielId, query.get('dagen'));
    // hoe vaak elk liedje gespeeld is, nieuwste eerst — dat is meteen 'laatst gespeeld'
    const gespeeldeLiedjes = Object.entries(p.gespeeld)
      .map(([id, g]) => {
        const lied = vindLiedje(Number(id));
        return lied ? { id: Number(id), titel: lied.titel, artiest: lied.artiest, moment: g.moment, aantal: g.aantal } : null;
      })
      .filter(Boolean)
      .sort((a, b) => String(b.moment).localeCompare(String(a.moment)))
      .slice(0, 20);
    json(res, 200, {
      profiel: profielId,
      statistieken,
      gespeeldeLiedjes,
      aantalFavorieten: p.favorieten.length,
      aantalLabels: p.labels.length
    });
    return;
  }

  // --- de wachter: automatisch nieuwe muziek omzetten en naar updates kijken ---
  if (pad === '/api/wachter' && methode === 'GET') {
    json(res, 200, wachterBeeld());
    return;
  }
  if (pad === '/api/wachter' && methode === 'POST') {
    const body = await leesJsonBody(req);
    if (body.aan !== undefined) {
      WACHTER.aan = !!body.aan;
      zetInstelling('wacht_map_aan', WACHTER.aan ? '1' : '0');
    }
    if (body.minuten !== undefined) {
      WACHTER.minuten = Math.max(5, Math.min(24 * 60, parseInt(body.minuten, 10) || WACHTER.minuten));
      zetInstelling('wacht_map_minuten', String(WACHTER.minuten));
    }
    if (body.mappen !== undefined && Array.isArray(body.mappen)) {
      zetMappen(body.mappen);
    }
    if (body.map !== undefined) {
      // De eerste map blijft de hoofdmap; de rest van de lijst blijft staan.
      const eerste = String(body.map || '').trim();
      const rest = leesMappen().slice(1);
      zetMappen(eerste ? [eerste].concat(rest) : rest);
    }
    if (body.perRonde !== undefined) {
      WACHTER.perRonde = Math.max(1, Math.min(50, parseInt(body.perRonde, 10) || WACHTER.perRonde));
      zetInstelling('wacht_map_per_ronde', String(WACHTER.perRonde));
    }
    json(res, 200, { ok: true, wachter: wachterBeeld() });
    return;
  }
  if (pad === '/api/wachter/nu' && methode === 'POST') {
    await wachterRonde(true);
    json(res, 200, { ok: true, wachter: wachterBeeld() });
    return;
  }

  // --- back-up ---
  // Opruimen: eerst kijken wat er op te ruimen valt, dan pas opruimen.
  // Dubbele nummers: alleen kijken, nooit weghalen. Alleen de beheerder ziet dit overzicht.
  if (pad === '/api/dubbelen' && methode === 'GET') {
    if (!eisBeheerder()) return;
    json(res, 200, dubbeleNummers());
    return;
  }
  if (pad === '/api/opruimen' && methode === 'GET') {
    if (!eisBeheerder()) return;
    json(res, 200, scanOpruimen());
    return;
  }
  if (pad === '/api/opruimen' && methode === 'POST') {
    if (!eisBeheerder()) return;
    const opruimBody = await leesJsonBody(req);
    json(res, 200, voerOpruimenUit(opruimBody.wat));
    return;
  }

  if (pad === '/api/backup' && methode === 'GET') {
    json(res, 200, backupBeeld());
    return;
  }
  if (pad === '/api/backup' && methode === 'POST') {
    const body = await leesJsonBody(req);
    if (body.aan !== undefined) {
      BACKUP.aan = !!body.aan;
      zetInstelling('backup_aan', BACKUP.aan ? '1' : '0');
    }
    if (body.map !== undefined) {
      const mapPad = String(body.map || '').trim();
      if (mapPad && !path.isAbsolute(mapPad)) {
        json(res, 400, { fout: 'Gebruik een volledig pad voor de back-upmap, bijvoorbeeld /mnt/Nas/Nas-Opslag/akkoordkast-backup.' });
        return;
      }
      BACKUP.map = mapPad ? path.resolve(mapPad) : '';
      zetInstelling('backup_map', BACKUP.map);
    }
    if (body.bewaren !== undefined) {
      BACKUP.bewaren = Math.max(1, Math.min(100, parseInt(body.bewaren, 10) || BACKUP.bewaren));
      zetInstelling('backup_bewaren', String(BACKUP.bewaren));
    }
    json(res, 200, { ok: true, backup: backupBeeld() });
    return;
  }
  if (pad === '/api/backup/nu' && methode === 'POST') {
    const uit = maakBackup();
    if (!uit.ok) { json(res, 400, { fout: uit.fout, backup: backupBeeld() }); return; }
    json(res, 201, { ok: true, uitkomst: uit, backup: backupBeeld() });
    return;
  }

  // --- oefenen per week ---
  if (pad === '/api/oefenen/weken' && methode === 'GET') {
    const profielId = profielVan(req, query);
    const aantal = Math.max(1, Math.min(52, parseInt(query.get('weken'), 10) || 8));
    const rijen = db.prepare('SELECT moment, seconden, wissels, akkoorden FROM oefensessies WHERE profiel_id = ?').all(profielId);
    json(res, 200, { weken: week.groepeerPerWeek(rijen, aantal), aantal });
    return;
  }

  // --- versie en bijwerken ---
  // Iedereen mag zien welke versie er draait (de pagina zet hem in de kop); de velden over het
  // bijwerken komen er alleen bij voor de beheerder.
  if (pad === '/api/versie' && methode === 'GET') {
    const uit = {
      versie: VERSIE,
      commit: korteCommit(),
      liedjes: bron.alle().length
    };
    if (isBeheerder(req)) {
      uit.gestart = GESTART;
      uit.updateMogelijk = updateMogelijk();
      uit.updateScript = updateMogelijk() ? UPDATE_SCRIPT : '';
      uit.updateCommando = updateCommando();
      uit.muziekmap = STANDAARD_MUZIEKMAP;
    }
    json(res, 200, uit);
    return;
  }
  if (pad === '/api/versie/controle' && methode === 'GET') {
    const laatste = await laatsteVersieOpGitHub();
    const hier = korteCommit();
    const nieuwer = !!(laatste.sha && hier && isNieuwereVersie(laatste.sha, hier));
    json(res, 200, {
      hier: hier,
      laatste: laatste,
      nieuwer: nieuwer,
      updateMogelijk: updateMogelijk(),
      updateCommando: updateCommando()
    });
    return;
  }
  if (pad === '/api/update' && methode === 'POST') {
    if (!updateMogelijk()) {
      json(res, 400, {
        fout: 'Bijwerken vanuit de app staat niet aan op deze machine. Draai de opdracht hieronder op je Proxmox-host.',
        commando: updateCommando()
      });
      return;
    }
    const r = spawnSync('bash', [UPDATE_SCRIPT], { cwd: __dirname, encoding: 'utf8', timeout: 180000 });
    const uitvoer = ((r.stdout || '') + (r.stderr || '')).slice(-4000);
    if (r.status === 0) {
      json(res, 200, { ok: true, uitvoer: uitvoer, commando: UPDATE_SCRIPT, herstart: true });
      // De nieuwe bestanden staan op hun plek, maar deze dienst draait nog de oude code in het
      // geheugen. Daarom stopt hij hier: systemd (Restart=always) start hem meteen opnieuw op met
      // de nieuwe versie. De pagina wacht daarop en ververscht zichzelf.
      console.log('bijgewerkt; de dienst start opnieuw op met de nieuwe versie');
      setTimeout(() => { try { process.exit(0); } catch (e) {} }, 1200);
    } else {
      json(res, 500, {
        fout: 'Het bijwerken stopte met code ' + r.status + '. De oude versie blijft draaien.',
        uitvoer: uitvoer,
        commando: UPDATE_SCRIPT
      });
    }
    return;
  }

  // --- liedjesboek: de hele selectie met bladmuziek, om in één keer te printen ---
  if (pad === '/api/boek' && methode === 'GET') {
    const profielId = profielVan(req, query);
    const max = Math.max(1, Math.min(120, parseInt(query.get('max'), 10) || 40));
    const uit = zoekLiedjes(query, profielId);
    const liedjes = uit.slice(0, max).map(lied => {
      const weer = weergave(lied, { transpose: query.get('transpose'), capoStand: query.get('capo') });
      return {
        id: weer.id,
        titel: weer.titel,
        artiest: weer.artiest,
        toonsoort: weer.toonsoort,
        tempo: weer.tempo,
        capo: weer.capo,
        strum: weer.strum,
        maatsoort: weer.maatsoort,
        transpositie: weer.transpositie,
        model: weer.model,
        akkoorden: weer.akkoorden,
        eigen: weer.eigen,
        bron: weer.bron,
        licentie: weer.licentie
      };
    });
    json(res, 200, {
      totaal: uit.length,
      aantal: liedjes.length,
      afgekapt: uit.length > liedjes.length,
      liedjes
    });
    return;
  }

  // --- artiesten (voor het filter) ---
  if (pad === '/api/artiesten' && methode === 'GET') {
    json(res, 200, { artiesten: artiestenMetEigen() });
    return;
  }

  // --- liedjes ---
  // --- setlists en optreden ---
  if (pad === '/api/setlists' && methode === 'GET') {
    json(res, 200, { profiel: profielVan(req, query), setlists: setlistsVan(profielVan(req, query)) });
    return;
  }
  if (pad === '/api/setlists' && methode === 'POST') {
    const profielId = profielVan(req, query);
    const body = await leesJsonBody(req);
    const naam = String(body.naam || '').trim().slice(0, 60) || 'Nieuwe setlist';
    const info = db.prepare('INSERT INTO setlists (profiel_id, naam, gemaakt) VALUES (?, ?, ?)')
      .run(profielId, naam, new Date().toISOString());
    const id = Number(info.lastInsertRowid);
    json(res, 201, { ok: true, setlist: setlistBeeld(setlistVan(profielId, id)), setlists: setlistsVan(profielId) });
    return;
  }
  // --- een setlist delen met iemand anders ---
  if (pad === '/api/delen' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const profielId = profielVan(req, query);
    const setlist = setlistVan(profielId, body.setlist);
    if (!setlist) { json(res, 404, { fout: 'Setlist niet gevonden' }); return; }
    const aantal = (setlist.liedjes || []).length;
    if (!aantal) { json(res, 400, { fout: 'Deze setlist is nog leeg. Zet er eerst liedjes in.' }); return; }
    const token = crypto.randomBytes(9).toString('hex');
    db.prepare('INSERT INTO deellinks (token, setlist_id, profiel_id, naam, gemaakt) VALUES (?, ?, ?, ?, ?)')
      .run(token, Number(setlist.id), profielId, setlist.naam, new Date().toISOString());
    const gastheer = String((req.headers && req.headers.host) || '').trim();
    json(res, 201, { ok: true, token: token, url: 'https://' + gastheer + '/d/' + token, naam: setlist.naam, liedjes: aantal });
    return;
  }
  if (pad === '/api/delen' && methode === 'GET') {
    const profielId = profielVan(req, query);
    json(res, 200, {
      links: db.prepare('SELECT token, setlist_id, naam, gemaakt FROM deellinks WHERE profiel_id = ? ORDER BY gemaakt DESC')
        .all(profielId).map(r => ({ token: r.token, setlist: Number(r.setlist_id), naam: r.naam, gemaakt: r.gemaakt }))
    });
    return;
  }
  if (pad === '/api/delen' && methode === 'DELETE') {
    const body = await leesJsonBody(req);
    const profielId = profielVan(req, query);
    const token = String(body.token || '').trim();
    const rij = db.prepare('SELECT token FROM deellinks WHERE token = ? AND profiel_id = ?').get(token, profielId);
    if (!rij) { json(res, 404, { fout: 'Deze deellink bestaat niet (meer).' }); return; }
    db.prepare('DELETE FROM deellinks WHERE token = ?').run(token);
    json(res, 200, { ok: true, ingetrokken: token });
    return;
  }

  // --- verzoekjes: liedjes waar iemand om vraagt (voor het optreden) ---
  // Ieder profiel mag een verzoekje doen; de beheerder ziet de lijst en ruimt op. Een verzoekje
  // bewaart alleen de liedje-id en wie het vroeg — geen muziek, geen geschiedenis.
  if (pad === '/api/verzoek' && methode === 'POST') {
    const profielId = profielVan(req, query);
    const body = await leesJsonBody(req);
    const liedjeId = Number(body.liedje || 0);
    const vraag = String(body.vraag || '').trim().slice(0, 120);
    const lied = liedjeId ? vindLiedje(liedjeId) : null;
    if (liedjeId && !lied) { json(res, 404, { fout: 'Dat liedje bestaat niet (meer).' }); return; }
    // Geen liedje uit het boek, maar wel een vraag ("speel eens Piano man")? Dat mag ook — de
    // beheerder ziet dan dat het nummer nog niet in het liedboek staat.
    if (!lied && !vraag) { json(res, 404, { fout: 'Dat liedje bestaat niet (meer).' }); return; }
    if (!lied && vraag.length < 2) { json(res, 400, { fout: 'Vul in om welk liedje het gaat.' }); return; }
    const bericht = String(body.bericht || '').trim().slice(0, 200);
    const naam = String((db.prepare('SELECT naam FROM profielen WHERE id = ?').get(profielId) || {}).naam || '').slice(0, 60);
    const moment = new Date().toISOString();
    // Vraagt hetzelfde profiel hetzelfde liedje (of dezelfde vraag) nog een keer? Dan is het één
    // verzoekje, met het nieuwste bericht en moment — geen dubbele regels in de lijst.
    const bestaand = db.prepare('SELECT id FROM verzoeken WHERE profiel_id = ? AND liedje_id = ? AND vraag = ? AND gedaan = 0').get(profielId, lied ? liedjeId : 0, lied ? '' : vraag);
    if (bestaand) {
      db.prepare('UPDATE verzoeken SET bericht = ?, gemaakt = ? WHERE id = ?').run(bericht, moment, bestaand.id);
    } else {
      db.prepare('INSERT INTO verzoeken (profiel_id, naam, liedje_id, vraag, bericht, gemaakt) VALUES (?, ?, ?, ?, ?, ?)')
        .run(profielId, naam, lied ? liedjeId : 0, lied ? '' : vraag, bericht, moment);
    }
    // De lijst blijft behapbaar: boven de tweehonderd verzoekjes vallen de oudste af.
    db.prepare('DELETE FROM verzoeken WHERE id NOT IN (SELECT id FROM verzoeken ORDER BY id DESC LIMIT 200)').run();
    json(res, 201, { ok: true, verzoeken: verzoekenLijst() });
    return;
  }
  if (pad === '/api/verzoeken' && methode === 'GET') {
    json(res, 200, { verzoeken: verzoekenLijst() });
    return;
  }
  if (pad === '/api/verzoeken/afvinken' && methode === 'POST') {
    if (!isBeheerder(req)) { json(res, 403, { fout: 'Alleen de beheerder ruimt verzoekjes op.' }); return; }
    const body = await leesJsonBody(req);
    const id = Number(body.id || 0);
    const actie = String(body.actie || 'gedaan') === 'weg' ? 'weg' : 'gedaan';
    const rij = db.prepare('SELECT id FROM verzoeken WHERE id = ?').get(id);
    if (!rij) { json(res, 404, { fout: 'Dat verzoekje bestaat niet (meer).' }); return; }
    if (actie === 'weg') {
      db.prepare('DELETE FROM verzoeken WHERE id = ?').run(id);
    } else {
      db.prepare('UPDATE verzoeken SET gedaan = 1, gedaan_op = ? WHERE id = ?').run(new Date().toISOString(), id);
    }
    json(res, 200, { ok: true, verzoeken: verzoekenLijst() });
    return;
  }

  // Wat er achter een deellink zit. Dit is het enige wat zonder profiel te lezen is: de naam van
  // de setlist en per liedje de titel, de toonsoort, de capo en het akkoordenblad. Geen muziek,
  // geen geschiedenis, geen andere liedjes.
  const deelMatch = pad.match(/^\/api\/delen\/([a-f0-9]{6,40})$/);
  if (deelMatch && methode === 'GET') {
    const link = db.prepare('SELECT * FROM deellinks WHERE token = ?').get(deelMatch[1]);
    if (!link) { json(res, 404, { fout: 'Deze deellink werkt niet meer.' }); return; }
    const setlist = setlistVan(Number(link.profiel_id), Number(link.setlist_id));
    if (!setlist) { json(res, 404, { fout: 'Deze deellink werkt niet meer.' }); return; }
    const liedjes = [];
    for (const id of (setlist.liedjes || [])) {
      const lied = vindLiedje(id);
      if (!lied) continue;
      const beeld = weergave(lied, { transpose: null, capoStand: 'auto', volledig: true, beheer: false, beheerProfiel: false });
      const advies = beeld.advies || {};
      const capo = Number(advies.capo || 0);
      liedjes.push({
        titel: beeld.titel,
        artiest: beeld.artiest,
        toonsoort: beeld.model && beeld.model.meta ? (beeld.model.meta.toonsoort || '') : '',
        tempo: beeld.model && beeld.model.meta ? (beeld.model.meta.tempo || '') : '',
        capo: capo,
        capoTekst: capo === 0 ? 'Zonder capo' : ('Capo ' + capo + (advies.vormToonsoort ? ' \u00b7 ' + advies.vormToonsoort : '')),
        regels: (beeld.model.regels || []).map(r => ({
          soort: r.soort,
          label: r.label || '',
          segmenten: (r.segmenten || []).map(seg => ({ akkoord: seg.akkoord || '', tekst: seg.tekst === undefined ? '' : seg.tekst }))
        }))
      });
    }
    json(res, 200, { naam: setlist.naam, gemaakt: link.gemaakt, aantal: liedjes.length, liedjes });
    return;
  }

  const setlistMatch = pad.match(/^\/api\/setlists\/(\d+)$/);
  if (setlistMatch && methode === 'GET') {
    const profielId = profielVan(req, query);
    const setlist = setlistVan(profielId, setlistMatch[1]);
    if (!setlist) { json(res, 404, { fout: 'Setlist niet gevonden' }); return; }
    json(res, 200, setlistBeeld(setlist));
    return;
  }
  if (setlistMatch && (methode === 'PUT' || methode === 'PATCH')) {
    const profielId = profielVan(req, query);
    const setlist = setlistVan(profielId, setlistMatch[1]);
    if (!setlist) { json(res, 404, { fout: 'Setlist niet gevonden' }); return; }
    const body = await leesJsonBody(req);
    const naam = String(body.naam || '').trim().slice(0, 60);
    if (naam) db.prepare('UPDATE setlists SET naam = ? WHERE id = ?').run(naam, setlist.id);
    json(res, 200, { ok: true, setlist: setlistBeeld(setlistVan(profielId, setlist.id)), setlists: setlistsVan(profielId) });
    return;
  }
  if (setlistMatch && methode === 'DELETE') {
    const profielId = profielVan(req, query);
    const setlist = setlistVan(profielId, setlistMatch[1]);
    if (!setlist) { json(res, 404, { fout: 'Setlist niet gevonden' }); return; }
    db.prepare('DELETE FROM setlist_liedjes WHERE setlist_id = ?').run(setlist.id);
    db.prepare('DELETE FROM setlists WHERE id = ?').run(setlist.id);
    json(res, 200, { ok: true, setlists: setlistsVan(profielId) });
    return;
  }
  const overgangMatch = pad.match(/^\/api\/setlists\/(\d+)\/overgangen$/);
  if (overgangMatch && methode === 'GET') {
    const profielId = profielVan(req, query);
    const setlist = setlistVan(profielId, overgangMatch[1]);
    if (!setlist) { json(res, 404, { fout: 'Setlist niet gevonden' }); return; }
    const beeld = setlistBeeld(setlist);
    json(res, 200, {
      setlist: beeld.naam,
      aantal: beeld.liedjes.length,
      overgangen: overgangen.overgangenVan(beeld.liedjes)
    });
    return;
  }
  const setlistLiedMatch = pad.match(/^\/api\/setlists\/(\d+)\/liedjes$/);
  if (setlistLiedMatch && methode === 'POST') {
    const profielId = profielVan(req, query);
    const setlist = setlistVan(profielId, setlistLiedMatch[1]);
    if (!setlist) { json(res, 404, { fout: 'Setlist niet gevonden' }); return; }
    const body = await leesJsonBody(req);
    const liedjeId = Number(body.liedje);
    const actie = String(body.actie || 'bij').trim().toLowerCase();
    if (!Number.isFinite(liedjeId) || !vindLiedje(liedjeId)) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    let ids = setlist.liedjes.slice();
    if (actie === 'bij') {
      if (ids.indexOf(liedjeId) === -1) ids.push(liedjeId);
    } else if (actie === 'af') {
      ids = ids.filter(x => x !== liedjeId);
    } else if (actie === 'leeg') {
      ids = [];
    } else if (actie === 'omhoog' || actie === 'omlaag') {
      const nu = ids.indexOf(liedjeId);
      const naar = actie === 'omhoog' ? nu - 1 : nu + 1;
      if (nu === -1) { json(res, 400, { fout: 'Dat liedje staat niet in deze setlist.' }); return; }
      if (naar >= 0 && naar < ids.length) {
        ids[nu] = ids[naar];
        ids[naar] = liedjeId;
      }
    } else if (actie === 'boven') {
      ids = [liedjeId].concat(ids.filter(x => x !== liedjeId));
    } else {
      json(res, 400, { fout: 'Onbekende actie: ' + actie });
      return;
    }
    bewaarVolgorde(setlist.id, ids);
    json(res, 200, {
      ok: true,
      actie,
      setlist: setlistBeeld(setlistVan(profielId, setlist.id)),
      setlists: setlistsVan(profielId)
    });
    return;
  }

  if (pad === '/api/liedjes' && methode === 'GET') {
    const compact = query.get('compact') === '1';
    const profielId = profielVan(req, query);
    const persoon = persoonlijk(profielId);
    const wilVerborgen = query.get('verborgen') === '1';
    let uit = zoekLiedjes(query, profielId, isBeheerder(req) && wilVerborgen ? { verborgen: true } : {});
    const totaal = uit.length;
    const vanaf = Math.max(0, parseInt(query.get('vanaf'), 10) || 0);
    const aantal = Math.max(1, Math.min(200, parseInt(query.get('aantal'), 10) || (compact ? 48 : 200)));
    const pagina = uit.slice(vanaf, vanaf + aantal);
    const metMuziek = liedjesMetMuziek();
    const metVideo = liedjesMetVideo();
    json(res, 200, {
      totaal,
      vanaf,
      aantal: pagina.length,
      meer: vanaf + pagina.length < totaal,
      statistieken: statistiekenMetEigen(),
      profiel: profielId,
      liedjes: pagina.map(l => Object.assign(lijstItem(metPersoonlijk(l, persoon)),
        { heeftMuziek: metMuziek.has(l.id), heeftVideo: metVideo.has(l.id) }))
    });
    return;
  }

  if (pad === '/api/liedjes' && (methode === 'POST' || methode === 'PUT')) {
    const body = await leesJsonBody(req);
    let gegevens;
    try { gegevens = normaliseerLiedje(body); } catch (e) { json(res, 400, { fout: e.message }); return; }
    const nu = new Date().toISOString();
    const info = db.prepare(`INSERT INTO liedjes (titel, artiest, taal, genre, moeilijkheid, toonsoort, tempo, strum, bron, youtube, notitie, chordpro, aangemaakt)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      gegevens.titel, gegevens.artiest, gegevens.taal, gegevens.genre, gegevens.moeilijkheid,
      gegevens.toonsoort, gegevens.tempo, gegevens.strum, gegevens.bron, gegevens.youtube,
      gegevens.notitie, gegevens.chordpro, nu);
    const id = EIGEN_START + Number(info.lastInsertRowid);
    const nieuw = vindLiedje(id);
    json(res, 201, { ok: true, id, liedje: lijstItem(Object.assign({}, nieuw, { eigen: true })) });
    return;
  }

  const importMatch = pad.match(/^\/api\/liedjes\/import$/);
  if (importMatch && methode === 'POST') {
    const body = await leesJsonBody(req);
    // De pagina stuurt chordpro, een script of plaksel mag ook tekst heten.
    const ruweTekst = String(body.tekst || body.chordpro || '');
    if (!ruweTekst.trim()) { json(res, 400, { fout: 'Plak eerst ChordPro-tekst om te importeren.' }); return; }
    // Meerdere liedjes in één tekst: splits op een nieuwe {title: ...} na een lege regel.
    const blokken = ruweTekst.split(/\n(?=\s*\{\s*(?:title|t)\s*:)/i).map(b => b.trim()).filter(Boolean);
    const ids = [];
    let eersteFout = '';
    for (const blok of blokken) {
      const model = chordpro.parse(blok);
      let gegevens;
      try {
        gegevens = normaliseerLiedje(Object.assign({}, body, {
          chordpro: blok,
          titel: body.titel || model.meta.titel || `Geïmporteerd liedje ${ids.length + 1}`,
          toonsoort: body.toonsoort || model.meta.toonsoort || '',
          taal: body.taal || 'nl'
        }));
      } catch (e) {
        if (!eersteFout) eersteFout = e.message;
        continue;
      }
      const info = db.prepare(`INSERT INTO liedjes (titel, artiest, taal, genre, moeilijkheid, toonsoort, tempo, strum, bron, youtube, notitie, chordpro, aangemaakt)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        gegevens.titel, gegevens.artiest, gegevens.taal, gegevens.genre, gegevens.moeilijkheid,
        gegevens.toonsoort, gegevens.tempo, gegevens.strum, gegevens.bron || 'Import', gegevens.youtube,
        gegevens.notitie, gegevens.chordpro, new Date().toISOString());
      ids.push(EIGEN_START + Number(info.lastInsertRowid));
    }
    if (!ids.length) {
      json(res, 400, { ok: false, aantal: 0, ids: [], fout: eersteFout || 'Geen liedje herkend in deze tekst.' });
      return;
    }
    json(res, 201, { ok: true, aantal: ids.length, ids, fout: eersteFout || undefined });
    return;
  }

  // De akkoorden uit de muziek zelf halen (tempo, toonaard, akkoord per maat). Dit rekent even, dus
  // het gebeurt als de gebruiker er zelf om vraagt — niet automatisch bij elke download.
  // --- bladmuziek uit de muziek halen voor alle liedjes tegelijk (beheerder) ---
  if (pad === '/api/opname-scan' && methode === 'GET') {
    if (!isBeheerder(req)) { json(res, 403, { fout: 'Dit hoort bij het beheerdersprofiel (Admin). Kies dat profiel en log daar in.' }); return; }
    const kandidaten = opnameKandidaten();
    json(res, 200, {
      aantal: kandidaten.length,
      voorbeelden: kandidaten.slice(0, 8).map(k => ({ id: k.id, titel: k.titel, artiest: k.artiest })),
      ronde: OPNAME_RONDE
    });
    return;
  }
  if (pad === '/api/opname-alles' && methode === 'POST') {
    if (!isBeheerder(req)) { json(res, 403, { fout: 'Dit hoort bij het beheerdersprofiel (Admin). Kies dat profiel en log daar in.' }); return; }
    const ronde = startOpnameRonde();
    json(res, 200, { ok: true, gestart: ronde.loopt, totaal: ronde.totaal, ronde });
    return;
  }
  // Wat de app zelf kan (staat ffmpeg op deze machine?) en hoe ver hij is met het zelf aanvullen van
  // bladmuziek. Klein en onschuldig, dus ook zonder inloggen te lezen: dan kan iemand die de app
  // beheert rustig kijken waar het op blijft hangen.
  if (pad === '/api/gereedschap' && methode === 'GET') {
    json(res, 200, {
      ffmpeg: heeftGereedschap(FFMPEG),
      ytdlp: heeftGereedschap(process.env.YTDLP || 'yt-dlp'),
      opname: {
        auto: OPNAME_AUTO.aan, loopt: OPNAME_AUTO.loopt || OPNAME_RONDE.loopt,
        nogTeDoen: (function () { try { return opnameKandidaten().length; } catch (e) { return -1; } })(),
        geprobeerd: OPNAME_AUTO.geprobeerd, gelukt: OPNAME_AUTO.gelukt,
        overgeslagen: OPNAME_AUTO.mislukt.length,
        laatste: OPNAME_AUTO.laatste, laatsteReden: OPNAME_AUTO.laatsteReden,
        ronde: {
          loopt: OPNAME_RONDE.loopt, totaal: OPNAME_RONDE.totaal, gedaan: OPNAME_RONDE.gedaan,
          gelukt: OPNAME_RONDE.gelukt, mislukt: OPNAME_RONDE.mislukt, nu: OPNAME_RONDE.nu
        }
      }
    });
    return;
  }
  // Zelf aanvullen aan- of uitzetten (beheerder).
  if (pad === '/api/opname-auto' && methode === 'POST') {
    if (!isBeheerder(req)) { json(res, 403, { fout: 'Dit hoort bij het beheerdersprofiel (Admin). Kies dat profiel en log daar in.' }); return; }
    let lichaam = {};
    try { lichaam = await leesJsonBody(req); } catch (e) { lichaam = {}; }
    OPNAME_AUTO.aan = !!(lichaam && lichaam.aan);
    zetInstelling('opname_auto', OPNAME_AUTO.aan ? 'aan' : 'uit');
    if (OPNAME_AUTO.aan) startOpnameAuto(); else stopOpnameAuto();
    json(res, 200, { ok: true, aan: OPNAME_AUTO.aan });
    return;
  }
  if (pad === '/api/opname-stand' && methode === 'GET') {
    if (!isBeheerder(req)) { json(res, 403, { fout: 'Dit hoort bij het beheerdersprofiel (Admin). Kies dat profiel en log daar in.' }); return; }
    json(res, 200, OPNAME_RONDE);
    return;
  }

  let bm = pad.match(/^\/api\/liedjes\/(\d+)\/bladmuziek$/);
  if (bm && methode === 'POST') {
    if (!isBeheerder(req)) { json(res, 403, { fout: 'Dit hoort bij het beheerdersprofiel (Admin). Kies dat profiel en probeer het opnieuw.' }); return; }
    const lied = vindLiedje(bm[1]);
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const muziek = muziekVoorLiedje(lied);
    if (!muziek || !muziek.bestaat) { json(res, 400, { fout: 'Bij dit liedje staat geen muziekbestand om uit te lezen.' }); return; }
    let uitslag;
    try {
      uitslag = analyseerUpload(muziek.pad, {});
    } catch (e) {
      json(res, 500, { fout: 'De muziek kon niet worden gelezen: ' + e.message });
      return;
    }
    const uitkomst = zetOpnameAkkoorden(lied, uitslag);
    if (!uitkomst.akkoorden.length) {
      json(res, 200, {
        ok: false,
        reden: uitkomst.reden,
        fout: uitkomst.reden === 'onduidelijk'
          ? 'In deze opname kon ik geen duidelijke akkoordwisselingen vinden (drums en zang maken het ' +
            'lastig). Het voorstel blijft staan; je kunt de akkoorden ook zelf intypen.'
          : 'In deze muziek kon ik geen akkoorden herkennen. Het voorstel blijft staan.'
      });
      return;
    }
    console.log('akkoorden uit de muziek gehaald bij liedje ' + lied.id + ': ' + uitkomst.akkoorden.join(' '));
    json(res, 200, {
      ok: true,
      akkoorden: uitkomst.akkoorden,
      toonsoort: uitkomst.toonsoort,
      tempo: uitkomst.tempo,
      maatsoort: uitkomst.maatsoort,
      zekerheid: uitkomst.zekerheid,
      bericht: 'De akkoorden zijn uit de muziek gehaald (' + uitkomst.akkoorden.length + ' maten, ' +
        uitkomst.aantalVerschillende + ' verschillende akkoorden, zekerheid ' +
        Math.round(uitkomst.zekerheid * 100) + '%). Controleer ze gerust en pas ze aan waar nodig.'
    });
    return;
  }

  let m = pad.match(/^\/api\/liedjes\/(\d+)$/);
  if (m && methode === 'GET') {
    const lied = vindLiedje(m[1]);
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    zetInstelling('laatste_liedje', String(m[1]));
    const profielId = profielVan(req, query);
    const persoon = persoonlijk(profielId);
    const antwoord = weergave(lied, {
      transpose: query.get('transpose'), capoStand: query.get('capo'),
      beheer: isBeheerder(req), beheerProfiel: isBeheerProfiel(req, query), volledig: true
    });
    const nummer = Number(m[1]);
    antwoord.favoriet = persoon.favorieten.includes(nummer);
    antwoord.aantekening = persoon.aantekeningen[nummer] || '';
    antwoord.labels = (persoon.perLiedje[nummer] || []).map(id => {
      const label = persoon.labels.find(l => l.id === id);
      return label ? { id: label.id, naam: label.naam } : null;
    }).filter(Boolean);
    antwoord.gespeeld = (persoon.gespeeld[nummer] || {}).moment || '';
    antwoord.gespeeldAantal = (persoon.gespeeld[nummer] || {}).aantal || 0;
    json(res, 200, antwoord);
    return;
  }

  if (m && (methode === 'PUT' || methode === 'PATCH')) {
    const n = Number(m[1]);
    if (n < EIGEN_START) { json(res, 404, { fout: 'Meegeleverde liedjes kun je niet wijzigen. Maak er een eigen kopie van.' }); return; }
    const rijId = n - EIGEN_START;
    const bestaand = db.prepare('SELECT * FROM liedjes WHERE id = ?').get(rijId);
    if (!bestaand) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const body = await leesJsonBody(req);
    const samen = Object.assign({}, bestaand, body, { chordpro: body.chordpro || bestaand.chordpro });
    let gegevens;
    try { gegevens = normaliseerLiedje(samen); } catch (e) { json(res, 400, { fout: e.message }); return; }
    db.prepare(`UPDATE liedjes SET titel=?, artiest=?, taal=?, genre=?, moeilijkheid=?, toonsoort=?, tempo=?, strum=?, bron=?, youtube=?, notitie=?, chordpro=? WHERE id=?`)
      .run(gegevens.titel, gegevens.artiest, gegevens.taal, gegevens.genre, gegevens.moeilijkheid,
        gegevens.toonsoort, gegevens.tempo, gegevens.strum, gegevens.bron, gegevens.youtube,
        gegevens.notitie, gegevens.chordpro, rijId);
    json(res, 200, { ok: true, id: n });
    return;
  }

  if (m && methode === 'DELETE') {
    const n = Number(m[1]);
    if (n < EIGEN_START) {
      json(res, 404, { fout: 'Meegeleverde liedjes kun je niet verwijderen; de beheerder kan ze wel verbergen.' });
      return;
    }
    if (!verwijderEigenLiedje(n)) { json(res, 404, { fout: 'Liedje niet gevonden.' }); return; }
    json(res, 200, { ok: true });
    return;
  }

  // --- opname uploaden ---
  // Je eigen bladmuziek bij een liedje: een foto of een PDF.
  const bladmMatch = pad.match(/^\/api\/liedjes\/(\d+)\/eigen-blad$/);
  if (bladmMatch && methode === 'POST') {
    if (!eisBeheerder()) return;
    const lied = vindLiedje(bladmMatch[1]);
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const soort = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const ext = BLADM_SOORTEN[soort];
    if (!ext) {
      json(res, 400, { fout: 'Stuur een foto (png, jpg, webp of gif) of een PDF van je bladmuziek.' });
      return;
    }
    let buffer;
    try {
      buffer = await leesBody(req, 40 * 1024 * 1024);
    } catch (e) {
      json(res, 400, { fout: 'Dit bestand is groter dan 40 MB.' });
      return;
    }
    if (!buffer.length) { json(res, 400, { fout: 'Het bestand is leeg.' }); return; }
    fs.mkdirSync(BLADM_DIR, { recursive: true });
    bladmuziekTabel();
    // Een eerder blad weghalen, zodat er niets blijft slingeren.
    const oud = bladmuziekVanLiedje(lied.id);
    if (oud && oud.bestand) {
      try { fs.unlinkSync(path.join(BLADM_DIR, oud.bestand)); } catch (e) { /* laat staan */ }
    }
    let naamKop = String(req.headers['x-bestandsnaam'] || 'bladmuziek');
    try { naamKop = decodeURIComponent(naamKop); } catch (e) { /* laat staan */ }
    const bestand = Number(lied.id) + '-' + Date.now() + ext;
    fs.writeFileSync(path.join(BLADM_DIR, bestand), buffer);
    db.prepare('INSERT INTO liedje_bladmuziek (liedje_id, bestand, soort, titel, wanneer) VALUES (?,?,?,?,?) ' +
      'ON CONFLICT(liedje_id) DO UPDATE SET bestand = excluded.bestand, soort = excluded.soort, ' +
      'titel = excluded.titel, wanneer = excluded.wanneer')
      .run(Number(lied.id), bestand, soort, veiligeNaam(naamKop).slice(0, 120), new Date().toISOString());
    json(res, 200, {
      ok: true, bladmuziek: bladmuziekVanLiedje(lied.id),
      bericht: 'Je bladmuziek staat bij dit liedje. Hij blijft in je eigen app.'
    });
    return;
  }
  if (bladmMatch && methode === 'GET') {
    if (!eisBeheerder()) return;
    const info = bladmuziekVanLiedje(bladmMatch[1]);
    if (!info || !info.bestaat) { json(res, 404, { fout: 'Geen bladmuziek bij dit liedje.' }); return; }
    res.writeHead(200, {
      'content-type': info.soort || 'application/octet-stream',
      'cache-control': 'no-store',
      'content-disposition': 'inline; filename="' + info.bestand + '"'
    });
    fs.createReadStream(path.join(BLADM_DIR, info.bestand)).pipe(res);
    return;
  }
  if (bladmMatch && methode === 'DELETE') {
    if (!eisBeheerder()) return;
    const info = bladmuziekVanLiedje(bladmMatch[1]);
    if (info && info.bestand) {
      try { fs.unlinkSync(path.join(BLADM_DIR, info.bestand)); } catch (e) { /* laat staan */ }
    }
    bladmuziekTabel();
    db.prepare('DELETE FROM liedje_bladmuziek WHERE liedje_id = ?').run(Number(bladmMatch[1]));
    json(res, 200, { ok: true });
    return;
  }

  const uploadMatch = pad.match(/^\/api\/liedjes\/(\d+)\/audio$/);
  if (uploadMatch && methode === 'POST') {
    const n = Number(uploadMatch[1]);
    if (n < EIGEN_START) {
      json(res, 400, { fout: 'Audio kun je alleen aan je eigen liedjes hangen. Maak eerst een eigen versie van dit liedje.' });
      return;
    }
    const rijId = n - EIGEN_START;
    const bestaand = db.prepare('SELECT audio_bestand FROM liedjes WHERE id = ?').get(rijId);
    if (!bestaand) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const soort = String(req.headers['content-type'] || '').toLowerCase();
    if (!/audio\/(mpeg|mp3|wav|x-wav|ogg|mp4|webm|m4a)/.test(soort)) {
      json(res, 400, { fout: 'Alleen audiobestanden (mp3, wav, ogg, m4a) zijn toegestaan.' });
      return;
    }
    const buffer = await leesBody(req, 40 * 1024 * 1024);
    const extentie = soort.includes('mpeg') || soort.includes('mp3') ? 'mp3'
      : soort.includes('wav') ? 'wav'
      : soort.includes('ogg') ? 'ogg'
      : soort.includes('webm') ? 'webm' : 'm4a';
    const naam = `${rijId}-${Date.now()}-${veiligeNaam(req.headers['x-bestandsnaam'] || 'opname')}`;
    const bestand = `${naam.replace(/\.[A-Za-z0-9]+$/, '')}.${extentie}`.slice(-160);
    fs.writeFileSync(path.join(MEDIA_DIR, 'audio', bestand), buffer);
    if (bestaand.audio_bestand && bestaand.audio_bestand !== bestand) {
      try { fs.unlinkSync(path.join(MEDIA_DIR, 'audio', bestaand.audio_bestand)); } catch (e) {}
    }
    db.prepare('UPDATE liedjes SET audio_bestand = ?, audio_titel = ? WHERE id = ?')
      .run(bestand, String(req.headers['x-audio-titel'] || 'Eigen opname').slice(0, 120), rijId);
    json(res, 201, { ok: true, bestand, url: `/media/audio/${bestand}` });
    return;
  }

  const audioDelMatch = pad.match(/^\/api\/liedjes\/(\d+)\/audio$/);
  if (audioDelMatch && methode === 'DELETE') {
    const n = Number(audioDelMatch[1]);
    if (n < EIGEN_START) { json(res, 400, { fout: 'Niet toegestaan.' }); return; }
    const rijId = n - EIGEN_START;
    const rij = db.prepare('SELECT audio_bestand FROM liedjes WHERE id = ?').get(rijId);
    if (!rij) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    if (rij.audio_bestand) {
      try { fs.unlinkSync(path.join(MEDIA_DIR, 'audio', rij.audio_bestand)); } catch (e) {}
    }
    db.prepare('UPDATE liedjes SET audio_bestand = ? WHERE id = ?').run('', rijId);
    json(res, 200, { ok: true });
    return;
  }

  // --- meegeleverde liedjes als eigen kopie ---
  // De gegevens van een liedje aanpassen (titel, zanger, taal, genre, toonaard, tempo, enzovoort).
  // Een eigen liedje wordt bijgewerkt; een meegeleverd liedje zit in de bestanden van de app, dus
  // daar maken we een eigen kopie van met de nieuwe gegevens — de verzameling blijft ongemoeid.
  let gegevensMatch = pad.match(/^\/api\/liedjes\/(\d+)\/gegevens$/);
  if (gegevensMatch && (methode === 'PUT' || methode === 'POST')) {
    if (!isBeheerder(req)) {
      json(res, 403, { fout: 'Dit hoort bij het beheerdersprofiel (Admin). Kies dat profiel en probeer het opnieuw.' });
      return;
    }
    const lied = vindLiedje(gegevensMatch[1]);
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const body = await leesJsonBody(req);
    const tekst = (waarde, max) => String(waarde === undefined || waarde === null ? '' : waarde).replace(/\s+/g, ' ').trim().slice(0, max);
    const titel = tekst(body.titel, 160);
    if (!titel) { json(res, 400, { fout: 'Geef het liedje een titel.' }); return; }
    const velden = {
      titel,
      artiest: tekst(body.artiest, 160),
      taal: (tekst(body.taal, 5) || 'nl').toLowerCase(),
      genre: tekst(body.genre, 40) || 'Eigen',
      moeilijkheid: Math.max(1, Math.min(5, parseInt(body.moeilijkheid, 10) || lied.moeilijkheid || 2)),
      toonsoort: tekst(body.toonsoort, 8),
      tempo: Math.max(40, Math.min(200, parseInt(body.tempo, 10) || lied.tempo || 84)),
      maatsoort: Math.max(2, Math.min(12, parseInt(body.maatsoort, 10) || lied.maatsoort || 4)),
      strum: tekst(body.strum, 40),
      youtube: tekst(body.youtube, 200),
      notitie: tekst(body.notitie, 400)
    };
    if (!lied.eigen) {
      const nieuwId = maakEigenKopie(lied, velden);
      json(res, 200, {
        ok: true, id: nieuwId, kopie: true,
        bericht: 'Dit liedje hoort bij de meegeleverde verzameling. Ik heb er een eigen kopie van gemaakt met de nieuwe gegevens; het origineel blijft staan (en kun je verbergen).'
      });
      return;
    }
    db.prepare(`UPDATE liedjes SET titel = ?, artiest = ?, taal = ?, genre = ?, moeilijkheid = ?,
      toonsoort = ?, tempo = ?, maatsoort = ?, strum = ?, youtube = ?, notitie = ? WHERE id = ?`).run(
      velden.titel, velden.artiest, velden.taal, velden.genre, velden.moeilijkheid,
      velden.toonsoort, velden.tempo, velden.maatsoort, velden.strum, velden.youtube,
      velden.notitie, Number(lied.id) - EIGEN_START);
    json(res, 200, { ok: true, id: Number(lied.id), kopie: false, bericht: 'De gegevens zijn aangepast.' });
    return;
  }

  const kopieMatch = pad.match(/^\/api\/liedjes\/(\d+)\/kopie$/);
  if (kopieMatch && methode === 'POST') {
    const bronLied = vindLiedje(kopieMatch[1]);
    if (!bronLied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    json(res, 201, { ok: true, id: maakEigenKopie(bronLied) });
    return;
  }

  // --- een link omzetten naar een mp3 in je eigen map ---
  if (pad === '/api/download' && methode === 'GET') {
    // Los: een download die nieuwe muziek wordt; er is nog geen liedje om aan te hangen.
    if (query.get('los')) {
      json(res, 200, Object.assign({ liedje: null },
        ophaalBeeld(0, OPHAAL.standVan().reeks ? { los: true, reeks: true } : { los: true })));
      return;
    }
    const lied = vindLiedje(query.get('liedje'));
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    json(res, 200, Object.assign({ liedje: { id: lied.id, titel: lied.titel } }, ophaalBeeld(lied.id)));
    return;
  }
  if (pad === '/api/download' && methode === 'POST') {
    const body = await leesJsonBody(req);
    // Een link ophalen als nieuwe muziek: geen bestaand liedje nodig. Het liedje komt er pas als
    // het bestand binnen is; dan zeggen we welk liedje het geworden is.
    // Een hele artiest of afspeellijst: elk nummer wordt een eigen liedje.
    if (body.reeks) {
      const max = Math.max(1, Math.min(200, parseInt(body.max, 10) || 25));
      ophaalReeksGedaan = new Set();
      ophaalReeksLiedjes = [];
      ophaalReeksFouten = 0;
      ophaalNieuweLiedje = 0;
      ophaalNieuweFout = '';
      const begonnen = startDownload(body.url, { reeks: true, max });
      if (!begonnen.ok) { json(res, 400, { fout: begonnen.fout }); return; }
      ophaalLiedje = 0;
      bewaakReeks();
      json(res, 200, Object.assign({ ok: true }, ophaalBeeld(0, { los: true, reeks: true })));
      return;
    }
    if (body.nieuw) {
      const titel = String(body.titel || '').slice(0, 160);
      ophaalNieuweLiedje = 0;
      ophaalNieuweFout = '';
      ophaalReeksGedaan = new Set();
      ophaalReeksLiedjes = [];
      ophaalReeksFouten = 0;
      const gestart = startDownload(body.url);
      if (!gestart.ok) { json(res, 400, { fout: gestart.fout }); return; }
      ophaalLiedje = 0;
      bewaakNieuweMuziek(titel, gestart.url);
      json(res, 200, Object.assign({ ok: true }, ophaalBeeld(0, { los: true })));
      return;
    }
    const lied = vindLiedje(body.liedje);
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    if (body.stop) {
      // Alleen de stand wissen; een lopende download laten we met rust.
      if (ophaalLiedje === lied.id) { ophaalLiedje = 0; }
      json(res, 200, Object.assign({ ok: true }, ophaalBeeld(lied.id)));
      return;
    }
    const gestart = startDownload(body.url);
    if (!gestart.ok) { json(res, 400, { fout: gestart.fout }); return; }
    ophaalLiedje = lied.id;
    ophaalNieuweLiedje = 0;
    ophaalNieuweFout = '';
    // De link zelf ook bewaren, zodat je hem later terugziet naast het bestand.
    const id = youtube.videoId(body.url);
    if (id) zetLiedjeVideo(lied.id, id);
    bewaakOphaal(lied.id);
    json(res, 200, Object.assign({ ok: true }, ophaalBeeld(lied.id)));
    return;
  }

  // --- een YouTube-video aan een liedje koppelen ---
  if (pad === '/api/youtube' && methode === 'GET') {
    const lied = vindLiedje(query.get('liedje'));
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    json(res, 200, Object.assign({ liedje: { id: lied.id, titel: lied.titel } }, videoBeeld(lied)));
    return;
  }
  if (pad === '/api/youtube' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const lied = vindLiedje(body.liedje);
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    if (body.weg) {
      wisLiedjeVideo(lied.id);
      json(res, 200, { ok: true, video: '', insluit: '', kijk: '' });
      return;
    }
    const id = youtube.videoId(body.url);
    if (!id) {
      json(res, 400, { fout: 'Dat is geen YouTube-link. Plak bijvoorbeeld https://www.youtube.com/watch?v=... of https://youtu.be/...' });
      return;
    }
    zetLiedjeVideo(lied.id, id);
    json(res, 200, Object.assign({ ok: true, video: id }, videoBeeld(lied)));
    return;
  }

  // --- de muziek van een liedje: een bestand uit je eigen muziekmap ---
  // De handleiding: hij zit niet in het repo, want hij noemt het adres van de app. Wie de app beheert
  // zet hem hier neer, en hij blijft staan bij elke bijwerking (hij ligt in de gegevensmap).
  if (pad === '/api/handleiding' && methode === 'GET') {
    const eigen = path.join(DATA_DIR, 'handleiding', 'index.html');
    let stat = null;
    try { stat = fs.statSync(eigen); } catch (e) { stat = null; }
    json(res, 200, {
      aanwezig: !!(stat && stat.isFile()),
      bytes: stat ? stat.size : 0,
      moment: stat ? stat.mtime.toISOString() : ''
    });
    return;
  }
  if (pad === '/api/handleiding' && methode === 'POST') {
    // Ruimere grens dan de gewone verzoeken: de pagina kan een paar megabyte zijn.
    const ruw = await leesBody(req, 16 * 1024 * 1024);
    const alsBestand = !/application\/json/i.test(req.headers['content-type'] || '');
    let body = {};
    if (!alsBestand) {
      try { body = ruw.length ? JSON.parse(ruw.toString('utf8')) : {}; } catch (e) {
        json(res, 400, { fout: 'Ongeldige JSON in het verzoek.' });
        return;
      }
    }
    const map = path.join(DATA_DIR, 'handleiding');
    if (!alsBestand && body.weg) {
      try { fs.rmSync(path.join(map, 'index.html')); } catch (e) { /* stond er al niet */ }
      json(res, 200, { ok: true, aanwezig: false });
      return;
    }
    const naam = (alsBestand
      ? decodeURIComponent(String(req.headers['x-bestandsnaam'] || 'index.html'))
      : String(body.naam || '')).trim().replace(/\\/g, '/');
    // Alleen de pagina zelf of een plaatje daarbij; nooit buiten de map van de handleiding.
    if (!/^index\.html$/.test(naam) && !/^img\/[a-z0-9._-]+$/i.test(naam)) {
      json(res, 400, { fout: 'Alleen index.html of een plaatje in img/ kan geplaatst worden.' });
      return;
    }
    let data;
    if (alsBestand) {
      data = ruw;
    } else {
      if (typeof body.inhoud !== 'string' || !body.inhoud) {
        json(res, 400, { fout: 'Er zit geen inhoud bij het bestand.' });
        return;
      }
      try { data = Buffer.from(body.inhoud, 'base64'); } catch (e) {
        json(res, 400, { fout: 'Het bestand kon niet gelezen worden.' });
        return;
      }
    }
    if (!data.length) { json(res, 400, { fout: 'Het bestand is leeg.' }); return; }
    if (!/\.html$/i.test(naam) && data.length > 6 * 1024 * 1024) {
      json(res, 400, { fout: 'Dat plaatje is te groot (maximaal 6 MB).' });
      return;
    }
    const doel = path.join(map, naam);
    fs.mkdirSync(path.dirname(doel), { recursive: true });
    if (naam.endsWith('index.html')) {
      // Even controleren dat het echt een pagina is; anders staat er straks niets leesbaars.
      const tekst = data.toString('utf8');
      if (!/<html|<!doctype/i.test(tekst.slice(0, 4000))) {
        json(res, 400, { fout: 'Dit lijkt geen HTML-pagina. Kies het bestand index.html uit de handleiding.' });
        return;
      }
    }
    fs.writeFileSync(doel, data);
    json(res, 200, { ok: true, naam, bytes: data.length });
    return;
  }
  if (pad === '/api/muziek' && methode === 'GET') {
    const lied = vindLiedje(query.get('liedje'));
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const beeld = muziekBeeld(lied);
    json(res, 200, {
      liedje: { id: lied.id, titel: lied.titel, artiest: lied.artiest },
      pad: beeld.pad,
      titel: beeld.titel,
      bestaat: beeld.bestaat,
      url: beeld.url,
      mappen: beeld.mappen
    });
    return;
  }
  if (pad === '/api/muziek' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const lied = vindLiedje(body.liedje);
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const mappen = leesMappen();

    if (body.weg) {
      wisLiedjeMuziek(lied.id);
      json(res, 200, { ok: true, pad: '', url: '' });
      return;
    }

    if (body.kies) {
      // Alleen bestanden binnen de muziekmappen van de gebruiker, en alleen audio.
      const pad = muziekbestand.veilig(body.kies, mappen);
      if (!pad) { json(res, 400, { fout: 'Dat bestand ligt niet in een van je muziekmappen.' }); return; }
      let stat = null;
      try { stat = fs.statSync(pad); } catch (e) { stat = null; }
      if (!stat || !stat.isFile()) { json(res, 400, { fout: 'Dat bestand bestaat niet (meer).' }); return; }
      if (!muziekbestand.isAudio(pad)) { json(res, 400, { fout: 'Dat is geen audiobestand.' }); return; }
      const titel = muziekbestand.titelVan(pad);
      zetLiedjeMuziek(lied.id, pad, titel);
      json(res, 200, { ok: true, pad, titel, url: `/api/muziek/bestand?liedje=${lied.id}` });
      return;
    }

    // Anders: zoeken in de mappen naar muziek die bij dit liedje past.
    const uit = muziekbestand.zoek(mappen, lied, { max: 20 });
    json(res, 200, {
      liedje: { id: lied.id, titel: lied.titel, artiest: lied.artiest },
      mappen,
      bekeken: uit.bekeken,
      kandidaten: uit.kandidaten
    });
    return;
  }
  if (pad === '/api/muziek/bestand' && methode === 'GET') {
    const lied = vindLiedje(query.get('liedje'));
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const m = muziekVoorLiedje(lied);
    if (!m) { json(res, 404, { fout: 'Aan dit liedje hangt nog geen muziekbestand.' }); return; }
    // Bij elk verzoek opnieuw controleren of het pad nog binnen een muziekmap valt: de
    // mappen kunnen intussen veranderd zijn, en dit is de plek waar een bestand de deur uit gaat.
    const pad = muziekbestand.veilig(m.pad, leesMappen());
    if (!pad || !fs.existsSync(pad)) {
      json(res, 404, { fout: 'Het muziekbestand staat er niet meer. Staat de koppeling naar de NAS er wel?' });
      return;
    }
    stuurBestand(req, res, pad, muziekbestand.mimeVan(pad));
    return;
  }

  // --- audio preview ---
  if (pad === '/api/audio/preview' && methode === 'GET') {
    const lied = vindLiedje(query.get('liedje'));
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    let resultaat;
    try {
      resultaat = previewVoorLiedje(lied, query);
    } catch (e) {
      json(res, 400, { fout: e.message });
      return;
    }
    stuurBestand(req, res, resultaat.bestand, resultaat.type);
    return;
  }

  // --- meespelen: de tijdlijn die het beeld met het geluid laat meelopen ---
  if (pad === '/api/meespelen' && methode === 'GET') {
    const lied = vindLiedje(query.get('liedje'));
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    // Een opgehaald nummer heeft muziek maar geen eigen opname-analyse. Dan spelen we de muziek zelf
    // (de akkoorden staan als voorstel in de liedkaart); een meelopend beeld zou op deze opname niet
    // kloppen, want die is niet op maat geanalyseerd.
    const eigenMuziek = muziekVoorLiedje(lied);
    // Muziek uit je eigen map: het beeld loopt mee zodra er akkoorden zijn — uit de analyse van een
    // opname, uit het schema van het liedje of uit het voorstel dat de kaart erboven ook laat zien.
    // Pas als er helemaal geen akkoorden zijn, blijft het bij alleen muziek.
    let voorstelModel = null;
    try { voorstelModel = modelMetVoorstel(lied); } catch (e) { voorstelModel = null; }
    // 'Eigen akkoorden' betekent: het liedje heeft ze zelf (in de tekst of uit de analyse van een
    // opname). De akkoorden van het model kunnen ook van het voorstel komen, dus die tellen hier niet.
    const heeftEigenAkkoorden = !!((lied.akkoordenPerMaat && lied.akkoordenPerMaat.length) ||
      heeftAkkoordenInTekst(lied.chordpro));
    const modelAkkoorden = (voorstelModel && voorstelModel.model && voorstelModel.model.akkoorden) || [];
    const heeftAkkoorden = heeftEigenAkkoorden || modelAkkoorden.length > 0;
    const voorstelAlleen = heeftAkkoorden && !heeftEigenAkkoorden;
    if (eigenMuziek && eigenMuziek.bestaat && !heeftAkkoorden) {
      json(res, 200, {
        liedje: {
          id: lied.id,
          titel: lied.titel,
          artiest: lied.artiest,
          heeftMelodie: false,
          eigenAudio: false
        },
        tijdlijn: null,
        alleenMuziek: true,
        audio: `/api/muziek/bestand?liedje=${lied.id}`,
        bron: 'muziek',
        melding: 'Dit is de muziek die je hebt opgehaald. De akkoorden staan in de kaart erboven ' +
          '(een voorstel, want dit nummer had ze niet). Er loopt geen beeld mee: deze opname is niet ' +
          'op maat geanalyseerd. Wil je de begeleiding horen, gebruik dan de speler onder Begeleiding.'
      });
      return;
    }

    let plan;
    try {
      plan = meespeelVoorLiedje(lied, query);
    } catch (e) {
      // Geen melodie en geen akkoorden, maar wél muziek (bijvoorbeeld een liedje dat uit een link is
      // opgehaald)? Dan spelen we die muziek gewoon. Met akkoorden meespelen kan niet, luisteren wel.
      const eigen = eigenAudioUrl(lied);
      if (eigen) {
        json(res, 200, {
          liedje: {
            id: lied.id,
            titel: lied.titel,
            artiest: lied.artiest,
            heeftMelodie: false,
            eigenAudio: false
          },
          tijdlijn: null,
          alleenMuziek: true,
          audio: eigen,
          bron: 'muziek',
          melding: 'Voor dit liedje zijn geen akkoorden overgeleverd, dus er loopt niets mee. ' +
            'Je hoort nu de muziek zelf \u2014 speel gerust op gehoor mee.'
        });
        return;
      }
      json(res, 400, { fout: e.message });
      return;
    }
    const metOpname = meespeelEigenAudio(lied) && query.get('bron') !== 'synth';
    json(res, 200, {
      liedje: {
        id: lied.id,
        titel: lied.titel,
        artiest: lied.artiest,
        heeftMelodie: !!(lied.noten && lied.noten.length),
        eigenAudio: metOpname
      },
      tijdlijn: tijdlijn.tijdlijnVanPlan(plan),
      voorstel: voorstelAlleen,
      audio: metOpname ? eigenAudioUrl(lied) : `/api/meespelen/audio?${meespeelQuery(query)}`,
      bron: metOpname
        ? ((lied.audio_bestand && lied.akkoordenPerMaat && lied.akkoordenPerMaat.length) ? 'opname' : 'muziek')
        : 'synth'
    });
    return;
  }
  if (pad === '/api/meespelen/audio' && methode === 'GET') {
    const lied = vindLiedje(query.get('liedje'));
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    let resultaat;
    try {
      resultaat = maakMeespeelAudio(lied, query);
    } catch (e) {
      json(res, 400, { fout: e.message });
      return;
    }
    stuurBestand(req, res, resultaat.bestand, resultaat.type);
    return;
  }

  // --- instellingen ---
  if (pad === '/api/instellingen' && methode === 'GET') {
    json(res, 200, alleInstellingen());
    return;
  }
  if (pad === '/api/instellingen' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const gevraagd = SLEUTELS.filter(sleutel => Object.prototype.hasOwnProperty.call(body, sleutel));
    const gevoelig = gevraagd.filter(sleutel => GEVOELIGE_INSTELLINGEN.indexOf(sleutel) >= 0);
    if (gevoelig.length && !isBeheerder(req)) {
      json(res, 403, { fout: 'Alleen de beheerder kan de Spotify-sleutels instellen.' });
      return;
    }
    for (const sleutel of gevraagd) zetInstelling(sleutel, body[sleutel]);
    json(res, 200, { ok: true, instellingen: alleInstellingen() });
    return;
  }

  // --- muziek of video uploaden en er het akkoordschema bij zoeken ---
  if (pad === '/api/analyse' && methode === 'POST') {
    const soort = String(req.headers['content-type'] || '').toLowerCase();
    if (!/^(audio|video)\//.test(soort)) {
      json(res, 400, { fout: 'Stuur een geluids- of videobestand (mp3, m4a, wav, ogg, webm of mp4).' });
      return;
    }
    let buffer;
    try {
      buffer = await leesBody(req, 200 * 1024 * 1024);
    } catch (e) {
      json(res, 400, { fout: 'Dit bestand is groter dan 200 MB.' });
      return;
    }
    if (buffer.length < 1024) { json(res, 400, { fout: 'Het bestand is leeg of te klein.' }); return; }
    // de bestandsnaam komt als URL-gecodeerde kop binnen (spa_ties en haakjes)
    let naamKop = String(req.headers['x-bestandsnaam'] || 'opname');
    try { naamKop = decodeURIComponent(naamKop); } catch (e) { /* laat staan */ }
    const ruweNaam = veiligeNaam(naamKop);
    const tijdelijk = path.join(MEDIA_DIR, 'preview', `upload-${Date.now()}-${ruweNaam}`);
    fs.writeFileSync(tijdelijk, buffer);
    let uitkomst;
    try {
      uitkomst = analyseerUpload(tijdelijk, {
        maatsoort: query.get('maatsoort') ? waarheidsgetrouw(query, 'maatsoort', 0, 0, 12) : 0
      });
    } catch (e) {
      try { fs.unlinkSync(tijdelijk); } catch (x) {}
      json(res, 400, { fout: e.message });
      return;
    }
    const titel = titelUitBestandsnaam(naamKop);
    const gevonden = zoekInBibliotheek(titel);
    const mp3Naam = maakMp3Van(tijdelijk, `upload-${Date.now()}-${ruweNaam.replace(/\.[A-Za-z0-9]+$/, '')}.mp3`.slice(-160));
    try { fs.unlinkSync(tijdelijk); } catch (e) {}
    const accordeerschema = uitkomst.akkoordenPerMaat.length
      ? schemaAlsChordpro(titel, uitkomst.toonsoort, Math.round(uitkomst.tempo), uitkomst.akkoordenPerMaat)
      : `{title: ${titel}}\n{key: ${uitkomst.toonsoort}}\n`;
    const nu = new Date().toISOString();
    const notitie = `Automatisch herkend uit een upload (${uitkomst.aantalMaten} maten, zekerheid ${Math.round(uitkomst.gemiddeldeZekerheid * 100)}%). Controleer het schema en pas het gerust aan.`;
    const woorden = woordenVan(gevonden);
    const info = db.prepare(`INSERT INTO liedjes (titel, artiest, taal, genre, moeilijkheid, toonsoort, tempo, strum, bron, youtube, notitie, chordpro, aangemaakt, akkoorden_per_maat, maatsoort, eerste_tel, tekst, tekst_van)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      titel, '', 'nl', gevonden ? 'Overgenomen' : 'Eigen opname', 2, uitkomst.toonsoort,
      Math.max(40, Math.min(200, Math.round(uitkomst.tempo))), 'D DU UDU',
      gevonden ? `Herkend uit upload; lijkt op "${gevonden.titel}"` : 'Herkend uit upload',
      '', notitie, accordeerschema, nu,
      JSON.stringify(uitkomst.akkoordenPerMaat), uitkomst.maatsoort,
      Math.max(0, Number(uitkomst.eersteTelSeconden) || 0),
      woorden.tekst, woorden.van);
    const id = EIGEN_START + Number(info.lastInsertRowid);
    if (mp3Naam) {
      db.prepare('UPDATE liedjes SET audio_bestand = ?, audio_titel = ? WHERE id = ?')
        .run(mp3Naam, `Opname: ${titel}`.slice(0, 120), Number(info.lastInsertRowid));
    }
    json(res, 201, {
      ok: true,
      id,
      titel,
      analyse: {
        tempo: Math.round(uitkomst.tempo * 10) / 10,
        maatsoort: uitkomst.maatsoort,
        toonsoort: uitkomst.toonsoort,
        akkoordenPerMaat: uitkomst.akkoordenPerMaat,
        gemiddeldeZekerheid: uitkomst.gemiddeldeZekerheid,
        aantalMaten: uitkomst.aantalMaten,
        seconden: uitkomst.seconden
      },
      gevonden: gevonden || null,
      audio: mp3Naam ? `/media/audio/${mp3Naam}` : ''
    });
    return;
  }

  // --- een hele muziekmap in één keer ---
  // --- muziekmappen: welke mappen kijkt de app na? ---
  if (pad === '/api/mappen' && methode === 'GET') {
    json(res, 200, mappenBeeld());
    return;
  }
  if (pad === '/api/mappen' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const ingevoerd = String(body.pad || '').trim();
    if (!ingevoerd) {
      json(res, 400, { fout: 'Geef een map op, bijvoorbeeld /mnt/Nas/Nas-Opslag/Muziek.' });
      return;
    }
    if (!path.isAbsolute(ingevoerd)) {
      json(res, 400, { fout: 'Gebruik een volledig pad, vanaf de hoofdmap (/). Bijvoorbeeld /mnt/Nas/Nas-Opslag/Muziek.' });
      return;
    }
    const p = path.resolve(ingevoerd);
    const beeld = mapBeeld(p);
    if (!beeld.bestaat || !beeld.isMap) {
      json(res, 400, { fout: (beeld.fout || 'Deze map kan ik niet gebruiken.') + ' Pad: ' + p });
      return;
    }
    const lijst = leesMappen();
    if (!lijst.includes(p)) lijst.push(p);
    zetMappen(lijst);
    json(res, 201, mappenBeeld());
    return;
  }
  if (pad === '/api/mappen/weg' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const ingevoerd = String(body.pad || '').trim();
    if (!ingevoerd) {
      json(res, 400, { fout: 'Geef de map op die weg moet.' });
      return;
    }
    const p = path.resolve(ingevoerd);
    zetMappen(leesMappen().filter(m => m !== p));
    json(res, 200, mappenBeeld());
    return;
  }

  if (pad === '/api/scan' && methode === 'GET') {
    const uit = scanBestanden(query.get('map'));
    if (uit.fout) { json(res, 400, { fout: uit.fout }); return; }
    json(res, 200, {
      map: uit.map,
      aantal: uit.aantal,
      nieuw: uit.nieuw,
      alGedaan: uit.alGedaan,
      grootteTotaal: uit.grootteTotaal,
      bestanden: uit.bestanden.slice(0, 500)
    });
    return;
  }
  if (pad === '/api/scan' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const limiet = Math.max(1, Math.min(MAX_PER_RONDE, parseInt(body.limiet, 10) || 8));

    // Eén map meegegeven? Dan doen we precies die map, zoals altijd.
    if (String(body.map || '').trim()) {
      const uit = scanRonde(body.map, limiet);
      if (uit.fout) { json(res, 400, { fout: uit.fout }); return; }
      // De map onthouden, zodat de wachter hem ook weet.
      if (uit.map) {
        const p = path.resolve(uit.map);
        const lijst = leesMappen();
        if (!lijst.includes(p)) { lijst.push(p); zetMappen(lijst); }
      }
      json(res, uit.gedaan || uit.mislukt ? 201 : 200, uit);
      return;
    }

    // Geen map meegegeven? Dan alle mappen die in de app staan, één ronde.
    const mappen = leesMappen();
    if (!mappen.length) {
      json(res, 400, { fout: 'Er staat nog geen muziekmap in de app. Voeg er eerst een toe.' });
      return;
    }
    let gedaan = 0, mislukt = 0, rest = 0, totaal = 0;
    const liedjes = [], fouten = [], perMap = [];
    for (const map of mappen) {
      const uit = scanRonde(map, limiet);
      if (uit.fout) {
        perMap.push({ map, fout: uit.fout });
        fouten.push({ bestand: map, pad: map, fout: uit.fout });
        continue;
      }
      gedaan += uit.gedaan || 0;
      mislukt += uit.mislukt || 0;
      rest += uit.rest || 0;
      totaal += uit.totaal || 0;
      for (const l of (uit.liedjes || [])) liedjes.push(l);
      for (const f of (uit.fouten || [])) fouten.push(f);
      perMap.push({ map, gedaan: uit.gedaan, mislukt: uit.mislukt, rest: uit.rest, totaal: uit.totaal });
    }
    json(res, gedaan || mislukt ? 201 : 200, {
      mappen: perMap,
      gedaan,
      mislukt,
      rest,
      totaal,
      klaar: rest === 0,
      liedjes,
      fouten,
      wanneer: new Date().toISOString()
    });
    return;
  }

  // --- spotify ---
  if (pad === '/api/spotify/status' && methode === 'GET') {
    const inst = spotifyInstellingen();
    json(res, 200, {
      kanZoeken: !!(inst.clientId && inst.clientSecret),
      markt: inst.markt,
      uitleg: inst.clientId && inst.clientSecret
        ? 'Zoeken in Spotify staat aan. Voor afspelen op afstand is een accountkoppeling met inlog nodig; in de app zelf speelt de Spotify-speler gewoon af.'
        : 'Koppelen en meespelen werkt met alleen een link. Voor zoeken vul je een eigen Client ID en Secret in bij Instellingen.'
    });
    return;
  }
  if (pad === '/api/spotify/instellingen' && methode === 'POST') {
    const body = await leesJsonBody(req);
    if (Object.prototype.hasOwnProperty.call(body, 'client_id')) zetInstelling('spotify_client_id', String(body.client_id || '').trim().slice(0, 120));
    if (Object.prototype.hasOwnProperty.call(body, 'client_secret')) zetInstelling('spotify_client_secret', String(body.client_secret || '').trim().slice(0, 120));
    if (Object.prototype.hasOwnProperty.call(body, 'markt')) zetInstelling('spotify_markt', String(body.markt || 'NL').toUpperCase().slice(0, 2));
    zetInstelling('spotify_token', '');
    const inst = spotifyInstellingen();
    let proef = { ok: true };
    try {
      if (inst.clientId && inst.clientSecret) {
        const token = await spotifyToken();
        const gevonden = await spotify.zoek('test', { token, markt: inst.markt, aantal: 1 });
        proef = { ok: true, gevonden: gevonden.length };
      }
    } catch (e) {
      proef = { ok: false, fout: e.message };
    }
    json(res, proef.ok ? 200 : 400, { ok: proef.ok, kanZoeken: !!(inst.clientId && inst.clientSecret), fout: proef.fout });
    return;
  }
  if (pad === '/api/spotify/zoek' && methode === 'GET') {
    const term = String(query.get('q') || '').trim();
    if (term.length < 2) { json(res, 400, { fout: 'Typ minstens twee letters.' }); return; }
    try {
      const token = await spotifyToken();
      const inst = spotifyInstellingen();
      const uit = await spotify.zoek(term, { token, markt: inst.markt, aantal: Math.max(1, Math.min(20, parseInt(query.get('aantal'), 10) || 8)) });
      json(res, 200, { zoekterm: term, resultaten: uit });
    } catch (e) {
      json(res, 400, { fout: e.message });
    }
    return;
  }
  if (pad === '/api/spotify/koppeling' && methode === 'GET') {
    const lied = vindLiedje(query.get('liedje'));
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    json(res, 200, { koppeling: koppelingVan(lied.id) });
    return;
  }
  if (pad === '/api/spotify/koppeling' && methode === 'POST') {
    const body = await leesJsonBody(req);
    const lied = vindLiedje(body.liedje);
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const koppeling = spotify.leesLink(body.link || body.uri || '');
    if (!koppeling) {
      json(res, 400, { fout: 'Dat lijkt geen Spotify-link. Plak bijvoorbeeld https://open.spotify.com/track/… of spotify:track:…' });
      return;
    }
    let token = '';
    try { token = await spotifyToken(); } catch (e) { token = ''; }
    const kaart = await spotify.beschrijf(koppeling, token);
    db.prepare(`INSERT INTO spotify_koppelingen (liedje_id, uri, soort, id, titel, artiest, embed, toegevoegd)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(liedje_id) DO UPDATE SET uri = excluded.uri, soort = excluded.soort, id = excluded.id,
        titel = excluded.titel, artiest = excluded.artiest, embed = excluded.embed, toegevoegd = excluded.toegevoegd`)
      .run(Number(lied.id), kaart.uri, kaart.soort, kaart.id, kaart.titel || '', kaart.artiest || '', kaart.embed, new Date().toISOString());
    json(res, 201, { ok: true, koppeling: koppelingVan(lied.id) });
    return;
  }
  if (pad === '/api/spotify/koppeling' && methode === 'DELETE') {
    const lied = vindLiedje(query.get('liedje'));
    if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    db.prepare('DELETE FROM spotify_koppelingen WHERE liedje_id = ?').run(Number(lied.id));
    json(res, 200, { ok: true });
    return;
  }

  // --- casten ---
  if (pad === '/api/cast/apparaten' && methode === 'GET') {
    // Eerst via mDNS; vindt de hulp niets, dan loopt hij ook het eigen netwerk af (poort 8009).
    // Dat duurt even, vandaar de ruime tijd hier.
    const bereik = String(query.get('bereik') || eigenNetwerk() || '');
    const uit = castHelper(bereik ? ['apparaten', bereik] : ['apparaten'], 60000);
    json(res, 200, Object.assign({ apparaten: [], python: CAST_PYTHON, bereik }, uit));
    return;
  }
  // Welk geluid hoort er bij dit liedje? Dezelfde keuze als bij casten: je eigen opname als die er is,
  // anders de begeleiding die de app maakt. Geeft een pad binnen de app terug (nog geen volledig adres).
  if (pad === '/api/cast/audio' && methode === 'GET') {
    const gevraagd = vindLiedje(query.get('liedje'));
    if (!gevraagd) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
    const keuze = castGeluid(gevraagd, {
      bron: query.get('bron') || '', capo: query.get('capo'), transpose: query.get('transpose'),
      tempo: query.get('tempo'), aftellen: query.get('aftellen') !== '0', klik: query.get('klik') === '1'
    });
    if (!keuze.pad) {
      json(res, 400, { fout: keuze.fout || 'Geen audio om te casten.' });
      return;
    }
    // Het volledige adres: precies het adres waarmee deze pagina de app heeft geopend. Dat is van
    // buiten bereikbaar, dus een cast in welk netwerk dan ook kan het geluid ophalen.
    const gastheer = req.headers.host || ('localhost:' + PORT);
    const schema = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
    json(res, 200, {
      url: schema + '://' + gastheer + keuze.pad,
      pad: keuze.pad, type: keuze.type, titel: keuze.titel, artiest: keuze.artiest,
      toelichting: keuze.toelichting
    });
    return;
  }
  if (pad === '/api/cast/start' && methode === 'POST') {
    const body = await leesJsonBody(req);
    let mediaUrl = String(body.url || '');
    let titel = String(body.titel || 'AkkoordKast');
    let artiest = String(body.artiest || '');
    let type = String(body.type || 'audio/mpeg');
    let keuzeFout = '';
    if (!mediaUrl && body.liedje) {
      const lied = vindLiedje(body.liedje);
      if (!lied) { json(res, 404, { fout: 'Liedje niet gevonden' }); return; }
      const keuze = castGeluid(lied, body);
      keuzeFout = keuze.fout || '';
      mediaUrl = keuze.pad || '';
      type = keuze.type || type;
      titel = keuze.titel || titel;
      artiest = keuze.artiest || artiest;
    }
    if (!mediaUrl) { json(res, 400, { fout: keuzeFout || 'Geen audio om te casten.' }); return; }

    // Waar haalt de cast het geluid vandaan? Altijd bij deze machine in het eigen netwerk, en niet bij
    // het adres waarmee jij de app hebt openstaan. Dat laatste kan namelijk een adres van buiten zijn
    // (of van een ander netwerk) en dat kan de cast niet bereiken - dan mislukte het casten zodra je
    // ergens anders was. Een zelf opgegeven adres in het eigen netwerk mag wel.
    const lokaal = castBasis();
    const gevraagd = String(body.basis || '').replace(/\/$/, '');
    const inEigenNetwerk = /^https?:\/\/(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(gevraagd);
    const basis = (gevraagd && inEigenNetwerk)
      ? gevraagd
      : (lokaal || `http://${req.headers.host || ('localhost:' + PORT)}`);

    // Wat de pagina ook meestuurt: alleen het pad blijft over, want het geluid moet via het eigen
    // netwerk opgehaald worden.
    let paddeel = String(mediaUrl);
    if (/^https?:\/\//i.test(paddeel)) {
      try {
        const alsAdres = new URL(paddeel);
        paddeel = alsAdres.pathname + alsAdres.search;
      } catch (e) { /* laat hem dan maar zoals hij is */ }
    }
    const absoluut = basis.replace(/\/$/, '') + paddeel;
    const poster = basis.replace(/\/$/, '') + '/icon-512.png';
    const uit = castHelper(['speel', String(body.apparaat || ''), absoluut, titel, artiest, type, poster], 30000);
    if (!uit.fout) {
      zetInstelling('cast_apparaat', String(body.apparaat || ''));
      zetInstelling('cast_naam', String(body.naam || ''));
    }
    json(res, uit.fout ? 502 : 200, Object.assign({ basis }, uit));
    return;
  }
  if (pad === '/api/cast/stop' && methode === 'POST') {
    const body = await leesJsonBody(req);
    json(res, 200, castHelper(['stop', String(body.apparaat || '')], 20000));
    return;
  }
  if (pad === '/api/cast/volume' && methode === 'POST') {
    const body = await leesJsonBody(req);
    json(res, 200, castHelper(['volume', String(body.apparaat || ''), String(body.niveau)], 20000));
    return;
  }
  if (pad === '/api/cast/status' && methode === 'POST') {
    const body = await leesJsonBody(req);
    json(res, 200, castHelper(['status', String(body.apparaat || '')], 20000));
    return;
  }

  // --- media ---
  if (pad.startsWith('/media/')) {
    const rest = pad.slice('/media/'.length);
    if (rest.includes('..') || rest.includes('\0')) { json(res, 400, { fout: 'Ongeldige bestandsnaam' }); return; }
    const bestand = path.join(MEDIA_DIR, rest);
    if (!bestand.startsWith(MEDIA_DIR)) { json(res, 400, { fout: 'Ongeldige bestandsnaam' }); return; }
    stuurBestand(req, res, bestand);
    return;
  }

  // --- statische bestanden ---
  if (methode === 'GET' || methode === 'HEAD') {
    const rest = pad.replace(/^\/+/, '');
    if (rest.includes('..') || rest.includes('\0')) { json(res, 400, { fout: 'Ongeldige bestandsnaam' }); return; }
    // Naast public/ is er één map die de browser ook mag lezen: lib/. Daar staat de
    // rekenkunde die zowel de server als de app gebruikt (bijvoorbeeld de metronoom). Deze
    // bestanden horen na een bijwerking meteen vers te zijn, net als de pagina zelf — anders
    // zie je tot vijf minuten een oude versie (dat gebeurde echt toen een nieuw rekenbestand
    // en de pagina samen veranderden).
    if (/^lib\/[a-z0-9-]+\.js$/.test(rest)) {
      stuurBestand(req, res, path.join(__dirname, rest), MIME['.js'], { 'cache-control': 'no-cache' });
      return;
    }
    // De handleiding hoort bij een map met een eigen pagina: /handleiding/ opent hem. Hij zit niet meer
    // in het repo (die houd je voor jezelf): staat hij in de gegevensmap, dan komt hij daarvandaan, en
    // anders uit public/ zoals vroeger.
    if (/^handleiding(\/|$)/.test(rest)) {
      const restant = rest.replace(/^handleiding\/?/, '') || 'index.html';
      const eigen = path.join(DATA_DIR, 'handleiding', restant);
      const uitRepo = path.join(__dirname, 'public', 'handleiding', restant);
      // De plaatjes staan in docs/img van het programma zelf (die zijn openbaar en bevatten geen
      // adressen); alleen de pagina zelf hoeft geplaatst te worden.
      const uitBeeld = restant.startsWith('img/') && /^img\/[a-z0-9._-]+$/i.test(restant)
        ? path.join(__dirname, 'docs', restant)
        : path.join(__dirname, 'docs', 'img', '__niet-gevonden__');
      const bestand = fs.existsSync(eigen) ? eigen : (fs.existsSync(uitRepo) ? uitRepo : uitBeeld);
      if (fs.existsSync(bestand) && fs.statSync(bestand).isFile()) {
        stuurBestand(req, res, bestand, MIME[path.extname(bestand).toLowerCase()] || MIME['.html'],
          { 'cache-control': 'no-cache' });
        return;
      }
    }
    const bestand = path.join(__dirname, 'public', rest);
    if (!bestand.startsWith(path.join(__dirname, 'public'))) { json(res, 400, { fout: 'Ongeldige bestandsnaam' }); return; }
    if (Object.prototype.hasOwnProperty.call(MIME, path.extname(bestand).toLowerCase()) && fs.existsSync(bestand) && fs.statSync(bestand).isFile()) {
      // De schil van de app (de service worker en het manifest) hoort na een bijwerking meteen
      // vers te zijn; alleen beeld en geluid mogen kort uit de cache komen (dat scheelt op een
      // podium megabytes). De pagina zelf heeft al dezelfde regel.
      const schil = (rest === 'sw.js' || rest === 'manifest.webmanifest');
      stuurBestand(req, res, bestand, undefined, schil ? { 'cache-control': 'no-cache' } : undefined);
      return;
    }
  }

  json(res, 404, { fout: 'Not found' });
}

const server = http.createServer((req, res) => {
  Promise.resolve()
    .then(() => verwerk(req, res))
    .catch(e => {
      try { json(res, 500, { fout: e.message || 'Interne fout' }); } catch (x) { try { res.end(); } catch (y) {} }
    });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`AkkoordKast luistert op http://0.0.0.0:${PORT} (${bron.alle().length} meegeleverde liedjes)`);
    startWachter();
  });
  // De cloudkoppelingen: kort na het starten kijken of ze er nog zijn, daarna regelmatig.
  setTimeout(() => { cloudZorg().catch(() => {}); }, 5000).unref();
  setInterval(() => { cloudZorg().catch(() => {}); }, 60000).unref();
  // Netjes afsluiten (bijwerken, herstarten van de dienst): de koppelingen losmaken zodat er geen
  // dood hulpstuk achterblijft waar de volgende start overheen moet.
  for (const signaal of ['SIGTERM', 'SIGINT']) {
    process.on(signaal, () => {
      for (const slot of CLOUD_SLOTS) {
        try { if (CLOUD_KIND[slot]) CLOUD_KIND[slot].kill('SIGTERM'); } catch (e) {}
        try {
          const mount = cloudMountVoor(slot);
          if (cloudGemount(mount)) spawnSync(CLOUD_FUSERMOUNT, ['-uz', mount], { timeout: 5000 });
        } catch (e) {}
      }
      process.exit(0);
    });
  }
}

module.exports = {
  server, db, verstuur: verwerk, herstelOphaalTeksten,
  wachterBeeld, wachterRonde, startWachter, scanRonde,
  weergave, lijstItem, zoekLiedjes, normaliseerLiedje, vindLiedje, eigenRij,
  maakPreview, previewVoorLiedje, castHelper, leesInstelling, zetInstelling, mountpuntVoor,
  cloudStand, cloudZorg, cloudKoppelAan, cloudKoppelUit, schrijfCloudRemote, leesCloudToken,
  cloudMountArgumenten, cloudGemount, fuseRuimVoorAnderen,
  paden: { DATA_DIR, MEDIA_DIR, DB_PATH, CAST_HELPER, EIGEN_START, PORT }
};

// Een liedje dat uit een link is opgehaald heeft de melding "de bladmuziek staat er nog niet in" in de
// tekst staan. Zodra er akkoorden zijn klopt dat niet meer. Dit zet het één keer recht, ook voor liedjes
// die de akkoorden al eerder kregen (zoals de verzameling van de gebruiker).
function herstelOphaalTeksten() {
  const rijen = db.prepare('SELECT id, titel, toonsoort, tempo, chordpro, akkoorden_per_maat FROM liedjes').all();
  let gedaan = 0;
  for (const rij of rijen) {
    const tekst = String(rij.chordpro || '');
    // Alleen liedjes waar een melding van de app in staat (van het ophalen of van een eerdere versie).
    // Zo blijft de eigen liedtekst van de gebruiker met rust.
    const melding = isOphaalTekst(tekst) || /uit de opname gehaald|kon niet uit deze opname worden gehaald/.test(tekst);
    if (!melding) continue;
    let perMaat = [];
    try { perMaat = JSON.parse(String(rij.akkoorden_per_maat || '[]')) || []; } catch (e) { perMaat = []; }
    if (!Array.isArray(perMaat) || !perMaat.filter(Boolean).length) {
      // Geen akkoorden: alleen opruimen als er muziek is, want anders is de melding nog het enige dat er staat.
      const muziek = muziekVanEigenLiedje(rij.id);
      if (!muziek || !muziek.bestaat) continue;
    }
    db.prepare('UPDATE liedjes SET chordpro = ? WHERE id = ?').run(akkoordBlad(rij, perMaat), Number(rij.id));
    gedaan += 1;
  }
  if (gedaan) {
    FILTERS.versie = (FILTERS.versie || 0) + 1;
    console.log('bladmuziek rechtgezet bij ' + gedaan + ' liedje(s)');
  }
  return gedaan;
}

// Zodra de app geladen is begint hij zelf met het aanvullen van bladmuziek — tenzij de beheerder het
// heeft uitgezet, of de omgeving zegt dat het niet moet (zoals in de proeven).
try { startOpnameAuto(); } catch (e) { console.log('zelf aanvullen kon niet starten: ' + e.message); }
try { herstelOphaalTeksten(); } catch (e) { console.log('meldingen rechtzetten mislukte: ' + e.message); }
