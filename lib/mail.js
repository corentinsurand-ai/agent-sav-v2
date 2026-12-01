// ============================================================================
// Agent SAV U'mob v2 — C5.2 : lib/mail.js — parseur MIME minimal zéro dépendance
//
// RÔLE : transformer un message RFC822 brut (littéral IMAP) en champs métier
// {from_addr, from_nom, sujet, texte, message_id, date}. Gère : en-têtes
// repliés, encoded-words (=?UTF-8?B/Q?...?=), base64 (décodeur MAISON utf8,
// aucun atob/Buffer requis — marche partout), quoted-printable, multipart
// (text/plain prioritaire, repli html détagé).
//
// FIX CHARSET 02/11 : les corps en Windows-1252 / ISO-8859-1 (Outlook & co)
// étaient décodés comme de l'UTF-8 → mojibake (« ࠶os scooters »). Désormais
// le charset déclaré dans Content-Type est HONORÉ pour le corps ET pour les
// encoded-words des en-têtes (=?windows-1252?Q?...?=). Absent → UTF-8.
// ============================================================================

// Octets 0x80-0x9F : spécifiques à Windows-1252 (ISO-8859-1 = contrôles)
var CP1252_HAUT = {
  0x80: '\u20AC', 0x82: '\u201A', 0x83: '\u0192', 0x84: '\u201E', 0x85: '\u2026',
  0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02C6', 0x89: '\u2030', 0x8A: '\u0160',
  0x8B: '\u2039', 0x8C: '\u0152', 0x8E: '\u017D', 0x91: '\u2018', 0x92: '\u2019',
  0x93: '\u201C', 0x94: '\u201D', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02DC', 0x99: '\u2122', 0x9A: '\u0161', 0x9B: '\u203A', 0x9C: '\u0153',
  0x9E: '\u017E', 0x9F: '\u0178'
};

// Convertit une « chaîne d'octets » (chars 0x00-0xFF) selon un charset mono-octet
function octetsVers1252(s) {
  var res = '';
  for (var i = 0; i < s.length; i++) {
    var b = s.charCodeAt(i) & 0xFF;
    if (b >= 0x80 && b <= 0x9F && CP1252_HAUT[b] !== undefined) res += CP1252_HAUT[b];
    else res += String.fromCharCode(b);
  }
  return res;
}

// Les octets (un code par char <= 0xFF) : UTF-8 → on le redécode.
function utf8DeOctets(s) {
  var octets = [];
  for (var i = 0; i < s.length; i++) octets.push(s.charCodeAt(i) & 0xFF);
  var bytes = new Uint8Array(octets), res = '', j = 0;
  while (j < bytes.length) {
    var b = bytes[j];
    if (b < 0x80) { res += String.fromCharCode(b); j += 1; }
    else if (b < 0xE0) { res += String.fromCharCode(((b & 0x1F) << 6) | (bytes[j + 1] & 0x3F)); j += 2; }
    else if (b < 0xF0) { res += String.fromCharCode(((b & 0x0F) << 12) | ((bytes[j + 1] & 0x3F) << 6) | (bytes[j + 2] & 0x3F)); j += 3; }
    else {
      var cp = ((b & 0x07) << 18) | ((bytes[j + 1] & 0x3F) << 12) | ((bytes[j + 2] & 0x3F) << 6) | (bytes[j + 3] & 0x3F);
      cp -= 0x10000;
      res += String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF)); j += 4;
    }
  }
  return res;
}

function estMonoOctet(cs) {
  return /1252|8859-1|8859-15|latin-?1|ascii/i.test(String(cs || ''));
}

// Décode une chaîne d'octets selon le charset déclaré (absent → UTF-8)
function decoderOctets(octetsStr, cs) {
  return estMonoOctet(cs) ? octetsVers1252(octetsStr) : utf8DeOctets(octetsStr);
}

// base64 → « chaîne d'octets » (chars 0x00-0xFF), sans interprétation charset
function octetsB64(s) {
  var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  s = String(s).replace(/[^A-Za-z0-9+/=]/g, '').replace(/=+$/, '');
  var out = [], n = 0, bits = 0, i;
  for (i = 0; i < s.length; i++) {
    var v = chars.indexOf(s[i]);
    if (v === -1) continue;
    n = (n << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out.push((n >> bits) & 0xFF); }
  }
  return out.map(function (b) { return String.fromCharCode(b); }).join('');
}

// API historique : base64 interprété UTF-8 (tests + usage existant)
function decoderB64(s) { return utf8DeOctets(octetsB64(s)); }

function decoderQ(v) {
  return String(v).replace(/=([0-9A-F]{2})/gi, function (_, h) {
    return String.fromCharCode(parseInt(h, 16));
  }).replace(/=\r?\n/g, '');
}

// charset=... d'un en-tête Content-Type (avec ou sans guillemets)
function charsetDe(entete) {
  var m = /charset\s*=\s*"?([^";\r\n]+)"?/i.exec(String(entete || ''));
  return m ? m[1].trim() : '';
}

// Encoded-words : le charset de =?cs?B/Q?...?= est honoré
function decoderMot(s) {
  return String(s).replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, function (_, cs, mode, donnees) {
    try {
      if (mode.toUpperCase() === 'B') return decoderOctets(octetsB64(donnees), cs);
      return decoderOctets(decoderQ(donnees.replace(/_/g, ' ')), cs);
    } catch (e) { return donnees; }
  });
}

function parseMessage(brut) {
  brut = String(brut || '');
  var idx = brut.indexOf('\r\n\r\n'), sep = '\r\n\r\n';
  if (idx === -1) { idx = brut.indexOf('\n\n'); sep = '\n\n'; }
  var tete = idx !== -1 ? brut.slice(0, idx) : brut;
  var corps = idx !== -1 ? brut.slice(idx + sep.length) : '';

  var d = {};
  tete.split(/\r?\n/).forEach(function (l) {
    if (/^\s/.test(l)) { var ks = Object.keys(d); if (ks.length) d[ks[ks.length - 1]] += ' ' + l.trim(); return; }
    var j = l.indexOf(':'); if (j === -1) return;
    d[l.slice(0, j).trim().toLowerCase()] = l.slice(j + 1).trim();
  });

  var from = d['from'] || '';
  var mFrom = /<([^>]+)>/.exec(from);
  var from_addr = (mFrom ? mFrom[1] : from).trim();
  var from_nom = decoderMot(mFrom ? from.slice(0, mFrom.index).trim().replace(/^"|"$/g, '') : '');
  var sujet = decoderMot(d['subject'] || '');
  var message_id = (d['message-id'] || '').replace(/[<>]/g, '').trim() || null;
  var date = d['date'] || null;

  // Décode une partie selon Content-Transfer-Encoding ET le charset déclaré
  function decoderPartie(contenu, encodage, cs) {
    if (encodage === 'base64') {
      try { return decoderOctets(octetsB64(contenu), cs); } catch (e) { return contenu; }
    }
    if (encodage === 'quoted-printable') return decoderOctets(decoderQ(contenu), cs);
    if (cs && estMonoOctet(cs)) return octetsVers1252(contenu); // 8bit en 1252
    return contenu;
  }

  function detaguer(html) {
    return html.replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
      .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(parseInt(n, 10)); })
      .replace(/\s+/g, ' ').trim();
  }

  var texte = '';
  var html = '';         // C5.3 : partie text/html conservée (rendu fidèle plateforme)
  var imagesCid = {};    // C5.3 : Content-ID -> data URI (logos/QR des signatures inline)
  var pieces = [];      // V191 : pièces jointes nommées (hors images cid: de signature)
  var pieces_ignorees = [];   // v191e : pièces trop grosses (> plafond) — diagnostic
  var parts_diag = [];        // v191f : inventaire de TOUTES les parties non texte (diagnostic)
  var cte = (d['content-transfer-encoding'] || '').toLowerCase();
  var csGlobal = charsetDe(d['content-type']);
  var texteHtml = '';
  var poidsImages = 0;

  // Coupe en-têtes / corps d'une partie ; en-têtes REPLIÉS dépliés sur une ligne
  function couperPartie(p) {
    var finTete = p.indexOf('\r\n\r\n');
    var cut = finTete !== -1 ? [finTete, 4] : [p.indexOf('\n\n'), 2];
    if (cut[0] === -1) return ['', p];
    return [p.slice(0, cut[0]).replace(/\r?\n[ \t]+/g, ' '), p.slice(cut[0] + cut[1])];
  }

  // C5.3b : parcours RECURSIF des multipart imbriqués (Outlook : mixed >
  // related > alternative) — le text/html et les images cid: peuvent être
  // à n'importe quelle profondeur. Un parcours à plat les manquait.
  function parcourir(corpsPartie, enteteTypeComplet) {
    var mBord = /boundary="?([^";\r\n]+)"?/i.exec(enteteTypeComplet || '');
    if (!mBord) return;
    var bord = '--' + mBord[1];
    corpsPartie.split(bord).forEach(function (p) {
      p = p.replace(/^\r?\n/, '');
      if (!p || p.indexOf('--') === 0) return;
      var pv = couperPartie(p);
      var ptetes = pv[0], pcorps = pv[1];
      var mCT = /content-type:[^\r\n]*/i.exec(ptetes);
      var typeComplet = (mCT ? mCT[0].replace(/^content-type:\s*/i, '') : 'text/plain').trim();
      var type = typeComplet.split(';')[0].trim().toLowerCase();
      var pcte = /content-transfer-encoding:\s*([^\r\n]+)/i.exec(ptetes);
      var encodage = (pcte ? pcte[1] : '').trim().toLowerCase();
      if (/^multipart\//.test(type)) { parcourir(pcorps, typeComplet); return; }
      var csPartie = charsetDe(typeComplet) || charsetDe(ptetes);
      if (type.indexOf('text/plain') !== -1 && !texte) texte = decoderPartie(pcorps, encodage, csPartie || csGlobal).trim();
      if (type.indexOf('text/html') !== -1 && !texteHtml) texteHtml = decoderPartie(pcorps, encodage, csPartie || csGlobal);
      // V191 : pièce jointe NOMMÉE (filename dans Content-Disposition ou name=
      // dans Content-Type), hors parties texte — collectée en base64 pour
      // upload vers le stockage par l'API.
      var mCidF = /content-id:\s*<?([^>\s\r\n]+)>?/i.exec(ptetes);
      var mNomF = (/filename\s*=\s*"?([^";\r\n]+)"?/i.exec(ptetes)) || (/filename\*\d*\*?\s*=\s*(?:utf-8|utf8)?''?([^;\r\n]+)/i.exec(ptetes)) || (/name\s*=\s*"?([^";\r\n]+)"?/i.exec(typeComplet)) || (/name\*\d*\*?\s*=\s*(?:utf-8|utf8)?''?([^;\r\n]+)/i.exec(typeComplet));
      var b64P = pcorps.replace(/\s+/g, '');
      var b64Ok = encodage === 'base64' || /^[A-Za-z0-9+/]+={0,2}$/.test(b64P.slice(0, 400));
      if (!/^text\//.test(type) && parts_diag.length < 15) {
        parts_diag.push({ t: type, nom: mNomF ? String(mNomF[1]).trim().slice(0, 60) : null, cid: mCidF ? 1 : 0, taille: b64P.length, enc: encodage });
      }
      if (mNomF && b64P && b64Ok && pieces.length < 10) {
        /* v191e : plafond 25 Mo (b64 33,4 M chars). Au-delà : ignorée avec trace. */
        if (b64P.length < 33400000) {
          pieces.push({ nom: decoderMot(String(mNomF[1]).trim()).substring(0, 200), type: type, b64: b64P, cid: mCidF ? 1 : 0 });
        } else {
          pieces_ignorees.push({ nom: decoderMot(String(mNomF[1]).trim()).substring(0, 120), type: type, taille_b64: b64P.length, raison: 'taille' });
        }
      }
      // C5.3 : pièce jointe image inline (signature) référencée par cid:
      if (/^image\//.test(type)) {
        var mCid = /content-id:\s*<?([^>\s\r\n]+)>?/i.exec(ptetes);
        var b64 = pcorps.replace(/\s+/g, '');
        var base64Correct = encodage === 'base64' || /^[A-Za-z0-9+/]+={0,2}$/.test(b64.slice(0, 400));
        if (mCid && b64 && base64Correct && b64.length < 1500000 && poidsImages < 5000000) {
          poidsImages += b64.length;
          imagesCid[mCid[1].trim().toLowerCase()] = 'data:' + type + ';base64,' + b64;
        }
      }
    });
  }

  if (/boundary="?([^";\r\n]+)"?/i.test(d['content-type'] || '')) {
    parcourir(corps, d['content-type']);
    if (!texte && texteHtml) texte = detaguer(texteHtml);
    // C5.3 : les cid: deviennent des data URI → le HTML stocké est autonome
    Object.keys(imagesCid).forEach(function (cid) {
      // cid : token sur (alphanum, -_.@) — pas d'echappement regex necessaire
      texteHtml = texteHtml.replace(new RegExp('cid:' + cid.replace(/[^A-Za-z0-9\-_.@]/g, ''), 'gi'), imagesCid[cid]);
    });
    html = texteHtml;
  } else {
    texte = decoderPartie(corps, cte, csGlobal).trim();
    if (((d['content-type'] || '').toLowerCase().indexOf('text/html') !== -1)) {
      html = texte;          // le corps DÉCODÉ (avant détagage) est le HTML
      texte = detaguer(texte);
    }
  }
  return { from_addr: from_addr, from_nom: from_nom, sujet: sujet, pieces: pieces, pieces_ignorees: pieces_ignorees, parts_diag: parts_diag,
           texte: texte.substring(0, 20000),
           html: html ? html.substring(0, 5000000) : null,
           message_id: message_id, date: date };
}

module.exports = { parseMessage: parseMessage, decoderB64: decoderB64, decoderQ: decoderQ, decoderMot: decoderMot, utf8DeOctets: utf8DeOctets, octetsVers1252: octetsVers1252 };
