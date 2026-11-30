'use strict';
// Inloggen met Google: alleen accounts die de beheerder koppelt komen binnen, de sessie hangt aan een
// profiel (zodat je gegevens op elk apparaat klaarstaan) en er komt nooit een sleutel in een antwoord.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const hulp = require('./hulp');
const CLIENT_ID = 'proef.apps.googleusercontent.com';

// Een nep-Google: het token-eindpunt wisselt de code om voor een bewijs (id_token) en het
// tokeninfo-eindpunt leest dat bewijs weer uit. Zo test de proef de hele route zonder internet.
function nepGoogle() {
  const accounts = new Map();
  const gezien = [];
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/tokeninfo')) {
      const id = new URL('http://x' + req.url).searchParams.get('id_token') || '';
      let info = {};
      try { info = JSON.parse(Buffer.from(String(id).split('.')[1], 'base64url').toString('utf8')); } catch (e) { info = {}; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(info));
      return;
    }
    let lichaam = '';
    req.on('data', d => { lichaam += d; });
    req.on('end', () => {
      const params = new URLSearchParams(lichaam);
      gezien.push({ pad: req.url, params });
      const account = accounts.get(params.get('code')) || {};
      const stuk = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const id = stuk({ alg: 'nep' }) + '.' + stuk(account) + '.nep';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id_token: id, access_token: 'nep-toegang', token_type: 'Bearer' }));
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({
    poort: server.address().port,
    zetAccount: (code, velden) => accounts.set(code, Object.assign({ aud: CLIENT_ID, email_verified: true }, velden)),
    gezien: gezien,
    sluit: () => new Promise(klaar => server.close(klaar))
  })));
}

function koppelKopjes(start) {
  const koek = String(start.headers.get('set-cookie') || '');
  const login = koek.split(',').map(k => k.split(';')[0].trim()).find(k => k.startsWith('ak_login=')) || '';
  return { cookie: login };
}

test('inloggen met Google: alleen gekoppelde accounts, en de sessie hangt aan een profiel', async () => {
  const google = await nepGoogle();
  process.env.GOOGLE_AUTH_URL = 'http://nep-google.test/auth';
  process.env.GOOGLE_TOKEN_URL = `http://127.0.0.1:${google.poort}/token`;
  process.env.GOOGLE_TOKENINFO_URL = `http://127.0.0.1:${google.poort}/tokeninfo`;
  const omgeving = await hulp.start();
  try {
    // 1. Nog niets ingesteld: de app zegt dat eerlijk en verwijst niet door.
    const leeg = await hulp.haal(omgeving.basis, '/api/inloggen');
    assert.equal(leeg.status, 200);
    assert.equal(leeg.data.ingesteld, false, 'zonder client-ID is inloggen met Google nog niet aan');
    assert.equal(leeg.data.aangemeld, null);
    const teVroeg = await hulp.haal(omgeving.basis, '/api/inloggen/google', { redirect: 'manual' });
    assert.equal(teVroeg.status, 302);
    assert.match(String(teVroeg.headers.get('location')), /inloggen=niet-ingesteld/);

    // 2. Instellen mag alleen de beheerder.
    const zonder = await hulp.post(omgeving.basis, '/api/inloggen/instellingen', { client_id: CLIENT_ID, client_secret: 'geheim' });
    assert.equal(zonder.status, 403, 'de instellingen horen achter de beheerderssessie te zitten');

    const baas = await hulp.alsBeheerder(omgeving.basis, 'proefwachtwoord-inloggen');
    const instellen = await baas.post('/api/inloggen/instellingen', {
      client_id: CLIENT_ID, client_secret: 'proefgeheim'
    });
    assert.equal(instellen.status, 200, JSON.stringify(instellen.data));
    assert.equal(instellen.data.ingesteld, true);
    assert.match(instellen.data.terugkeer, /\/api\/inloggen\/google\/terug$/);

    // Achter de tunnel bepaalt x-forwarded-proto/host het terugkeeradres.
    const doorstuur = await hulp.haal(omgeving.basis, '/api/inloggen', {
      headers: Object.assign({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'muziek.example.org' }, { cookie: baas.koekje })
    });
    assert.equal(doorstuur.data.terugkeer, 'https://muziek.example.org/api/inloggen/google/terug');
    assert.equal(JSON.stringify(doorstuur.data).includes('proefgeheim'), false, 'het geheim hoort niet in een antwoord');

    // 3. Een ronde zonder koppeling: een vreemd account komt er niet in.
    const start = await baas.haal('/api/inloggen/google', { redirect: 'manual' });
    assert.equal(start.status, 302);
    const naarGoogle = new URL(String(start.headers.get('location')));
    assert.equal(naarGoogle.origin + naarGoogle.pathname, 'http://nep-google.test/auth');
    assert.equal(naarGoogle.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(naarGoogle.searchParams.get('redirect_uri'), 'http://' + new URL(omgeving.basis).host + '/api/inloggen/google/terug');
    assert.equal(naarGoogle.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(naarGoogle.searchParams.get('code_challenge'), 'de PKCE-uitdaging hoort erbij');
    assert.equal(naarGoogle.searchParams.get('scope'), 'openid email profile');
    const staat = naarGoogle.searchParams.get('state');
    const login = koppelKopjes(start);
    assert.ok(login.cookie, 'de app hoort een tijdelijk aanmeldkoekje te zetten');

    google.zetAccount('code-vreemd', { sub: '999', email: 'vreemd@example.com', name: 'Vreemd' });
    const vreemd = await hulp.haal(omgeving.basis,
      `/api/inloggen/google/terug?code=code-vreemd&state=${encodeURIComponent(staat)}`,
      { headers: login, redirect: 'manual' });
    assert.equal(vreemd.status, 302);
    assert.match(String(vreemd.headers.get('location')), /inloggen=mis/);
    assert.match(String(vreemd.headers.get('location')), /niet-gekoppeld/);
    assert.equal(String(vreemd.headers.get('set-cookie') || '').includes('ak_beheer=' + ';'), false,
      'een geweigerde aanmelding mag geen sessie zetten');
    assert.equal(omgeving.app.db.prepare('SELECT COUNT(*) AS n FROM gebruikers').get().n, 0,
      'een geweigerd account hoort niet in de lijst te komen');

    // 4. De beheerder koppelt zijn eigen account aan het beheerdersprofiel.
    google.zetAccount('code-baas', { sub: '12345', email: 'tom@example.com', name: 'Tom Werdens' });
    const koppelStart = await baas.haal(`/api/inloggen/google?koppel=${baas.profiel}`, { redirect: 'manual' });
    const koppelStaat = new URL(String(koppelStart.headers.get('location'))).searchParams.get('state');
    const klaar = await hulp.haal(omgeving.basis,
      `/api/inloggen/google/terug?code=code-baas&state=${encodeURIComponent(koppelStaat)}`,
      // Beide koekjes mee: het beheerderskoekje (want koppelen mag alleen de beheerder) en het
      // tijdelijke aanmeldkoekje met de staat en de PKCE-sleutel.
      { headers: { cookie: baas.koekje + '; ' + koppelKopjes(koppelStart).cookie }, redirect: 'manual' });
    assert.equal(klaar.status, 302);
    const terug = new URL('http://x' + String(klaar.headers.get('location')));
    assert.match(terug.searchParams.get('inloggen'), /kopp|aangemeld/, String(klaar.headers.get('location')));
    assert.equal(String(terug.searchParams.get('profiel')), String(baas.profiel));
    const rij = omgeving.app.db.prepare('SELECT * FROM gebruikers').get();
    assert.equal(rij.email, 'tom@example.com');
    assert.equal(rij.rol, 'beheerder', 'het account achter het beheerdersprofiel hoort beheerder te zijn');
    assert.equal(JSON.stringify(rij).includes('nep-toegang'), false, 'er hoort geen token in de database te staan');

    // 5. Opnieuw inloggen: nu komt hij binnen, met een sessie die aan zijn profiel hangt.
    const start2 = await baas.haal('/api/inloggen/google', { redirect: 'manual' });
    const staat2 = new URL(String(start2.headers.get('location'))).searchParams.get('state');
    const binnen = await hulp.haal(omgeving.basis,
      `/api/inloggen/google/terug?code=code-baas&state=${encodeURIComponent(staat2)}`,
      { headers: koppelKopjes(start2), redirect: 'manual' });
    const sessieKoek = String(binnen.headers.get('set-cookie') || '').split(',').map(k => k.split(';')[0].trim())
      .find(k => k.startsWith('ak_beheer='));
    assert.ok(sessieKoek, 'er hoort een sessiekoekje te komen');
    const wie = await hulp.haal(omgeving.basis, '/api/inloggen', { headers: { cookie: sessieKoek } });
    assert.equal(wie.data.aangemeld.naam, 'Tom Werdens');
    assert.equal(wie.data.aangemeld.rol, 'beheerder');
    assert.equal(wie.data.aangemeld.profiel_id, Number(baas.profiel));

    // Die sessie is echt beheerder: de koppelkaart werkt ermee.
    const stand = await hulp.haal(omgeving.basis, '/api/cloud', { headers: { cookie: sessieKoek, 'x-profiel': String(baas.profiel) } });
    assert.equal(stand.status, 200, 'een beheerderssessie via Google hoort bij het beheer te mogen');
    assert.equal(JSON.stringify(stand.data).includes('proefgeheim'), false, 'geen geheim in de cloudstand');

    // 6. Een verkeerde staat of een ontbrekend koekje wordt geweigerd.
    const verkeerd = await hulp.haal(omgeving.basis, '/api/inloggen/google/terug?code=code-baas&state=onzin',
      { headers: koppelKopjes(start2), redirect: 'manual' });
    assert.match(String(verkeerd.headers.get('location')), /state-klopt-niet/);
    const zonderKoekje = await hulp.haal(omgeving.basis, `/api/inloggen/google/terug?code=code-baas&state=${encodeURIComponent(staat2)}`,
      { redirect: 'manual' });
    assert.match(String(zonderKoekje.headers.get('location')), /geen-aanmelding/);

    // 7. De beheerder ziet de aanmelding in de lijst en kan hem losmaken.
    const lijst = await baas.haal('/api/gebruikers');
    assert.equal(lijst.status, 200);
    assert.equal(lijst.data.gebruikers.length, 1);
    assert.equal(lijst.data.gebruikers[0].email, 'tom@example.com');
    assert.equal(JSON.stringify(lijst.data).includes('proefgeheim'), false);
    const vreemdeLijst = await hulp.haal(omgeving.basis, '/api/gebruikers');
    assert.equal(vreemdeLijst.status, 403);

    const los = await baas.post('/api/gebruikers/los', { id: lijst.data.gebruikers[0].id });
    assert.equal(los.status, 200, JSON.stringify(los.data));
    assert.equal(omgeving.app.db.prepare('SELECT COUNT(*) AS n FROM gebruikers').get().n, 0);
    assert.equal(omgeving.app.db.prepare('SELECT COUNT(*) AS n FROM sessies WHERE gebruiker_id <> 0').get().n, 0,
      'de sessies van die aanmelding horen mee te verdwijnen');

    // En het losgemaakte account komt er daarna niet meer in.
    const start3 = await baas.haal('/api/inloggen/google', { redirect: 'manual' });
    const staat3 = new URL(String(start3.headers.get('location'))).searchParams.get('state');
    const opnieuw = await hulp.haal(omgeving.basis,
      `/api/inloggen/google/terug?code=code-baas&state=${encodeURIComponent(staat3)}`,
      { headers: koppelKopjes(start3), redirect: 'manual' });
    assert.match(String(opnieuw.headers.get('location')), /niet-gekoppeld/);

    // Het geheim is nooit over de lijn gekomen bij het token-eindpunt van Google.
    assert.ok(google.gezien.some(g => g.params.get('client_id') === CLIENT_ID), 'de client-ID hoort meegestuurd te worden');
    assert.equal(google.gezien.some(g => String(g.params.get('code_verifier') || '').length < 20), false,
      'de PKCE-sleutel hoort mee te gaan');
  } finally {
    await omgeving.stop();
    delete process.env.GOOGLE_AUTH_URL;
    delete process.env.GOOGLE_TOKEN_URL;
    delete process.env.GOOGLE_TOKENINFO_URL;
    await google.sluit();
  }
});
