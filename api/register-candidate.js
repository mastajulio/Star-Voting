// api/register-candidate.js
// STAR VOTING: inscription publique, sans paiement et sans compte.
// La clé Supabase serveur reste uniquement dans les variables Vercel.
const crypto = require('crypto');

const BUCKET = 'star-voting-candidate-photos';
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_JSON = 4 * Math.ceil(MAX_BYTES / 3) + 10000;
const MIME_EXT = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
});

function isServerKey(key) {
  if (typeof key !== 'string') return false;
  if (key.startsWith('sb_secret_')) return true;
  try {
    const parts = key.split('.');
    return parts.length === 3 &&
      JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')).role === 'service_role';
  } catch { return false; }
}

function normalizePhotoUrl(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048) throw Error('INVALID_PHOTO');
  const u = new URL(value.trim());
  if (u.protocol !== 'https:' || u.username || u.password || u.href.length > 2048) {
    throw Error('INVALID_PHOTO');
  }
  return u.href;
}

function decodeImage(photo) {
  if (photo == null) return null;
  if (!photo || typeof photo !== 'object' ||
      typeof photo.mime !== 'string' ||
      !Object.prototype.hasOwnProperty.call(MIME_EXT, photo.mime) ||
      typeof photo.base64 !== 'string' ||
      photo.base64.length > 4 * Math.ceil(MAX_BYTES / 3) ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(photo.base64) ||
      photo.base64.length % 4 !== 0) throw Error('INVALID_PHOTO');

  const bytes = Buffer.from(photo.base64, 'base64');
  if (!bytes.length || bytes.length > MAX_BYTES ||
      bytes.toString('base64') !== photo.base64) throw Error('INVALID_PHOTO');

  const jpeg = bytes.length >= 4 && bytes[0] === 255 &&
    bytes[1] === 216 && bytes[2] === 255;
  const png = bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const webp = bytes.length >= 12 &&
    bytes.toString('ascii',0,4) === 'RIFF' &&
    bytes.toString('ascii',8,12) === 'WEBP';

  if ((photo.mime === 'image/jpeg' && !jpeg) ||
      (photo.mime === 'image/png' && !png) ||
      (photo.mime === 'image/webp' && !webp)) throw Error('INVALID_PHOTO');

  return { bytes, mime: photo.mime, ext: MIME_EXT[photo.mime] };
}

module.exports = async function (req, res) {
  res.setHeader('Cache-Control','no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow','POST');
    return res.status(405).json({code:'METHOD_NOT_ALLOWED'});
  }
  if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    return res.status(415).json({code:'INVALID_REQUEST'});
  }

  let body, contestId, name, photoUrl, image;
  try {
    if (Number(req.headers['content-length'] || 0) > MAX_JSON) throw Error('INVALID_PHOTO');
    if (typeof req.body === 'string') {
      if (req.body.length > MAX_JSON) throw Error('INVALID_PHOTO');
      body = JSON.parse(req.body);
    } else body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('INVALID_REQUEST');

    contestId = typeof body.contest_id === 'string' ? body.contest_id.trim() : '';
    name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!contestId || contestId.length > 100) throw Error('INVALID_CONTEST');
    if (!name || name.length > 200 || /[\u0000-\u001F\u007F]/.test(name)) throw Error('INVALID_NAME');
    if (body.consent !== true) throw Error('CONSENT_REQUIRED');
    image = decodeImage(body.photo);
    photoUrl = image ? null : normalizePhotoUrl(body.photo_url);
  } catch (e) {
    const allowed = ['INVALID_REQUEST','INVALID_CONTEST','INVALID_NAME','INVALID_PHOTO','CONSENT_REQUIRED'];
    return res.status(400).json({code:allowed.includes(e.message) ? e.message : 'INVALID_REQUEST'});
  }

  const key = process.env.SUPABASE_SECRET_KEY;
  const configUrl = process.env.SUPABASE_URL;
  let base;
  try {
    const u = new URL(configUrl);
    if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/') throw Error();
    if (!isServerKey(key)) throw Error();
    base = u.origin;
  } catch {
    console.error('Registration unavailable: server configuration');
    return res.status(503).json({code:'UNAVAILABLE'});
  }

  function headers(extra = {}) {
    return {apikey:key, Authorization:'Bearer ' + key, ...extra};
  }
  let registration;
  try {
    const response = await fetch(base + '/rest/v1/rpc/star_voting_register_candidate',{
      method:'POST',
      headers:headers({'Content-Type':'application/json'}),
      body:JSON.stringify({p_contest_id:contestId,p_name:name,p_photo_url:photoUrl}),
      signal:AbortSignal.timeout(12000)
    });
    if (!response.ok) {
      console.error('Registration RPC status:', response.status);
      return res.status(503).json({code:'UNAVAILABLE'});
    }
    registration = await response.json();
  } catch {
    return res.status(503).json({code:'UNAVAILABLE'});
  }
  if (!registration?.ok) {
    const codes = {
      CONTEST_CLOSED:409, DUPLICATE:409, RATE_LIMIT:429,
      INVALID_CONTEST:400, INVALID_NAME:400, INVALID_PHOTO:400
    };
    const code = registration?.code;
    if (code === 'RATE_LIMIT') res.setHeader('Retry-After','3600');
    return res.status(codes[code] || 503).json({
      code: Object.prototype.hasOwnProperty.call(codes,code) ? code : 'UNAVAILABLE'
    });
  }

  // La candidature existe désormais et approved=false.
  // On charge la photo seulement APRÈS l'admission et la limite SQL.
  // Si l'import échoue, ne pas créer de doublon : l'administrateur peut
  // ajouter la photo sur la fiche déjà enregistrée.
  if (!image) return res.status(201).json({ok:true,photo_saved:!!photoUrl});

  const path = 'public-registrations/' + crypto.randomUUID() + '.' + image.ext;
  const object = BUCKET + '/' + path;
  let uploaded = false;
  // Si la durée maximale de requête est atteinte, la candidature reste
  // enregistrée et il est possible d'ajouter la photo dans l'administration.
  try {
    const upload = await fetch(base + '/storage/v1/object/' + object,{
      method:'POST',
      headers:headers({'Content-Type':image.mime,'x-upsert':'false','cache-control':'max-age=3600'}),
      body:image.bytes,
      signal:AbortSignal.timeout(10000)
    });
    if (!upload.ok) throw Error('UPLOAD_FAILED');
    uploaded = true;
    const publicUrl = base + '/storage/v1/object/public/' + object;
    const params = new URLSearchParams({
      id:'eq.' + String(registration.candidate_id),
      approved:'eq.false',
      photo_url:'is.null',
      select:'id'
    });
    const update = await fetch(base + '/rest/v1/candidates?' + params,{
      method:'PATCH',
      headers:headers({'Content-Type':'application/json','Prefer':'return=representation'}),
      body:JSON.stringify({photo_url:publicUrl}),
      signal:AbortSignal.timeout(8000)
    });
    if (!update.ok) throw Error('UPDATE_FAILED');
    const changed = await update.json();
    if (!Array.isArray(changed) || changed.length !== 1) throw Error('UPDATE_FAILED');
    return res.status(201).json({ok:true,photo_saved:true});
  } catch {
    // On ne supprime jamais un objet si le résultat d'une mise à jour est
    // incertain; cela évite de casser une URL déjà enregistrée.
    if (uploaded) console.warn('Registration photo uploaded; attachment not confirmed');
    return res.status(201).json({ok:true,photo_saved:false,photo_warning:true});
  }
};
