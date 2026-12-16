// ============================================================================
// Agent SAV U'mob v2 — C44 : /api/whatsapp-templates — modèles WhatsApp (Meta)
//
// RÔLE : lister les VRAIS modèles de messages WhatsApp (noms techniques
// EXACTS, langue, statut) tels que les voit le numéro d'envoi de la
// plateforme (WA_PHONE_NUMBER_ID). Motivation : MODELES_WA dans index.html
// est une liste figée (relevé 05/11) et Meta a refusé proposition_maintenance_v2
// avec « (#132001) Template name does not exist in the translation » alors que
// le Gestionnaire le montre Actif → on liste ici ce que Meta voit VRAIMENT.
//
//   GET ?secret=<WEBHOOK_SECRET>                  → tous les modèles
//   GET ?secret=…&nom=proposition_maintenance_v2  → filtrer par nom exact
//   GET ?secret=…&waba=<WABA_ID>                  → forcer un WABA (repli si
//        «me» ne marche pas ; le wid est visible dans l'URL du Gestionnaire
//        WhatsApp : business.facebook.com/wa/...?wid=<WABA_ID>)
//
// Réponses : 200 {ok, numero:{...}, source, modeles:[…]} ; 401 secret ;
// 405 méthode ; 500 config. Aucune écriture, aucun envoi — diagnostic seul.
// ============================================================================

var VERSION = 'C44-TPL-1';

function env(nom) { return process.env[nom] || ''; }

function secretDe(req) {
  try { if (req.query && req.query.secret) return String(req.query.secret); } catch (e) {}
  var u = (req.url || '').indexOf('?') !== -1 ? req.url.slice((req.url || '').indexOf('?') + 1) : '';
  var m = u.match(/(?:^|&)secret=([^&]*)/);
  return m ? decodeURIComponent(m[1]) : '';
}

function jetonDe(req) {
  var j = '';
  try { if (req.query && req.query.jeton) return String(req.query.jeton); } catch (e) {}
  var u = (req.url || '').indexOf('?') !== -1 ? req.url.slice((req.url || '').indexOf('?') + 1) : '';
  var m = u.match(/(?:^|&)jeton=([^&]*)/);
  if (m) j = decodeURIComponent(m[1]);
  if (!j && req.headers && req.headers['x-jeton']) j = String(req.headers['x-jeton']);
  return j;
}

function paramDe(req, nom) {
  try { if (req.query && req.query[nom] !== undefined) return String(req.query[nom]); } catch (e) {}
  var u = (req.url || '').indexOf('?') !== -1 ? req.url.slice((req.url || '').indexOf('?') + 1) : '';
  var m = u.match(new RegExp('(?:^|&)' + nom + '=([^&]*)'));
  return m ? decodeURIComponent(m[1]) : '';
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method !== 'GET') {
    return res.status(405).json({ ok: false, erreur: 'methode non autorisee', version: VERSION });
  }
  var auth = require('../lib/auth').authentifierRequete(secretDe(req), jetonDe(req));
  if (!auth.ok) {
    return res.status(401).json({ ok: false, erreur: 'secret invalide', version: VERSION });
  }
  var token = env('WA_TOKEN');
  var pid = env('WA_PHONE_NUMBER_ID');
  if (!token || !pid) {
    return res.status(500).json({ ok: false, erreur: 'configuration Meta manquante (WA_TOKEN, WA_PHONE_NUMBER_ID)', version: VERSION });
  }
  var version = env('WA_API_VERSION') || 'v26.0';
  var base = 'https://graph.facebook.com/' + version + '/';
  var nomFiltre = paramDe(req, 'nom');

  // 1) identité du numéro d'envoi (pour être sûr de QUI parle Meta)
  var numero = null;
  try {
    var rN = await fetch(base + pid + '?fields=id,display_phone_number,verified_name,quality_rating', {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    if (rN.ok) numero = await rN.json();
  } catch (e) { /* best effort */ }

  // 2) les modèles — source = WABA forcé en param, sinon « me »
  //    (avec un token utilisateur système WhatsApp, /me désigne le WABA)
  var source = paramDe(req, 'waba') || 'me';
  var urlT = base + source + '/message_templates?limit=100' + (nomFiltre ? '&name=' + encodeURIComponent(nomFiltre) : '');
  var rT, corpsT = '';
  try {
    rT = await fetch(urlT, { headers: { 'Authorization': 'Bearer ' + token } });
    corpsT = await rT.text();
  } catch (e) {
    return res.status(200).json({ ok: false, erreur: 'Meta injoignable : ' + String((e && e.message) || e), version: VERSION });
  }
  if (!rT.ok) {
    // repli : si «me» échoue, proposer d'appeler avec le waba explicite
    return res.status(200).json({
      ok: false, erreur: 'Meta ' + rT.status, detail: corpsT.substring(0, 500), version: VERSION,
      indice: source === 'me'
        ? 'GET /me/message_templates a echoue — rappelle avec &waba=<WABA_ID> (visible dans l URL du Gestionnaire WhatsApp : ?wid=...)'
        : 'verifie le WABA_ID'
    });
  }
  var jT = {};
  try { jT = JSON.parse(corpsT) || {}; } catch (e) { jT = {}; }
  var data = Array.isArray(jT.data) ? jT.data : [];
  var modeles = data.map(function (t) {
    return {
      nom: t.name,
      langue: t.language,
      statut: t.status,
      categorie: t.category,
      id: t.id,
      composants: Array.isArray(t.components)
        ? t.components.map(function (c) { return c.type; })
        : []
    };
  });
  return res.status(200).json({
    ok: true, brique: 'C44', version: VERSION,
    numero: numero,
    source: source,
    total: modeles.length,
    modeles: modeles
  });
};
