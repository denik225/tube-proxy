/**
 * tube worker — Cloudflare Workers, no account-side software.
 *
 * Зачем: с российского IP YouTube CDN режется по SNI, а ссылки googlevideo
 * привязаны к IP того, кто запросил метаданные. Один Worker и запрашивает
 * плеер, и сразу тянет поток — поэтому egress-IP совпадает.
 *
 * Маршруты:
 *   GET /health
 *   GET /trending?region=RU
 *   GET /search?q=...&filter=videos
 *   GET /nextpage/search?nextpage=...&q=...&filter=videos
 *   GET /comments/<videoId>
 *   GET /channel/<channelId>
 *   GET /streams/<videoId>
 *   GET /media?id=<videoId>&itag=18
 *   GET /thumb?id=<videoId>
 *   GET /stream?u=<encoded googlevideo/piped URL>
 *
 * Деплой: dash.cloudflare.com -> Workers & Pages -> Create -> Worker,
 * вставить этот файл, Deploy. URL вида https://tube.<account>.workers.dev
 * вставить в настройках сайта как API.
 */

const PIPED = [
  "https://api.piped.private.coffee",
  "https://pipedapi.ducks.party",
];

const ANDROID = {
  key: "AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w",
  name: "ANDROID",
  version: "20.10.38",
  ua: "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
  clientId: "3",
};

// Датацентровые IP (Vercel/CF) YouTube иногда бот-чекает на ANDROID.
// Перебираем клиенты: у разных клиентов разный бот-фильтр.
const CLIENTS = [
  ANDROID,
  // Старые версии ANDROID часто проходят бот-чек там, где свежая — нет.
  {
    key: ANDROID.key,
    name: "ANDROID",
    version: "19.44.38",
    ua: "com.google.android.youtube/19.44.38 (Linux; U; Android 11) gzip",
    clientId: "3",
  },
  {
    key: ANDROID.key,
    name: "ANDROID_TESTSUITE",
    version: "1.9",
    ua: "com.google.android.youtube/1.9 (Linux; U; Android 11) gzip",
    clientId: "30",
    sdk: 30,
  },
  {
    key: ANDROID.key,
    name: "ANDROID_MUSIC",
    version: "7.27.52",
    ua: "com.google.android.apps.youtube.music/7.27.52 (Linux; U; Android 13) gzip",
    clientId: "15",
    sdk: 33,
  },
  {
    key: ANDROID.key,
    name: "ANDROID_VR",
    version: "1.62.27",
    ua: "com.google.android.apps.youtube.vr.oculus/1.62.27 (Linux; U; Android 12; eureka-user Build/SQ3A.220605.009.A1) gzip",
    clientId: "28",
  },
  {
    key: ANDROID.key,
    name: "IOS",
    version: "20.10.4",
    ua: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
    clientId: "5",
  },
  {
    key: ANDROID.key,
    name: "IOS",
    version: "19.45.4",
    ua: "com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)",
    clientId: "5",
  },
  {
    key: ANDROID.key,
    name: "MWEB",
    version: "2.20241202.01.00",
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    clientId: "43",
  },
  {
    key: ANDROID.key,
    name: "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
    version: "2.0",
    ua: "Mozilla/5.0 (PlayStation; PlayStation 4/12.00) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Safari/605.1.15",
    clientId: "85",
    thirdParty: "https://www.youtube.com/",
  },
];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
};

const VIDEO_ID = /^[\w-]{6,20}$/;
const MEDIA_HOST = /(^|\.)(googlevideo\.com|piped\.private\.coffee|pipedapi\.ducks\.party|ytimg\.com)$/i;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function empty(status = 204) {
  return new Response(null, { status, headers: CORS });
}

async function piped(path) {
  let last = null;
  for (const base of PIPED) {
    try {
      const res = await fetch(base + path, {
        headers: { Accept: "application/json", "User-Agent": "tube-worker/1.0" },
      });
      if (!res.ok) {
        last = new Error(`${base}: HTTP ${res.status}`);
        continue;
      }
      return await res.json();
    } catch (error) {
      last = error;
    }
  }
  throw last || new Error("piped unavailable");
}

/**
 * Один вызов InnerTube заданным клиентом. Иногда YouTube отдаёт только
 * adaptive-потоки, иногда — muxed itag 18. Поэтому вызывающий делает
 * несколько попыток, каждый раз следующим клиентом.
 */
async function player(id, client = ANDROID) {
  const body = {
    videoId: id,
    context: {
      client: {
        clientName: client.name,
        clientVersion: client.version,
        androidSdkVersion: client.sdk || (client.name === "ANDROID" ? 34 : undefined),
        hl: "ru",
        gl: "RU",
        ...(client.thirdParty ? { thirdParty: { embedUrl: client.thirdParty } } : {}),
      },
    },
    contentCheckOk: true,
    racyCheckOk: true,
  };
  const res = await fetch(`https://www.googleapis.com/youtubei/v1/player?key=${client.key}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": client.ua,
      "X-YouTube-Client-Name": client.clientId,
      "X-YouTube-Client-Version": client.version,
      "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) throw new Error(`player HTTP ${res.status}`);
  const data = await res.json();
  const play = data?.playabilityStatus?.status;
  if (play !== "OK") throw new Error(data?.playabilityStatus?.reason || play || "player error");

  const formats = data?.streamingData?.formats || [];
  const muxed = formats.find((f) => Number(f.itag) === 18) || null;
  return { data, muxed, client: client.name };
}

async function playerWithMuxed(id, attempts = 6) {
  let last = null;
  for (let i = 0; i < attempts; i += 1) {
    const client = CLIENTS[i % CLIENTS.length];
    try {
      const result = await player(id, client);
      if (result.muxed) return result;
      last = new Error(`muxed 360p отсутствует (${client.name})`);
    } catch (error) {
      last = new Error(`${client.name}: ${error?.message || error}`);
    }
  }
  throw last || new Error("player failed");
}

function metaFromPlayer(id, origin, data) {
  const vd = data.videoDetails || {};
  const mf = data.microformat?.playerMicroformatRenderer || {};
  return {
    title: vd.title || "",
    description: vd.shortDescription || "",
    uploader: vd.author || "",
    uploaderUrl: vd.channelId ? `/channel/${vd.channelId}` : "",
    uploaderAvatar: "",
    thumbnailUrl: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
    duration: Number(vd.lengthSeconds) || 0,
    views: Number(vd.viewCount) || 0,
    likes: -1,
    uploadDate: mf.publishDate || mf.uploadDate || "",
    category: mf.category || "",
    videoStreams: [],
    relatedStreams: [],
  };
}

async function streams(id, origin) {
  try {
    const data = await piped(`/streams/${encodeURIComponent(id)}`);
    if (Array.isArray(data?.videoStreams) && data.videoStreams.length) return data;
  } catch {
    /* Piped часто отдаёт 500 на некешированные видео — ниже InnerTube. */
  }

  const { data, muxed } = await playerWithMuxed(id);
  const out = metaFromPlayer(id, origin, data);
  out.videoStreams = [{
    url: `${origin}/media?id=${encodeURIComponent(id)}&itag=18`,
    quality: "360p",
    mimeType: muxed.mimeType || "video/mp4",
    videoOnly: false,
    height: Number(muxed.height) || 360,
    width: Number(muxed.width) || 640,
    fps: Number(muxed.fps) || 30,
  }];
  return out;
}

async function media(id, request) {
  const range = request.headers.get("Range");
  const method = request.method === "HEAD" ? "HEAD" : "GET";
  let last = null;

  // Ссылка googlevideo привязана к IP. Между player() и fetch() egress
  // может смениться, поэтому при 403 берём свежую ссылку и пробуем снова.
  for (let i = 0; i < 4; i += 1) {
    let muxed;
    try {
      ({ muxed } = await playerWithMuxed(id, 3));
    } catch (error) {
      last = error;
      continue;
    }

    try {
      const upstream = await fetch(muxed.url, {
        method,
        headers: range ? { Range: range } : {},
        redirect: "follow",
      });

      if (upstream.status === 403 || upstream.status === 410 || upstream.status === 404) {
        last = new Error(`googlevideo HTTP ${upstream.status}`);
        continue;
      }
      if (!upstream.ok && upstream.status !== 206) {
        last = new Error(`googlevideo HTTP ${upstream.status}`);
        continue;
      }

      const headers = new Headers(CORS);
      for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
      }
      headers.set("Cache-Control", "public, max-age=3600");
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (error) {
      last = error;
    }
  }

  return json({ error: "muxed_unavailable", detail: String(last?.message || "") }, 503);
}

async function passthrough(target, request) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return json({ error: "bad_url" }, 400);
  }
  if (!/^https?:$/.test(url.protocol) || !MEDIA_HOST.test(url.hostname)) {
    return json({ error: "host_not_allowed" }, 403);
  }

  const range = request.headers.get("Range");
  const method = request.method === "HEAD" ? "HEAD" : "GET";
  const upstream = await fetch(url.toString(), {
    method,
    headers: range ? { Range: range } : {},
    redirect: "follow",
  });

  const headers = new Headers(CORS);
  for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("Cache-Control", "public, max-age=3600");
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function thumb(id) {
  const res = await fetch(`https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`);
  if (!res.ok) return new Response("", { status: 404, headers: CORS });
  return new Response(res.body, {
    status: 200,
    headers: {
      ...CORS,
      "Content-Type": res.headers.get("content-type") || "image/jpeg",
      "Cache-Control": "public, max-age=86400",
    },
  });
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") return empty();

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/health") return json({ ok: true, now: Date.now() });

      const debugMatch = /^\/debug\/players\/([\w-]+)$/.exec(path);
      if (debugMatch && VIDEO_ID.test(debugMatch[1])) {
        const id = debugMatch[1];
        const report = [];
        for (const client of CLIENTS) {
          try {
            const r = await player(id, client);
            report.push({ client: client.name, ok: true, muxed: Boolean(r.muxed), formats: (r.data?.streamingData?.formats || []).length });
          } catch (error) {
            report.push({ client: client.name, ok: false, reason: String(error?.message || error).slice(0, 120) });
          }
        }
        return json({ id, report });
      }

      if (path === "/trending" || path === "/search" || path === "/nextpage/search") {
        const region = url.searchParams.get("region") || "RU";
        const upstreamPath = path === "/trending"
          ? `/trending?region=${encodeURIComponent(region)}`
          : path + url.search;
        return json(await piped(upstreamPath));
      }

      const commentMatch = /^\/comments\/([\w-]+)$/.exec(path);
      if (commentMatch) return json(await piped(`/comments/${commentMatch[1]}`));

      const channelMatch = /^\/channel\/([\w-]+)$/.exec(path);
      if (channelMatch) return json(await piped(`/channel/${channelMatch[1]}`));

      const streamMatch = /^\/streams\/([\w-]+)$/.exec(path);
      if (streamMatch && VIDEO_ID.test(streamMatch[1])) {
        return json(await streams(streamMatch[1], url.origin));
      }

      if (path === "/media") {
        const id = url.searchParams.get("id") || "";
        if (!VIDEO_ID.test(id)) return json({ error: "bad_id" }, 400);
        return media(id, request);
      }

      if (path === "/thumb") {
        const id = url.searchParams.get("id") || "";
        if (!VIDEO_ID.test(id)) return json({ error: "bad_id" }, 400);
        return thumb(id);
      }

      if (path === "/stream") {
        const target = url.searchParams.get("u") || "";
        return passthrough(target, request);
      }

      return json({ error: "not_found" }, 404);
    } catch (error) {
      return json({ error: "worker_error", detail: String(error?.message || error) }, 502);
    }
  },
};
