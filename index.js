const express = require("express");
const axios = require("axios");

const app = express();
const PORT = process.env.PORT || 7000;
const AGENT = "nuvio-yts-addon";

// YTS ana adresi engellenirse yedek adresleri dener
const YTS_MIRRORS = [
  "https://yts.mx/api/v2/list_movies.json",
  "https://yts.lt/api/v2/list_movies.json",
  "https://yts.am/api/v2/list_movies.json"
];

// Nuvio / Stremio protokolü için zorunlu CORS başlıkları
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  next();
});

// 1. Kurulum ve API Anahtarı Yapılandırma Sayfası
app.get("/", (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="tr">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>YTS + AllDebrid Nuvio Eklentisi</title>
      <style>
        body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
        .card { background: #1e293b; padding: 2rem; border-radius: 12px; width: 100%; max-width: 420px; box-shadow: 0 10px 25px rgba(0,0,0,0.4); }
        input { width: 100%; padding: 12px; margin: 12px 0; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #fff; box-sizing: border-box; }
        button { width: 100%; padding: 12px; background: #eab308; color: #0f172a; font-weight: bold; border: none; border-radius: 8px; cursor: pointer; }
        button:hover { background: #ca8a04; }
        .result { margin-top: 16px; word-break: break-all; background: #0f172a; padding: 10px; border-radius: 6px; font-size: 0.85rem; display: none; }
      </style>
    </head>
    <body>
      <div class="card">
        <h2>YTS + AllDebrid Kurulumu</h2>
        <p style="font-size: 0.9rem; color: #94a3b8;">AllDebrid hesabından aldığın API anahtarını gir ve oluşan Manifest linkini Nuvio'ya yapıştır.</p>
        <input type="text" id="apikey" placeholder="AllDebrid API Key..." />
        <button onclick="generate()">Eklenti Linki Oluştur</button>
        <div class="result" id="result"></div>
      </div>
      <script>
        function generate() {
          const key = document.getElementById("apikey").value.trim();
          if (!key) return alert("Lütfen API anahtarını gir.");
          const manifestUrl = window.location.origin + "/" + key + "/manifest.json";
          const box = document.getElementById("result");
          box.style.display = "block";
          box.innerHTML = "<strong>Nuvio Manifest URL:</strong><br><br>" + manifestUrl;
          navigator.clipboard?.writeText(manifestUrl);
        }
      </script>
    </body>
    </html>
  `);
});

// 2. Dinamik Manifest Uç Noktası
app.get("/:apikey/manifest.json", (req, res) => {
  res.json({
    id: "org.custom.yts.alldebrid",
    version: "1.0.0",
    name: "YTS AllDebrid",
    description: "YTS filmlerini AllDebrid üzerinden Nuvio'da oynatır.",
    resources: ["stream"],
    types: ["movie"],
    idPrefixes: ["tt"],
    catalogs: []
  });
});

// YTS API'den film arama (yedekli)
async function fetchYtsMovie(imdbId) {
  for (const baseUrl of YTS_MIRRORS) {
    try {
      const response = await axios.get(baseUrl, {
        params: { query_term: imdbId },
        timeout: 6000
      });
      const movie = response.data?.data?.movies?.[0];
      if (movie) return movie;
    } catch (_) {
      continue;
    }
  }
  return null;
}

// 3. Akış Listesi (Stream Handler)
app.get("/:apikey/stream/movie/:id.json", async (req, res) => {
  const { apikey, id } = req.params;
  const imdbId = id.replace(".json", "");

  try {
    const movie = await fetchYtsMovie(imdbId);
    if (!movie || !movie.torrents) {
      return res.json({ streams: [] });
    }

    const protocol = req.headers["x-forwarded-proto"] || req.protocol;
    const host = req.get("host");
    const baseUrl = `${protocol}://${host}`;

    const streams = movie.torrents.map((t) => ({
      name: `YTS AD\n${t.quality}`,
      title: `${movie.title_long} [${t.type.toUpperCase()}]\n💾 ${t.size} | 👤 ${t.seeds}`,
      url: `${baseUrl}/play/${apikey}/${t.hash}`
    }));

    return res.json({ streams });
  } catch (err) {
    console.error("Stream listesi hatası:", err.message);
    return res.json({ streams: [] });
  }
});

// 4. Oynatma Anında AllDebrid Çözümleme (Lazy Resolve)
app.get("/play/:apikey/:hash", async (req, res) => {
  const { apikey, hash } = req.params;
  const magnet = `magnet:?xt=urn:btih:${hash}`;

  try {
    // Adım A: Magneti AllDebrid'e gönder
    const uploadRes = await axios.get("https://api.alldebrid.com/v4/magnet/upload", {
      params: { agent: AGENT, apikey, "magnets[]": magnet }
    });

    const uploaded = uploadRes.data?.data?.magnets?.[0];
    if (!uploaded || uploaded.error) {
      return res.status(400).send("AllDebrid magnet yükleme hatası.");
    }

    // Adım B: Magnet içindeki dosya listesini al
    const statusRes = await axios.get("https://api.alldebrid.com/v4/magnet/status", {
      params: { agent: AGENT, apikey, id: uploaded.id }
    });

    const rawMagnet = statusRes.data?.data?.magnets;
    const magnetInfo = Array.isArray(rawMagnet) ? rawMagnet[0] : rawMagnet;
    const links = magnetInfo?.links || [];

    if (links.length === 0) {
      return res.status(404).send("Dosya henüz önbellekte hazır değil.");
    }

    // En büyük boyutlu dosyayı (ana video dosyasını) seç
    const videoFile = links.sort((a, b) => (b.size || 0) - (a.size || 0))[0];

    // Adım C: Linkin kilidini aç ve doğrudan HTTP akış URL'si al
    const unlockRes = await axios.get("https://api.alldebrid.com/v4/link/unlock", {
      params: { agent: AGENT, apikey, link: videoFile.link }
    });

    const directStreamUrl = unlockRes.data?.data?.link;
    if (!directStreamUrl) {
      return res.status(500).send("AllDebrid akış linki oluşturulamadı.");
    }

    // Nuvio oynatıcısını doğrudan video akışına yönlendir
    return res.redirect(302, directStreamUrl);
  } catch (err) {
    console.error("AllDebrid çözümleme hatası:", err.response?.data || err.message);
    return res.status(500).send("AllDebrid bağlantı hatası.");
  }
});

app.listen(PORT, () => {
  console.log(`Sunucu ${PORT} portunda çalışıyor.`);
});