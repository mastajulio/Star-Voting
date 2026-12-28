// api/register-candidate.js
// STAR VOTING - WORLD TALENT 2027

const crypto = require('crypto');

const BUCKET = 'star-voting-candidate-photos';
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_JSON = 4 * Math.ceil(MAX_BYTES / 3) + 30000;

const MIME_EXT = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
});

const DISCIPLINES = new Set([
  'singing',
  'music',
  'painting',
  'dance',
  'photography',
  'theater',
  'sculpture',
  'other'
]);

const VIDEO_REQUIRED = new Set([
  'singing',
  'music',
  'dance',
  'theater'
]);

function isServerKey(key) {
  if (typeof key !== 'string') return false;
  if (key.startsWith('sb_secret_')) return true;

  try {
    const parts = key.split('.');
    return parts.length === 3 &&
      JSON.parse(
        Buffer.from(parts[1], 'base64url')
          .toString('utf8')
      ).role === 'service_role';
  } catch {
    return false;
  }
}

function normalizePhotoUrl(value) {
  if (value == null || value === '') return null;

  if (
    typeof value !== 'string' ||
    value.length > 2048
  ) {
    throw Error('INVALID_PHOTO');
  }

  const u = new URL(value.trim());

  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.href.length > 2048
  ) {
    throw Error('INVALID_PHOTO');
  }

  return u.href;
}

function decodeImage(photo) {
  if (photo == null) return null;

  if (
    !photo ||
    typeof photo !== 'object' ||
    typeof photo.mime !== 'string' ||
    !Object.prototype.hasOwnProperty.call(
      MIME_EXT, photo.mime
    ) ||
    typeof photo.base64 !== 'string' ||
    photo.base64.length >
      4 * Math.ceil(MAX_BYTES / 3) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(
      photo.base64
    ) ||
    photo.base64.length % 4 !== 0
  ) {
    throw Error('INVALID_PHOTO');
  }

  const bytes = Buffer.from(
    photo.base64, 'base64'
  );

  if (
    !bytes.length ||
    bytes.length > MAX_BYTES ||
    bytes.toString('base64') !== photo.base64
  ) {
    throw Error('INVALID_PHOTO');
  }

  const jpeg =
    bytes.length >= 4 &&
    bytes[0] === 255 &&
    bytes[1] === 216 &&
    bytes[2] === 255;

  const png =
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(
      Buffer.from([137,80,78,71,13,10,26,10])
    );

  const webp =
    bytes.length >= 12 &&
    bytes.toString('ascii',0,4) === 'RIFF' &&
    bytes.toString('ascii',8,12) === 'WEBP';

  if (
    (photo.mime === 'image/jpeg' && !jpeg) ||
    (photo.mime === 'image/png' && !png) ||
    (photo.mime === 'image/webp' && !webp)
  ) {
    throw Error('INVALID_PHOTO');
  }

  return {
    bytes,
    mime: photo.mime,
    ext: MIME_EXT[photo.mime]
  };
}

function normalizeArtist(value) {
  if (value == null) return null;

  try {
    if (
      typeof value !== 'object' ||
      Array.isArray(value)
    ) throw Error();

    function required(key, max) {
      const v = value[key];

      if (
        typeof v !== 'string' ||
        !v.trim() ||
        v.trim().length > max ||
        /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v)
      ) throw Error();

      return v.trim();
    }

    const country = required('country',120);
    const discipline = required('discipline',40);
    const email = required('contact_email',254);
    const bio = required('bio',1500);

    if (
      !DISCIPLINES.has(discipline) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      value.rules_consent !== true
    ) throw Error();

    const mediaType = value.media_type;

    // Video obligatoire pour les arts de prestation.
    if (
      VIDEO_REQUIRED.has(discipline) &&
      mediaType !== 'video'
    ) {
      throw Error('VIDEO_REQUIRED');
    }

    if (mediaType === 'video') {
      const videoUrl =
        normalizePhotoUrl(value.video_url);

      if (
        !videoUrl ||
        (value.work_urls?.length || 0) ||
        (value.work_photos?.length || 0)
      ) throw Error();

      return {
        country,
        discipline,
        email,
        bio,
        mediaType,
        videoUrl,
        workUrls: [],
        workImages: [],
        expected: 0
      };
    }

    if (
      mediaType !== 'images' ||
      !Array.isArray(value.work_urls) ||
      !Array.isArray(value.work_photos)
    ) throw Error();

    const count =
      value.work_urls.length +
      value.work_photos.length;

    if (count < 1 || count > 5) {
      throw Error();
    }

    const workUrls =
      value.work_urls.map(normalizePhotoUrl);

    const workImages =
      value.work_photos.map(decodeImage);

    if (
      workUrls.some(v => !v) ||
      workImages.some(v => !v)
    ) throw Error();

    return {
      country,
      discipline,
      email,
      bio,
      mediaType,
      videoUrl: null,
      workUrls,
      workImages,
      expected: count
    };

  } catch (e) {
    if (e.message === 'VIDEO_REQUIRED') {
      throw e;
    }

    throw Error('INVALID_ARTIST');
  }
}

module.exports = async function (req, res) {

  res.setHeader('Cache-Control','no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow','POST');

    return res.status(405).json({
      code:'METHOD_NOT_ALLOWED'
    });
  }

  if (
    !String(req.headers['content-type'] || '')
      .toLowerCase()
      .startsWith('application/json')
  ) {
    return res.status(415).json({
      code:'INVALID_REQUEST'
    });
  }

  let body, contestId, name;
  let photoUrl, image, artist;

  try {
    if (
      Number(req.headers['content-length'] || 0)
      > MAX_JSON
    ) throw Error('INVALID_PHOTO');

    if (typeof req.body === 'string') {
      if (req.body.length > MAX_JSON) {
        throw Error('INVALID_PHOTO');
      }

      body = JSON.parse(req.body);
    } else {
      body = req.body;
    }

    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body)
    ) throw Error('INVALID_REQUEST');

    contestId =
      typeof body.contest_id === 'string'
      ? body.contest_id.trim()
      : '';

    name =
      typeof body.name === 'string'
      ? body.name.trim()
      : '';

    if (!contestId || contestId.length > 100) {
      throw Error('INVALID_CONTEST');
    }

    if (
      !name ||
      name.length > 200 ||
      /[\u0000-\u001F\u007F]/.test(name)
    ) throw Error('INVALID_NAME');

    if (body.consent !== true) {
      throw Error('CONSENT_REQUIRED');
    }

    image = decodeImage(body.photo);

    photoUrl = image
      ? null
      : normalizePhotoUrl(body.photo_url);

    artist = normalizeArtist(body.artist);

    const totalBytes =
      (image?.bytes.length || 0) +
      (artist?.workImages || []).reduce(
        (n,f) => n + f.bytes.length, 0
      );

    if (totalBytes > MAX_BYTES) {
      throw Error('INVALID_PHOTO');
    }

  } catch (e) {
    const allowed = [
      'INVALID_REQUEST',
      'INVALID_CONTEST',
      'INVALID_NAME',
      'INVALID_PHOTO',
      'CONSENT_REQUIRED',
      'INVALID_ARTIST',
      'VIDEO_REQUIRED'
    ];

    return res.status(400).json({
      code: allowed.includes(e.message)
        ? e.message
        : 'INVALID_REQUEST'
    });
  }

  const key = process.env.SUPABASE_SECRET_KEY;
  const configUrl = process.env.SUPABASE_URL;

  let base;

  try {
    const u = new URL(configUrl);

    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      u.pathname !== '/'
    ) throw Error();

    if (!isServerKey(key)) throw Error();

    base = u.origin;

  } catch {
    console.error(
      'Registration unavailable: server configuration'
    );

    return res.status(503).json({
      code:'UNAVAILABLE'
    });
  }

  function headers(extra = {}) {
    return {
      apikey: key,
      Authorization: 'Bearer ' + key,
      ...extra
    };
  }

  let registration;

  try {
    const rpc = artist
      ? 'star_voting_register_artist'
      : 'star_voting_register_candidate';

    const payload = {
      p_contest_id: contestId,
      p_name: name,
      p_photo_url: photoUrl
    };

    if (artist) {
      Object.assign(payload, {
        p_country: artist.country,
        p_discipline: artist.discipline,
        p_contact_email: artist.email,
        p_bio: artist.bio,
        p_media_type: artist.mediaType,
        p_video_url: artist.videoUrl,
        p_work_urls: artist.workUrls,
        p_expected_work_count: artist.expected,
        p_consent: true
      });
    }

    const response = await fetch(
      base + '/rest/v1/rpc/' + rpc,
      {
        method:'POST',
        headers:headers({
          'Content-Type':'application/json'
        }),
        body:JSON.stringify(payload),
        signal:AbortSignal.timeout(12000)
      }
    );

    if (!response.ok) {
      console.error(
        'Registration RPC status:',
        response.status
      );

      return res.status(503).json({
        code:'UNAVAILABLE'
      });
    }

    registration = await response.json();

  } catch {
    return res.status(503).json({
      code:'UNAVAILABLE'
    });
  }

  if (!registration?.ok) {
    const codes = {
      CONTEST_CLOSED:409,
      DUPLICATE:409,
      RATE_LIMIT:429,
      INVALID_CONTEST:400,
      INVALID_NAME:400,
      INVALID_PHOTO:400,
      INVALID_ARTIST:400,
      CONSENT_REQUIRED:400,
      VIDEO_REQUIRED:400
    };

    const code = registration?.code;

    if (code === 'RATE_LIMIT') {
      res.setHeader('Retry-After','3600');
    }

    return res.status(codes[code] || 503).json({
      code:Object.prototype.hasOwnProperty.call(
        codes,code
      ) ? code : 'UNAVAILABLE'
    });
  }

  async function uploadWork(file) {
    const object =
      BUCKET +
      '/public-registrations/' +
      crypto.randomUUID() +
      '.' +
      file.ext;

    const response = await fetch(
      base + '/storage/v1/object/' + object,
      {
        method:'POST',
        headers:headers({
          'Content-Type':file.mime,
          'x-upsert':'false',
          'cache-control':'max-age=3600'
        }),
        body:file.bytes,
        signal:AbortSignal.timeout(10000)
      }
    );

    if (!response.ok) {
      throw Error('UPLOAD_FAILED');
    }

    return base +
      '/storage/v1/object/public/' +
      object;
  }

  let mediaWarning = false;

  if (artist?.workImages.length) {
    try {
      const outcomes = await Promise.allSettled(
        artist.workImages.map(uploadWork)
      );

      const urls = outcomes
        .filter(x => x.status === 'fulfilled')
        .map(x => x.value);

      mediaWarning =
        urls.length !== artist.workImages.length;

      if (urls.length) {
        const response = await fetch(
          base +
          '/rest/v1/rpc/star_voting_attach_artist_works',
          {
            method:'POST',
            headers:headers({
              'Content-Type':'application/json'
            }),
            body:JSON.stringify({
              p_candidate_id:
                registration.candidate_id,
              p_urls:urls
            }),
            signal:AbortSignal.timeout(8000)
          }
        );

        if (!response.ok) {
          throw Error('ATTACH_FAILED');
        }

        const result = await response.json();

        if (!result?.ok || !result.media_complete) {
          mediaWarning = true;
        }

      } else {
        mediaWarning = true;
      }

    } catch {
      mediaWarning = true;
    }
  }

  if (!image) {
    return res.status(201).json({
      ok:true,
      photo_saved:!!photoUrl,
      media_warning:mediaWarning
    });
  }

  const path =
    'public-registrations/' +
    crypto.randomUUID() +
    '.' +
    image.ext;

  const object = BUCKET + '/' + path;

  let uploaded = false;

  try {
    const upload = await fetch(
      base + '/storage/v1/object/' + object,
      {
        method:'POST',
        headers:headers({
          'Content-Type':image.mime,
          'x-upsert':'false',
          'cache-control':'max-age=3600'
        }),
        body:image.bytes,
        signal:AbortSignal.timeout(10000)
      }
    );

    if (!upload.ok) {
      throw Error('UPLOAD_FAILED');
    }

    uploaded = true;

    const publicUrl =
      base + '/storage/v1/object/public/' +
      object;

    const params = new URLSearchParams({
      id:'eq.' + String(registration.candidate_id),
      approved:'eq.false',
      photo_url:'is.null',
      select:'id'
    });

    const update = await fetch(
      base + '/rest/v1/candidates?' + params,
      {
        method:'PATCH',
        headers:headers({
          'Content-Type':'application/json',
          'Prefer':'return=representation'
        }),
        body:JSON.stringify({
          photo_url:publicUrl
        }),
        signal:AbortSignal.timeout(8000)
      }
    );

    if (!update.ok) {
      throw Error('UPDATE_FAILED');
    }

    const changed = await update.json();

    if (
      !Array.isArray(changed) ||
      changed.length !== 1
    ) {
      throw Error('UPDATE_FAILED');
    }

    return res.status(201).json({
      ok:true,
      photo_saved:true,
      media_warning:mediaWarning
    });

  } catch {
    if (uploaded) {
      console.warn(
        'Registration photo uploaded; attachment not confirmed'
      );
    }

    return res.status(201).json({
      ok:true,
      photo_saved:false,
      photo_warning:true,
      media_warning:mediaWarning
    });
  }
};
