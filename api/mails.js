// ============================================================================
// Agent SAV U'mob v2 — C5.2 : /api/emails — Email entrant + lecture, UNE route
//
//   POLLING (cron-job.org, ~2 min) : GET /api/emails?secret=...&poll=1
//     -> lit la boite OVH en IMAP (ex3.mail.ovh.net:993), importe dans
//        agent_sav.emails les messages ENTRANTS nouveaux (sens='entrant').
//   LECTURE (plateforme) :
//     GET ?secret&liste=1&limite=50   -> fenetre recente (asc)
//     GET ?secret&email=x@y.fr        -> historique du contact
//
// FIX C5.2-FUS-3 : SUPABASE_URL Vercel contient deja '/rest/v1' -> retire.
// FIX C5.2-FUS-5 : pas de contrainte unique message_id (42P10) -> doublon
// evite par pre-verification GET message_id avant insert.
// FIX C5.2-FUS-6 : (a) reprise uid : DESC met les NULL en premier -> on scanne
// toutes les lignes et ignore les NULL ; (b) PGRST102 (JSON rejete) -> on
// assainit les champs (controles, surrogats isoles) et on retente avec le
// texte tronque ; (c) message_id litteral 'null' -> repli imap-uid-<uid>.
// ============================================================================

var imap = require('../lib/imap');
var mail = require('../lib/mail');

var VERSION = 'C5.3-PJ-19';
var MAX_PAR_RUN = 25;   /* v46: rattrapage plus rapide (25/run) */

function urlSupabase(chemin) {
  var base = (process.env.SUPABASE_URL || '')
    .replace(/\/+$/, '')
    .replace(/\/rest\/v1$/, '');
  return base + '/rest/v1/' + chemin;
}

function teteSupa() {
  return {
    'apikey': process.env.SUPABASE_SERVICE_KEY || '',
    'Authorization': 'Bearer ' + (process.env.SUPABASE_SERVICE_KEY || ''),
    'Content-Type': 'application/json',
    'Accept-Profile': 'agent_sav'
  };
}

async function journaliser(etape, message) {
  try {
    await fetch(urlSupabase('journal'), {
      method: 'POST',
      headers: Object.assign(teteSupa(), { 'Content-Profile': 'agent_sav' }),
      body: JSON.stringify({ etape: etape, texte: String(message || '').slice(0, 300) })  /* v192d : la colonne s'appelle texte (message n'existe pas) */
    });
  } catch (e) {}
}

function lireCorps(req) {
  return new Promise(function (res) {
    var corps = '';
    req.on('data', function (c) { corps += c; });
    req.on('end', function () {
      try { res(corps ? JSON.parse(corps) : {}); } catch (e) { res({}); }
    });
  });
}

function repondre(res, code, corps) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-webhook-secret, x-jeton',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(JSON.stringify(corps));
}

// Un message_id est-il deja en base ? (remplace on_conflict, absent de la table)
async function dejaEnBase(messageId) {
  var r = await fetch(urlSupabase('emails?select=id&message_id=eq.' + encodeURIComponent(messageId)), { headers: teteSupa() });
  if (!r.ok) return false; // en cas de doute on tente l'insert : la PK id protege
  var lignes = await r.json();
  return Array.isArray(lignes) && lignes.length > 0;
}

// Caracteres de controle et surrogats isoles -> certains serveurs rejettent le JSON
function nettoyer(s) {
  return String(s == null ? '' : s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

// V191 : upload d'une pièce jointe dans le bucket public wa-media
// (chemin mails/<message_id>/<n>-<nom>) → URL publique cliquable.
async function uploaderPieces(messageId, pieces) {
  var meta = [];
  var baseSupa = (process.env.SUPABASE_URL || '').replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
  var idChemin = String(messageId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 140);
  pieces = (pieces || []).filter(function (p) { return p && p.b64; });
  for (var i = 0; i < pieces.length; i++) {
    var p = pieces[i];
    /* v191b : image inline cid: minuscule = logo de signature → écartée.
       Une vraie photo (même inline) dépasse ~15 Ko. */
    /* v191d : les images inline cid: nommées image00X.png (convention Outlook
       pour les logos de signature — parfois >200 Ko avec QR) sont écartées.
       Une vraie pièce cliente garde son nom d'origine (IMG_xxxx.jpg, PDF…). */
    if (p.cid && /^image\d{3}\.(png|gif|jpg|jpeg)$/i.test(String(p.nom || ''))) continue;
    var nomF = String((p && p.nom) || ('piece-' + (i + 1))).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || ('piece-' + (i + 1));
    var chemin = 'mails/' + idChemin + '/' + (i + 1) + '-' + nomF;
    try {
      var octets = Buffer.from(p.b64, 'base64');
      var rU = await fetch(baseSupa + '/storage/v1/object/wa-media/' + chemin, {
        method: 'POST',
        headers: {
          'apikey': process.env.SUPABASE_SERVICE_KEY || '',
          'Authorization': 'Bearer ' + (process.env.SUPABASE_SERVICE_KEY || ''),
          'Content-Type': 'application/octet-stream',
          'x-upsert': 'true'
        },
        body: octets
      });
      if (rU.ok) meta.push({ nom: p.nom, type: p.type, url: baseSupa + '/storage/v1/object/public/wa-media/' + chemin });
      else meta.push({ nom: p.nom, type: p.type, url: null, erreur: 'HTTP ' + rU.status });
    } catch (eU) { meta.push({ nom: p.nom, type: p.type, url: null, erreur: String(eU && eU.message || eU).substring(0, 100) }); }
  }
  return meta;
}

// V191c : PURGE — retire des lignes en base les fausses pièces (logos de
// signature image00X.png détectés par la 1re passe). GET ?purge_pj=1
async function purgerFaussesPieces() {
  var resultat = { lignes: 0, purgees: 0, erreurs: 0 };
  try {
    var r = await fetch(urlSupabase('emails?select=id,brut&order=id.desc&limit=300'), { headers: teteSupa() });
    var lignes = r.ok ? await r.json() : [];
    for (var i = 0; i < (lignes || []).length; i++) {
      var l = lignes[i] || {};
      var b = l.brut;
      if (!b || !Array.isArray(b.pieces) || !b.pieces.length) continue;
      resultat.lignes++;
      var restantes = b.pieces.filter(function (p) { return p && !/^image\d{3}\.(png|jpg|jpeg|gif)$/i.test(String(p.nom || '')); });
      if (restantes.length === b.pieces.length) continue;
      var brut2 = Object.assign({}, b, restantes.length ? { pieces: restantes } : {});
      delete brut2.pieces;
      if (!restantes.length) delete brut2.pieces;
      if (restantes.length) brut2.pieces = restantes;
      var rP = await fetch(urlSupabase('emails?id=eq.' + l.id), {
        method: 'PATCH',
        headers: Object.assign({}, teteSupa(), { 'Content-Profile': 'agent_sav' }),
        body: JSON.stringify({ brut: brut2 })
      });
      if (rP.ok) resultat.purgees++; else resultat.erreurs++;
    }
  } catch (e) { resultat.erreurs++; }
  return resultat;
}

// v192b : SONDE — recherche par expéditeur dans un dossier IMAP, lecture
// seule, rien importé ni uploadé. GET ?sonde_pj=1&from=<addr>&dossier=INBOX
async function sonderPieces(user, pass, host, fromFiltre, dossier) {
  var boite = await imap.ouvrirBoite({ host: host, user: user, pass: pass });
  var resultat = { dossier: dossier || 'INBOX', from: fromFiltre || null, uids: [], mails: [], erreurs: 0 };
  try {
    await boite.api.command('SELECT "' + String(dossier || 'INBOX').replace(/(["\\])/g, '\\$1') + '"');
    var rS;
    if (fromFiltre) rS = await boite.api.command('UID SEARCH FROM "' + String(fromFiltre).replace(/(["\\])/g, '\\$1') + '"');
    else rS = await boite.api.command('UID SEARCH ALL');
    var uids = (String(rS).match(/\d+/g) || []).map(Number);
    resultat.uids = uids.length > 30 ? uids.slice(-30) : uids;
    uids = resultat.uids;
    for (var i = uids.length - 1; i >= 0; i--) {
      var uid = uids[i];
      try {
        var brutMsg = await boite.lireMessage(uid);
        if (!brutMsg) { resultat.erreurs++; continue; }
        var m = mail.parseMessage(brutMsg);
        resultat.mails.push({ uid: uid, from: String(m.from_addr || '').slice(0, 50), sujet: String(m.sujet || '').slice(0, 60), date: m.date || null, message_id: m.message_id || null, taille: brutMsg.length, pieces: (m.pieces || []).length, parts: (m.parts_diag || []) });
      } catch (eM) { resultat.erreurs++; }
    }
  } finally { try { await boite.finir(); } catch (e) {} }
  return resultat;
}

// v192b : IMPORT CIBLE — réimporte UN uid précis d'un dossier (cas d'un mail
// sauté par le poll : insert échoué puis curseur avancé). GET ?importer_uid=470
async function importerUid(user, pass, host, uid, dossier) {
  var boite = await imap.ouvrirBoite({ host: host, user: user, pass: pass });
  var resultat = { uid: uid, dossier: dossier || 'INBOX/1. RESPOND', ok: false, erreur: null, taille: 0, insere: false };
  try {
    await boite.api.command('SELECT "' + String(dossier || 'INBOX/1. RESPOND').replace(/(["\\])/g, '\\$1') + '"');
    var brutMsg = await boite.lireMessage(uid);
    if (!brutMsg) { resultat.erreur = 'UID illisible dans ' + dossier; return resultat; }
    resultat.taille = brutMsg.length;
    var m = mail.parseMessage(brutMsg);
    if (!m.message_id) { resultat.erreur = 'message_id illisible'; return resultat; }
    if (await dejaEnBase(m.message_id)) {
      // v192c : REPARATION — le "doublon" peut etre une ligne cassee (adresse mal
      // rattachee -> conversation invisible/detachee). On compare et on PATCH si besoin.
      var rEx = await fetch(urlSupabase('emails?select=id,from_addr,from_nom,sujet,texte,brut&message_id=eq.' + encodeURIComponent(m.message_id)), { headers: teteSupa() });
      if (rEx.ok) {
        var exs = await rEx.json();
        var bonAddr = String(m.from_addr || '').toLowerCase();
        for (var ix = 0; Array.isArray(exs) && ix < exs.length; ix++) {
          var ex = exs[ix];
          if (String(ex.from_addr || '').toLowerCase() !== bonAddr) {
            var corr = { from_addr: m.from_addr, from_nom: nettoyer(m.from_nom) || null, to_addr: user,
              sujet: nettoyer(m.sujet), texte: nettoyer(m.texte) };
            if (Array.isArray(m.pieces) && m.pieces.length) {
              var pm = await uploaderPieces(m.message_id, m.pieces);
              if (pm.length) corr.brut = Object.assign({}, (ex.brut && typeof ex.brut === 'object') ? ex.brut : {}, { pieces: pm });
            }
            var rPat = await fetch(urlSupabase('emails?id=eq.' + ex.id), { method: 'PATCH',
              headers: Object.assign(teteSupa(), { 'Content-Profile': 'agent_sav', 'Prefer': 'return=minimal' }),
              body: JSON.stringify(corr) });
            resultat.ok = rPat.ok; resultat.insere = false; resultat.repare = rPat.ok;
            resultat.avant = ex.from_addr || null; resultat.apres = m.from_addr;
            if (!rPat.ok) { try { resultat.erreur = 'PATCH HTTP ' + rPat.status; } catch (ePat) {} }
            return resultat;
          }
        }
      }
      resultat.ok = true; resultat.insere = false; resultat.erreur = 'deja en base (doublon)'; return resultat;
    }
    var messageId = (m.message_id && m.message_id !== 'null') ? m.message_id : ('imap-uid-' + dossier + '-' + uid + '@agent-sav');
    var d = m.date ? new Date(m.date) : null;
    var recuIso = (d && !isNaN(d.getTime())) ? d.toISOString() : new Date().toISOString();
    var piecesMeta = [];
    if (Array.isArray(m.pieces) && m.pieces.length) piecesMeta = await uploaderPieces(messageId, m.pieces);
    var ligne = {
      message_id: messageId, sens: 'entrant', from_addr: m.from_addr,
      from_nom: nettoyer(m.from_nom) || null, to_addr: user,
      sujet: nettoyer(m.sujet), texte: nettoyer(m.texte),
      brut: Object.assign({ uid_imap: uid, folder: dossier, source: 'imap' }, piecesMeta.length ? { pieces: piecesMeta } : {}),
      recu_a: recuIso, lu: false
    };
    var rIns = await fetch(urlSupabase('emails'), {
      method: 'POST',
      headers: Object.assign({}, teteSupa(), { 'Content-Profile': 'agent_sav', 'Prefer': 'return=minimal' }),
      body: JSON.stringify([ligne])
    });
    if (!rIns.ok) {
      ligne.texte = String(ligne.texte || '').substring(0, 4000);
      ligne.brut = { uid_imap: uid, folder: dossier, source: 'imap' };
      rIns = await fetch(urlSupabase('emails'), {
        method: 'POST',
        headers: Object.assign({}, teteSupa(), { 'Content-Profile': 'agent_sav', 'Prefer': 'return=minimal' }),
        body: JSON.stringify([ligne])
      });
    }
    resultat.ok = rIns.ok;
    resultat.insere = rIns.ok;
    if (!rIns.ok) { var tx = ''; try { tx = await rIns.text(); } catch (e) {} resultat.erreur = 'HTTP ' + rIns.status + ' — ' + tx.substring(0, 200); }
  } finally { try { await boite.finir(); } catch (e) {} }
  return resultat;
}

// V191 : RATTRAPAGE — re-lit IMAP sur les N dernières heures ; pour chaque
// email DÉJÀ en base sans brut.pieces, uploade ses pièces et met la ligne à
// jour (PATCH brut). GET ?poll=1&rattrapage_pj=1&heures=36
async function rattraperPieces(user, pass, host, heures) {
  var boite = await imap.ouvrirBoite({ host: host, user: user, pass: pass });
  var resultat = { examines: 0, avec_pieces: 0, sans_pieces: 0, majs: 0, erreurs: 0, details: [] };
  try {
    var depuis = new Date(Date.now() - (heures || 36) * 3600000);
    var mois = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    var dateImap = depuis.getUTCDate() + '-' + mois[depuis.getUTCMonth()] + '-' + depuis.getUTCFullYear();
    /* v128 : les mails clients vivent dans "INBOX/1. RESPOND" (règle Outlook
       de Nicolas) — même dossier que le poll, sinon le rattrapage ne voyait rien. */
    await boite.api.command('SELECT "INBOX/1. RESPOND"');
    var rS = await boite.api.command('UID SEARCH SINCE ' + dateImap);
    var uids = (String(rS).match(/\d+/g) || []).map(Number);
    for (var i = uids.length - 1; i >= 0 && resultat.examines < 80; i--) {
      var uid = uids[i];
      try {
        var brutMsg = await boite.lireMessage(uid);
        if (!brutMsg) { resultat.erreurs++; continue; }
        var m = mail.parseMessage(brutMsg);
        if (!m.message_id) continue;
        resultat.examines++;
        if (resultat.details.length < 40) resultat.details.push({ from: String(m.from_addr || '').slice(0, 40), sujet: String(m.sujet || '').slice(0, 50), pieces: (m.pieces || []).length, parts: (m.parts_diag || []) });
        if (!Array.isArray(m.pieces) || !m.pieces.length) { resultat.sans_pieces++; continue; }
        var rB = await fetch(urlSupabase('emails?select=id,brut&message_id=eq.' + encodeURIComponent(m.message_id)), { headers: teteSupa() });
        if (!rB.ok) { resultat.erreurs++; continue; }
        var lignes = await rB.json();
        if (!Array.isArray(lignes) || !lignes.length) continue;          // pas encore importé : le poll s'en charge
        var l0 = lignes[0] || {};
        if (l0.brut && Array.isArray(l0.brut.pieces) && l0.brut.pieces.length) continue;  // déjà rattrapé
        var meta = await uploaderPieces(m.message_id, m.pieces);
        var okUrls = meta.filter(function (x) { return x.url; });
        if (!okUrls.length) { resultat.erreurs++; continue; }
        var brut2 = Object.assign({}, (l0.brut && typeof l0.brut === 'object') ? l0.brut : {}, { pieces: okUrls });
        var rP = await fetch(urlSupabase('emails?message_id=eq.' + encodeURIComponent(m.message_id)), {
          method: 'PATCH',
          headers: Object.assign({}, teteSupa(), { 'Content-Profile': 'agent_sav' }),
          body: JSON.stringify({ brut: brut2 })
        });
        resultat.avec_pieces++;
        if (rP.ok) resultat.majs++; else resultat.erreurs++;
        if (resultat.details.length < 30) resultat.details.push({ message_id: String(m.message_id).substring(0, 60), pieces: okUrls.length, patch_ok: rP.ok });
      } catch (e) { resultat.erreurs++; }
    }
  } finally { try { await boite.finir(); } catch (e) {} }
  return resultat;
}

async function poller(user, pass, host) {
  // ---- 1. Point de reprise : dernier uid importe -------------------------
  var colonneUid = true;
  var dernierUid = 0;
  var rMax = await fetch(urlSupabase('emails?select=uid_imap&order=uid_imap.desc.nullslast&limit=5'), { headers: teteSupa() });
  if (rMax.ok) {
    var lignesMax = await rMax.json();
    if (Array.isArray(lignesMax)) {
      for (var k = 0; k < lignesMax.length; k++) {
        var um = lignesMax[k] && lignesMax[k].uid_imap;
        if (um && Number(um) > dernierUid) dernierUid = Number(um); // NULL exclus
      }
    }
  } else {
    colonneUid = false;   // PGRST204 : colonne absente -> repli via brut
    var rBrut = await fetch(urlSupabase('emails?select=brut&order=id.desc&limit=50'), { headers: teteSupa() });
    if (rBrut.ok) {
      var lignesBrut = await rBrut.json();
      (lignesBrut || []).forEach(function (l) {
        var u = l && l.brut && (typeof l.brut === 'object') && l.brut.uid_imap;
        if (u && Number(u) > dernierUid) dernierUid = Number(u);
      });
    }
  }

  // ---- C5.3 : la colonne corps_html existe-t-elle deja ? -------------------
  var colonneHtml = true;
  var rHtml = await fetch(urlSupabase('emails?select=corps_html&limit=1'), { headers: teteSupa() });
  if (!rHtml.ok) colonneHtml = false;   // PGRST204 : colonne absente -> HTML non stocke

  // ---- 2. Lecture boite IMAP --------------------------------------------
  var boite = await imap.ouvrirBoite({ host: host, user: user, pass: pass });
  var resultat = { dernier_uid_avant: dernierUid, uids: [], importes: 0, doublons: 0, ignores: 0, echecs: 0, colonne_uid: colonneUid, colonne_html: colonneHtml, dossiers: [] };
  try {
    // v128 (décision Corentin 18/11) : on n'importe PLUS que le dossier
    // "1. RESPOND" de la boite service.technique@umob.fr — c'est la règle
    // Outlook de Nicolas qui y dépose les mails clients (et uniquement eux :
    // les expéditeurs internes @umob.fr / praxedo / gmail perso restent dans
    // l'INBOX et ne doivent plus polluer la plateforme). La variable
    // d'environnement DOSSIERS_IMAP n'est volontairement PLUS lue.
    var DOSSIERS = ['INBOX/1. RESPOND'];
    for (var di = 0; di < DOSSIERS.length; di++) {
      var dossier = DOSSIERS[di];
      // reprise PAR DOSSIER : max uid_imap des lignes dont brut.folder = dossier
      var dernierUidD = 0;
      try {
        var rF = await fetch(urlSupabase('emails?select=uid_imap,brut&order=uid_imap.desc.nullslast&limit=200'), { headers: teteSupa() });
        if (rF.ok) {
          var lm = await rF.json();
          if (Array.isArray(lm)) lm.forEach(function (l) {
            var fd = (l && l.brut && l.brut.folder) || 'INBOX';
            var u = (l && l.brut && l.brut.uid_imap) || (l && l.uid_imap);
            if (u && fd === dossier && Number(u) > dernierUidD) dernierUidD = Number(u);
          });
        }
      } catch (eF) {}
      await boite.api.command('SELECT "' + dossier.replace(/(["\\])/g, '\\$1') + '"');
      var uids;
      if (dernierUidD === 0) {
        // v47 fallback par dossier : UID SEARCH ALL -> max - MAX_PAR_RUN
        try {
          var rAll = await boite.api.command('UID SEARCH ALL');
          var nums = (String(rAll).match(/\d+/g) || []).map(Number).filter(function (n) { return n > 100; });
          var maxUid = nums.length ? Math.max.apply(null, nums) : 0;
          if (maxUid > 0) dernierUidD = Math.max(0, maxUid - MAX_PAR_RUN);
        } catch (eS) {}
      }
      uids = await boite.chercherNouveaux(dernierUidD, MAX_PAR_RUN);
      resultat.dossiers.push({ dossier: dossier, dernier_uid: dernierUidD, uids: uids });
      resultat.uids = resultat.uids.concat(uids);

    for (var i = 0; i < uids.length; i++) {
      var uid = uids[i];
      try {
        var brutMsg = await boite.lireMessage(uid);
        if (!brutMsg) { resultat.echecs++; continue; }
        var m = mail.parseMessage(brutMsg);

        // Nos propres envois (SMTP sortant) ne sont pas des demandes clients
        if ((m.from_addr || '').toLowerCase() === String(user).toLowerCase()) { resultat.ignores++; continue; }

        var messageId = (m.message_id && m.message_id !== 'null') ? m.message_id : ('imap-uid-' + dossier + '-' + uid + '@agent-sav');
        if (await dejaEnBase(messageId)) { resultat.doublons++; continue; }

        var d = m.date ? new Date(m.date) : null;
        var recuIso = (d && !isNaN(d.getTime())) ? d.toISOString() : new Date().toISOString();

        // V191 : pièces jointes du mail entrant → upload + métadonnées dans brut
        var piecesMeta = [];
        if (Array.isArray(m.pieces) && m.pieces.length) {
          piecesMeta = await uploaderPieces(messageId, m.pieces);
        }

        var ligne = {
          message_id: messageId,
          sens: 'entrant',
          from_addr: m.from_addr,
          from_nom: nettoyer(m.from_nom) || null,
          to_addr: user,
          sujet: nettoyer(m.sujet),
          texte: nettoyer(m.texte),
          brut: Object.assign({ uid_imap: uid, folder: dossier, source: 'imap' }, piecesMeta.length ? { pieces: piecesMeta } : {}),
          recu_a: recuIso,
          lu: false
        };
        if (colonneUid) ligne.uid_imap = uid;
        if (colonneHtml && m.html) ligne.corps_html = m.html;

        var rIns = await fetch(urlSupabase('emails'), {
          method: 'POST',
          headers: Object.assign(teteSupa(), { 'Content-Profile': 'agent_sav', 'Prefer': 'return=minimal' }),
          body: JSON.stringify([ligne])
        });
        if (!rIns.ok) {
          // Repli : corps potentiellement volumineux/indigeste -> texte tronque
          ligne.texte = String(ligne.texte || '').substring(0, 4000);
          ligne.brut = { uid_imap: uid, source: 'imap' };
          try {
            rIns = await fetch(urlSupabase('emails'), {
              method: 'POST',
              headers: Object.assign(teteSupa(), { 'Content-Profile': 'agent_sav', 'Prefer': 'return=minimal' }),
              body: JSON.stringify([ligne])
            });
          } catch (eRe) { resultat.echecs++; continue; }
        }
        // C5.3 : deuxi eme repli — le HTML volumineux peut etre le coupable
        if (!rIns.ok && ligne.corps_html) {
          delete ligne.corps_html;
          try {
            rIns = await fetch(urlSupabase('emails'), {
              method: 'POST',
              headers: Object.assign(teteSupa(), { 'Content-Profile': 'agent_sav', 'Prefer': 'return=minimal' }),
              body: JSON.stringify([ligne])
            });
          } catch (eRe2) { resultat.echecs++; continue; }
        }
        if (rIns.ok) resultat.importes++;
        else {
          resultat.echecs++;
          if (!resultat.erreur_insert) {
            try { resultat.erreur_insert = (await rIns.text()).substring(0, 300); } catch (e) {}
          }
        }
      } catch (eUn) { resultat.echecs++; }
    }
    }
  } finally {
    try { await boite.finir(); } catch (e) {}
  }

  await journaliser('email_inbox', 'poll IMAP ok : ' + resultat.importes + ' importes, ' + resultat.doublons + ' doublons, ' + resultat.ignores + ' ignores, ' + resultat.echecs + ' echecs (dernier uid ' + dernierUid + ')');
  return resultat;
}

// ----------------------------------------------------------------------------
// LECTURE (ex /api/email-messages)
// ----------------------------------------------------------------------------
async function lireEmails(u) {
  var limite = Math.min(parseInt(u.searchParams.get('limite') || '50', 10) || 50, 1000);  /* C26-MAIL-HIST : cap 500 -> 1000 (max lignes Supabase) */
  var email = (u.searchParams.get('email') || '').trim();
  var midF = (u.searchParams.get('message_id') || '').trim();  /* v192c : filtre par message_id */

  var selBase = 'message_id,sens,from_addr,from_nom,to_addr,sujet,texte,recu_a,lu,brut->pieces'
    + (u.searchParams.get('brut') ? ',brut' : '');  /* C27-DEBUG : &brut=1 pour inspecter le brut */
  function cheminAvec(sel) {
    if (midF) {
      return 'emails?select=' + sel + '&message_id=eq.' + encodeURIComponent(midF) + '&order=id.asc&limit=' + limite;
    }
    if (email) {
      return 'emails?select=' + sel
        + '&or=(from_addr.eq.' + encodeURIComponent(email) + ',to_addr.eq.' + encodeURIComponent(email) + ')'
        + '&order=id.asc&limit=' + limite;
    }
    return 'emails?select=' + sel + '&order=id.desc&limit=' + limite;
  }

  // C5.3 : corps_html en premier ; si la colonne manque (PGRST204) -> sans.
  // v112 (Disk IO) : corps_html UNIQUEMENT pour le fil d'une conversation
  // (?email=…) — jamais dans la liste globale, sinon chaque appel lit le corps
  // HTML complet de toutes les lignes (gros volumes TOAST = budget Disk IO).
  var sel = email ? selBase + ',corps_html' : selBase;
  var r = await fetch(urlSupabase(cheminAvec(sel)), { headers: teteSupa() });
  if (!r.ok && email) {
    r = await fetch(urlSupabase(cheminAvec(selBase)), { headers: teteSupa() });
  }
  if (!r.ok) return { code: 502, corps: { ok: false, erreur: 'Supabase ' + r.status } };

  var messages = await r.json();
  if (!email && Array.isArray(messages)) messages = messages.reverse(); // liste -> plus recents en bas

  return {
    code: 200,
    corps: {
      ok: true, brique: 'C5.2', version: VERSION,
      email: email || null,
      total: Array.isArray(messages) ? messages.length : 0,
      messages: Array.isArray(messages) ? messages : []
    }
  };
}

// ----------------------------------------------------------------------------
// MODE DEBUG TEMPORAIRE C5.3b : ?debugraw=<uid> -> MIME brut + inventaire parties
// (a retirer apres diagnostic)
// ----------------------------------------------------------------------------
async function debugRaw(uid, user, pass, host, opts) {
  var boite = await imap.ouvrirBoite({ host: host, user: user, pass: pass });
  var brut = '';
  try { brut = await boite.lireMessage(uid); } finally { try { await boite.finir(); } catch (e) {} }
  var parties = [];
  var boundaries = [];
  var re = /boundary="?([^";\r\n]+)"?/gi, mB;
  while ((mB = re.exec(brut)) !== null) if (boundaries.indexOf(mB[1]) === -1) boundaries.push(mB[1]);
  boundaries.forEach(function (b) {
    var morceaux = brut.split('--' + b);
    for (var i = 1; i < morceaux.length; i++) {
      var p = morceaux[i].replace(/^\r?\n/, '');
      if (!p || p.indexOf('--') === 0) continue;
      var finTete = p.indexOf('\r\n\r\n') !== -1 ? p.indexOf('\r\n\r\n') : p.indexOf('\n\n');
      var ptetes = p.slice(0, finTete).replace(/\r?\n[ \t]+/g, ' ');
      var pcorps = p.slice(finTete + (p.indexOf('\r\n\r\n') !== -1 ? 4 : 2));
      parties.push({
        boundary: b,
        tete: ptetes.substring(0, 400),
        taille_corps: pcorps.length,
        debut_corps: pcorps.substring(0, 60)
      });
    }
  });
  // Validation en prod : le parseur doit inliner les cid: (C5.3b)
  var pm = mail.parseMessage(brut);
  var hParse = pm.html || '';
  var parse = {
    sujet: pm.sujet,
    html_len: hParse.length,
    cid_residuels: (hParse.match(/cid:/g) || []).length,
    data_uris: (hParse.match(/data:image/g) || []).length
  };
  // maj=1 : met a jour corps_html de l'email DEJA en base (les imports passes
  // ne sont jamais re-parses -> cette option repare un email existant)
  var maj = null;
  if (opts && opts.maj && parse.data_uris > 0 && pm.message_id) {
    try {
      var rMaj = await fetch(urlSupabase('emails?message_id=eq.' + encodeURIComponent(pm.message_id)), {
        method: 'PATCH',
        headers: Object.assign({}, teteSupa(), { 'Content-Profile': 'agent_sav' }),
        body: JSON.stringify({ corps_html: hParse })
      });
      maj = { status: rMaj.status, ok: rMaj.ok, message_id: pm.message_id };
    } catch (eMaj) { maj = { ok: false, erreur: String(eMaj && eMaj.message || eMaj).substring(0, 200) }; }
  }
  // C5-ENV-3 FIX : la réponse non-maj doit TOUJOURS ramener le MIME brut
  return { uid: uid, taille: brut.length, boundaries: boundaries, parties: parties, parse: parse, maj: maj, brut: brut };
}

// ----------------------------------------------------------------------------
// Handler unique
// ----------------------------------------------------------------------------
module.exports = async function (req, res) {
  if (req.method === 'OPTIONS') return repondre(res, 204, {});

  try {
    var u = new URL(req.url, 'http://localhost');
    var corps = req.method === 'POST' ? await lireCorps(req) : {};
    var secretFourni = req.headers['x-webhook-secret'] || u.searchParams.get('secret') || corps.secret || '';
    var jetonFourni = req.headers['x-jeton'] || u.searchParams.get('jeton') || corps.jeton || '';
    var authE = require('../lib/auth');
    if (!authE.authentifierRequete(secretFourni, jetonFourni).ok) {
      return repondre(res, 401, { ok: false, erreur: 'secret invalide' });
    }

    // ---- C8-IMP-1 : POST {importer:[…]} → import des emails historiques
    // respond.io (pré-vérification message_id — pas de contrainte unique
    // en base ; max 200 par appel ; upsert non requis : insert sans doublon)
    if (Array.isArray(corps.importer)) {
      if (!corps.importer.length) return repondre(res, 400, { ok: false, erreur: 'importer vide' });
      if (corps.importer.length > 200) return repondre(res, 400, { ok: false, erreur: 'trop d emails (max 200 par appel)' });
      if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
        return repondre(res, 500, { ok: false, erreur: 'config Supabase absente' });
      }
      var ecrits = 0, ignores = 0, erreurs = [];
      for (var iImp = 0; iImp < corps.importer.length; iImp++) {
        var em = corps.importer[iImp];
        if (!em || typeof em !== 'object' || !em.message_id) { continue; }
        var mid = String(em.message_id);
        try {
          var deja = await fetch(urlSupabase('emails?select=id&message_id=eq.' + encodeURIComponent(mid)), { headers: teteSupa() });
          if (deja.ok) {
            var dj = ''; try { dj = await deja.text(); } catch (e) { dj = ''; }
            if (dj && JSON.parse(dj).length) {
              // C8-IMP-2 : le message existe déjà → PATCH (from_nom, sujet,
              // texte, brut) au lieu d'ignorer : migration du VRAI expéditeur
              // (le 1er import ne stockait pas l'userId de l'expéditeur).
              var rPatch = await fetch(urlSupabase('emails?message_id=eq.' + encodeURIComponent(mid)), {
                method: 'PATCH',
                headers: Object.assign({}, teteSupa(), { 'Content-Profile': 'agent_sav' }),
                body: JSON.stringify({
                  from_nom: (em.from_nom == null) ? null : String(em.from_nom).substring(0, 300),
                  sujet: String(em.sujet || '').substring(0, 500),
                  texte: String(em.texte || '').substring(0, 100000),
                  brut: (em.brut && typeof em.brut === 'object') ? em.brut : { source: 'respond.io' }
                })
              });
              if (rPatch.ok) ecrits++;
              else erreurs.push(mid + ':patch' + rPatch.status);
              continue;
            }
          }
          var ligne = {
            message_id: mid,
            sens: em.sens === 'sortant' ? 'sortant' : 'entrant',
            from_addr: String(em.from_addr || ''),
            to_addr: String(em.to_addr || ''),
            sujet: String(em.sujet || '').substring(0, 500),
            texte: String(em.texte || '').substring(0, 100000),
            brut: (em.brut && typeof em.brut === 'object') ? em.brut : { source: 'respond.io' },
            recu_a: em.recu_a || new Date().toISOString(),
            lu: em.lu === true
          };
          var rIns2 = await fetch(urlSupabase('emails'), {
            method: 'POST',
            headers: Object.assign({}, teteSupa(), { 'Content-Profile': 'agent_sav', 'Prefer': 'return=minimal' }),
            body: JSON.stringify(ligne)
          });
          if (rIns2.ok) ecrits++;
          else erreurs.push(mid + ':' + rIns2.status);
        } catch (eImp) { erreurs.push(mid + ':' + String(eImp && eImp.message || eImp).substring(0, 100)); }
      }
      return repondre(res, 200, {
        ok: true, brique: 'C8-IMP', mode: 'import',
        recus: corps.importer.length, ecrits: ecrits, ignores: ignores, erreurs: erreurs.slice(0, 10)
      });
    }

    // ---- MODE DEBUG : lister les dossiers IMAP (verification folder envoyes)
    if (u.searchParams.get('dossiers') === '1') {
      var hL = process.env.SMTP_HOST, uL = process.env.SMTP_USER, pL = process.env.SMTP_PASS;
      if (!hL || !uL || !pL) return repondre(res, 500, { ok: false, erreur: 'config SMTP absente' });
      try {
        var imapL = require('../lib/imap');
        var boiteL = await imapL.ouvrirBoite({ host: hL, user: uL, pass: pL });
        var listeL = null;
        try { listeL = await boiteL.api.command('LIST "" "*"'); } finally { try { if (boiteL.api.detruire) boiteL.api.detruire(); } catch (eL) {} }
        return repondre(res, 200, { ok: true, user: uL, list: listeL });
      } catch (eLst) { return repondre(res, 502, { ok: false, erreur: String(eLst && eLst.message || eLst).substring(0, 300) }); }
    }

    // ---- MODE DEBUG v55 : scanner TOUS les dossiers, chercher les messages récents (SINCE)
    if (u.searchParams.get('scanall') === '1') {
      var hA = process.env.SMTP_HOST, uA = process.env.SMTP_USER, pA = process.env.SMTP_PASS;
      if (!hA || !uA || !pA) return repondre(res, 500, { ok: false, erreur: 'config SMTP absente' });
      var since = u.searchParams.get('since') || '16-Nov-2026';
      try {
        var imapA = require('../lib/imap');
        var boiteA = await imapA.ouvrirBoite({ host: hA, user: uA, pass: pA });
        var outA = { ok: true, user: uA, since: since, dossiers: [] };
        try {
          var rList = await boiteA.api.command('LIST "" "*"');
          var nomsA = [];
          rList.split(/\r?\n/).forEach(function (l) {
            if (l.indexOf('* LIST') !== 0) return;
            var lit = /<LIT>([^<]*)<\/LIT>/.exec(l);
            var cites = l.match(/"[^"]*"/g) || [];
            var nom = lit ? lit[1] : (cites[cites.length - 1] || '').replace(/^"|"$/g, '');
            if (nom) nomsA.push(nom);
          });
          var prefix = u.searchParams.get('prefix') || '';
          if (prefix) nomsA = nomsA.filter(function (n) { return n === prefix.replace(/\/$/, '') || n.indexOf(prefix) === 0; });
          for (var iA = 0; iA < nomsA.length && iA < 60; iA++) {
            var nd = '"' + nomsA[iA].replace(/(["\\])/g, '\\$1') + '"';
            try {
              await boiteA.api.command('SELECT ' + nd);
              var rS = await boiteA.api.command('UID SEARCH SINCE ' + since);
              var uidsA = (rS.match(/\d+/g) || []).map(Number).filter(function (n) { return n > 100; });
              if (uidsA.length) outA.dossiers.push({ dossier: nomsA[iA], nb: uidsA.length, max: Math.max.apply(null, uidsA) });
            } catch (eA) {}
          }
          await boiteA.api.command('SELECT INBOX');
        } finally { try { if (boiteA.api.detruire) boiteA.api.detruire(); } catch (eA2) {} }
        return repondre(res, 200, outA);
      } catch (eAt) { return repondre(res, 502, { ok: false, erreur: String(eAt && eAt.message || eAt).substring(0, 300) }); }
    }

    // ---- MODE DEBUG v53 : STATUS d'un dossier quelconque + UID SEARCH ALL
    if (u.searchParams.get('folderstatus')) {
      var hF = process.env.SMTP_HOST, uF = process.env.SMTP_USER, pF = process.env.SMTP_PASS;
      if (!hF || !uF || !pF) return repondre(res, 500, { ok: false, erreur: 'config SMTP absente' });
      try {
        var imapF = require('../lib/imap');
        var boiteF = await imapF.ouvrirBoite({ host: hF, user: uF, pass: pF });
        var dossier = decodeURIComponent(u.searchParams.get('folderstatus'));
        var nomDossier = '"' + dossier.replace(/(["\\])/g, '\\$1') + '"';
        var outF = { ok: true, user: uF, dossier: dossier };
        try {
          outF.status = await boiteF.api.command('STATUS ' + nomDossier + ' (MESSAGES UIDNEXT UNSEEN)');
          await boiteF.api.command('SELECT ' + nomDossier);
          outF.searchAll = await boiteF.api.command('UID SEARCH ALL');
        } finally { try { if (boiteF.api.detruire) boiteF.api.detruire(); } catch (eF2) {} }
        return repondre(res, 200, outF);
      } catch (eFt) { return repondre(res, 502, { ok: false, erreur: String(eFt && eFt.message || eFt).substring(0, 300) }); }
    }

    // ---- MODE DEBUG v50 : STATUS INBOX (MESSAGES / UIDNEXT / UNSEEN) + UID SEARCH ALL
    if (u.searchParams.get('inboxstatus') === '1') {
      var hS = process.env.SMTP_HOST, uS = process.env.SMTP_USER, pS = process.env.SMTP_PASS;
      if (!hS || !uS || !pS) return repondre(res, 500, { ok: false, erreur: 'config SMTP absente' });
      try {
        var imapS = require('../lib/imap');
        var boiteS = await imapS.ouvrirBoite({ host: hS, user: uS, pass: pS });
        var outS = { ok: true, user: uS };
        try {
          outS.status = await boiteS.api.command('STATUS INBOX (MESSAGES UIDNEXT UIDVALIDITY UNSEEN)');
          outS.searchAll = await boiteS.api.command('UID SEARCH ALL');
          outS.searchLast = await boiteS.api.command('UID SEARCH UID 199982:*');
          outS.searchRecent = await boiteS.api.command('UID SEARCH UID 199900:*');
        } finally { try { if (boiteS.api.detruire) boiteS.api.detruire(); } catch (eS2) {} }
        return repondre(res, 200, outS);
      } catch (eSt) { return repondre(res, 502, { ok: false, erreur: String(eSt && eSt.message || eSt).substring(0, 300) }); }
    }

    // ---- MODE DEBUG C5-ENV-3 : essayer des variantes d'APPEND ------------
    if (u.searchParams.get('debugappend') === '1') {
      var hA = process.env.SMTP_HOST, uA = process.env.SMTP_USER, pA = process.env.SMTP_PASS;
      if (!hA || !uA || !pA) return repondre(res, 500, { ok: false, erreur: 'config SMTP absente' });
      var imapA = require('../lib/imap');
      var msgMini = 'From: test@umob.fr\r\nTo: test@umob.fr\r\nSubject: Test append\r\n\r\nCorps minimal.\r\n';
      var variantes = [
        { nom: 'Sent Items + flags \\Seen', dossier: 'Sent Items', flags: '(\\Seen)' },
        { nom: 'Sent Items sans flags', dossier: 'Sent Items', flags: '' },
        { nom: 'INBOX + flags (controle)', dossier: 'INBOX', flags: '(\\Seen)' },
        { nom: 'Sent Items + flags + date', dossier: 'Sent Items', flags: '(\\Seen) "02-Nov-2026 15:00:00 +0100"' }
      ];
      var resultats = [];
      for (var iv = 0; iv < variantes.length; iv++) {
        var va = variantes[iv];
        var uneLigne = { nom: va.nom, reponse: null };
        try {
          var boiteA = await imapA.ouvrirBoite({ host: hA, user: uA, pass: pA });
          try {
            var tag = 'A9' + iv;
            var nA = Buffer.byteLength(msgMini, 'utf8');
            boiteA.api.ecrireBrut(tag + ' APPEND "' + va.dossier + '" ' + (va.flags ? va.flags + ' ' : '') + '{' + nA + '}\r\n');
            await boiteA.api.attendreContinuation(3000);
            boiteA.api.ecrireBrut(msgMini);
            var rA = await boiteA.api.command('NOOP');
            var mA = new RegExp(tag + ' (OK|NO|BAD)[^\r\n]*').exec(rA);
            uneLigne.reponse = mA ? mA[0] : ('pas de reponse taggee : ' + rA.substring(0, 150));
          } catch (eV) { uneLigne.reponse = 'ERREUR : ' + String((eV && eV.message) || eV).substring(0, 200); }
          finally { try { if (boiteA.api.detruire) boiteA.api.detruire(); } catch (eD2) {} }
        } catch (eBx) { uneLigne.reponse = 'CONNEXION : ' + String((eBx && eBx.message) || eBx).substring(0, 150); }
        resultats.push(uneLigne);
      }
      return repondre(res, 200, { ok: true, variantes: resultats });
    }

    // ---- MODE DEBUG : test APPEND isole (iterations rapides sans envoi SMTP)
    if (u.searchParams.get('appendtest') === '1') {
      var hA = process.env.SMTP_HOST, uA = process.env.SMTP_USER, pA = process.env.SMTP_PASS;
      if (!hA || !uA || !pA) return repondre(res, 500, { ok: false, erreur: 'config SMTP absente' });
      try {
        var imapA = require('../lib/imap');
        var boiteA = await imapA.ouvrirBoite({ host: hA, user: uA, pass: pA });
        var variantes = [];
        var dossierA = u.searchParams.get('folder') || 'Sent Items';
        var msgA = 'From: <test@umob.fr>\r\nSubject: test append\r\n\r\ncorps test\r\n';
        var nA = Buffer.byteLength(msgA, 'utf8');
        try {
          // variante 1 : avec drapeaux (\Seen) ; variante 2 : sans drapeaux
          var cmd1 = 'B901 APPEND "' + dossierA.replace(/(["\\])/g, '\\$1') + '" (\\Seen) {' + nA + '}';
          var cmd2 = 'B902 APPEND "' + dossierA.replace(/(["\\])/g, '\\$1') + '" {' + nA + '}';
          var essais = [cmd1, cmd2];
          for (var iA = 0; iA < essais.length; iA++) {
            var cmd = essais[iA];
            boiteA.api.ecrireBrut(cmd + '\r\n');
            try {
              await boiteA.api.attendreContinuation(3000);
              boiteA.api.ecrireBrut(msgA);
              var rA = await boiteA.api.command('NOOP');
              variantes.push({ cmd: cmd.substring(0, 60), ok: rA.indexOf(cmd.slice(0, 4) + ' OK') !== -1, reponse: rA.substring(0, 250) });
            } catch (eEss) {
              variantes.push({ cmd: cmd.substring(0, 60), ok: false, erreur: String((eEss && eEss.message) || eEss).substring(0, 200), accu: boiteA.api.accu ? boiteA.api.accu() : '' });
            }
          }
        } finally { try { if (boiteA.api.detruire) boiteA.api.detruire(); } catch (eF) {} }
        return repondre(res, 200, { ok: true, dossier: dossierA, variantes: variantes });
      } catch (eAp) { return repondre(res, 502, { ok: false, erreur: String(eAp && eAp.message || eAp).substring(0, 300) }); }
    }

    // ---- MODE DEBUG TEMPORAIRE C5.3b (a retirer) ---------------------------
    var uidDebug = u.searchParams.get('debugraw');
    if (uidDebug) {
      var hD = process.env.SMTP_HOST, uD = process.env.SMTP_USER, pD = process.env.SMTP_PASS;
      if (!hD || !uD || !pD) return repondre(res, 500, { ok: false, erreur: 'config SMTP absente' });
      try { return repondre(res, 200, await debugRaw(uidDebug, uD, pD, hD, { maj: u.searchParams.get('maj') === '1' })); }
      catch (eD) { return repondre(res, 502, { ok: false, erreur: String(eD && eD.message || eD).substring(0, 300) }); }
    }

    if (u.searchParams.get('purge_pj') === '1') {
      var purge = await purgerFaussesPieces();
      return repondre(res, 200, Object.assign({ ok: true, brique: 'C5.2', mode: 'purge_pj', version: VERSION }, purge));
    }

    if (u.searchParams.get('sonde_pj') === '1') {
      var hostS = process.env.SMTP_HOST, userS = process.env.SMTP_USER, passS = process.env.SMTP_PASS;
      if (!hostS || !userS || !passS) return repondre(res, 500, { ok: false, erreur: 'config SMTP absente' });
      try { return repondre(res, 200, Object.assign({ ok: true, brique: 'C5.2', mode: 'sonde_pj', version: VERSION }, await sonderPieces(userS, passS, hostS, u.searchParams.get('from'), u.searchParams.get('dossier') || 'INBOX'))); }
      catch (eS) { return repondre(res, 502, { ok: false, erreur: String(eS && eS.message || eS).substring(0, 300) }); }
    }

    if (u.searchParams.get('importer_uid')) {
      var hostI = process.env.SMTP_HOST, userI = process.env.SMTP_USER, passI = process.env.SMTP_PASS;
      if (!hostI || !userI || !passI || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return repondre(res, 500, { ok: false, erreur: 'config SMTP/Supabase absente' });
      try { return repondre(res, 200, Object.assign({ ok: true, brique: 'C5.2', mode: 'importer_uid', version: VERSION }, await importerUid(userI, passI, hostI, parseInt(u.searchParams.get('importer_uid'), 10), u.searchParams.get('dossier') || 'INBOX/1. RESPOND'))); }
      catch (eI) { return repondre(res, 502, { ok: false, erreur: String(eI && eI.message || eI).substring(0, 300) }); }
    }

    // ---- v192c : MODE VERIF EMAIL — compare les filtres Supabase (debug or= vs eq=)
    if (u.searchParams.get('verif_email') === '1') {
      var emV = (u.searchParams.get('email') || '').trim();
      if (!emV) return repondre(res, 400, { ok: false, erreur: 'email requis' });
      var selV = 'select=id,message_id,from_addr,to_addr,sujet,recu_a';
      var qFrom = 'emails?' + selV + '&from_addr=eq.' + encodeURIComponent(emV) + '&order=id.asc&limit=1000';
      var qTo = 'emails?' + selV + '&to_addr=eq.' + encodeURIComponent(emV) + '&order=id.asc&limit=1000';
      var qOr = 'emails?' + selV + '&or=(from_addr.eq.' + encodeURIComponent(emV) + ',to_addr.eq.' + encodeURIComponent(emV) + ')&order=id.asc&limit=1000';
      var rFm = await fetch(urlSupabase(qFrom), { headers: teteSupa() });
      var rTo = await fetch(urlSupabase(qTo), { headers: teteSupa() });
      var rOr = await fetch(urlSupabase(qOr), { headers: teteSupa() });
      var lFm = rFm.ok ? await rFm.json() : [];
      var lTo = rTo.ok ? await rTo.json() : [];
      var lOr = rOr.ok ? await rOr.json() : [];
      return repondre(res, 200, { ok: true, version: VERSION, mode: 'verif_email', email: emV,
        n_from: lFm.length, n_to: lTo.length, n_or: lOr.length,
        ids_from: (lFm || []).map(function (x) { return x.id; }).slice(-15),
        ids_or: (lOr || []).map(function (x) { return x.id; }).slice(-15),
        codes_from_dernier: (lFm && lFm.length) ? Array.from(String(lFm[lFm.length - 1].from_addr || '')).map(function (c) { return c.charCodeAt(0); }) : null,
        dernier_from: (lFm && lFm.length) ? { id: lFm[lFm.length - 1].id, sujet: String(lFm[lFm.length - 1].sujet || '').slice(0, 50), recu_a: lFm[lFm.length - 1].recu_a } : null
      });
    }

    // ---- v192c : MODE JOURNAL — dernières entrées de agent_sav.journal (preuves de poll)
    if (u.searchParams.get('journal') === '1') {
      var nJ = parseInt(u.searchParams.get('limite') || '40', 10) || 40;
      var etapeF = (u.searchParams.get('etape') || '').trim();
      var reqJ = 'journal?select=*&order=id.desc&limit=' + Math.min(nJ, 100) + (etapeF ? '&etape=eq.' + encodeURIComponent(etapeF) : '');
      var rJ = await fetch(urlSupabase(reqJ), { headers: teteSupa() });
      var lJ = rJ.ok ? await rJ.json() : [];
      if (!rJ.ok) return repondre(res, 502, { ok: false, erreur: 'journal ' + rJ.status });
      var polls = (lJ || []).filter(function (x) { return String(x.etape || '') === 'email_inbox'; });
      return repondre(res, 200, { ok: true, version: VERSION, mode: 'journal', nb: (lJ || []).length,
        nb_polls_30: polls.length,
        polls: polls.slice(0, 12).map(function (x) { return { quand: x.cree_a || x.cree_le || x.date || x.created_at || x.ts || x.id, msg: String(x.message || '').slice(0, 120) }; }),
        colonnes: (lJ && lJ[0]) ? Object.keys(lJ[0]) : [],
        brutes: (lJ || []).slice(0, 8)
      });
    }

    var veutPoll = u.searchParams.get('poll') === '1' || corps.poll === 1 || corps.poll === '1';

    // ---- MODE POLLING IMAP -------------------------------------------------
    if (veutPoll) {
      var host = process.env.SMTP_HOST, user = process.env.SMTP_USER, pass = process.env.SMTP_PASS;
      if (!host || !user || !pass || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
        return repondre(res, 500, { ok: false, erreur: 'config incomplete (SMTP_HOST/SMTP_USER/SMTP_PASS ou Supabase absents)' });
      }
      try {
        var resultat = await poller(user, pass, host);
        var ratt = null;
        if (u.searchParams.get('rattrapage_pj') === '1') {
          ratt = await rattraperPieces(user, pass, host, parseInt(u.searchParams.get('heures') || '36', 10) || 36);
        }
        return repondre(res, 200, Object.assign({ ok: true, brique: 'C5.2', mode: 'poll', version: VERSION, rattrapage: ratt }, resultat));
      } catch (err) {
        await journaliser('email_inbox', 'ERREUR : ' + String(err && err.message || err).substring(0, 400));
        return repondre(res, 502, { ok: false, brique: 'C5.2', mode: 'poll', erreur: String(err && err.message || err).substring(0, 400) });
      }
    }

    // ---- MODE LECTURE ------------------------------------------------------
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
      return repondre(res, 500, { ok: false, erreur: 'config Supabase absente' });
    }
    var lecture = await lireEmails(u);
    if (lecture.code !== 200) lecture.corps.version = VERSION;
    return repondre(res, lecture.code, lecture.corps);
  } catch (err) {
    return repondre(res, 500, { ok: false, erreur: String(err && err.message || err).substring(0, 300) });
  }
};
