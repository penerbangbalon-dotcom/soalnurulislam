// Netlify Function: generate-soal
// Menerima { mapel, program, topik, tingkat_kesulitan, komposisi, hindari?, bagian? }
// komposisi = [{ jenis: 'pilihan_ganda', jumlah: 15 }, { jenis:'isian_singkat', jumlah:5 }, { jenis:'essay', jumlah:5 }]
// Mengembalikan array soal draft (belum masuk bank soal, guru harus review dulu).
//
// MULTI-PROVIDER DENGAN CADANGAN OTOMATIS
// Urutan default: Gemini (beberapa model) -> Groq -> Cerebras -> Mistral -> OpenRouter.
// Provider yang API key-nya tidak diisi otomatis dilewati, jadi cukup isi key yang kamu punya
// (minimal GEMINI_API_KEY ATAU salah satu key lain). Kalau satu provider/model gagal
// (overload 503, limit 429, model tidak ada, dsb), function langsung pindah ke berikutnya.
//
// Environment variables (Netlify -> Site configuration -> Environment variables):
//   GEMINI_API_KEY       Google AI Studio  (https://aistudio.google.com/apikey)
//   GROQ_API_KEY         Groq              (https://console.groq.com/keys)        - gratis, sangat cepat
//   CEREBRAS_API_KEY     Cerebras          (https://cloud.cerebras.ai)            - gratis, sangat cepat
//   MISTRAL_API_KEY      Mistral           (https://console.mistral.ai)            - tier gratis "Experiment"
//   OPENROUTER_API_KEY   OpenRouter        (https://openrouter.ai/keys)            - model ":free"
// Opsional:
//   AI_PROVIDER_ORDER    mis. "groq,gemini,openrouter" (ubah urutan / matikan provider tertentu)
//   GEMINI_MODEL         model utama Gemini (default gemini-3.6-flash)
//   GEMINI_FALLBACK_MODELS  model Gemini cadangan, dipisah koma (default gemini-3.5-flash-lite,gemini-2.5-flash)
//   GROQ_MODEL / CEREBRAS_MODEL / MISTRAL_MODEL / OPENROUTER_MODEL   override nama model
//   AI_BUDGET_MS         batas total waktu satu request (default 24000 ms)
// Nama model provider gratis sering berganti — kalau ada yang 404, cukup ganti lewat env var di atas.

const JENIS_VALID = ['pilihan_ganda', 'essay', 'isian_singkat'];
const URUT_JENIS = { pilihan_ganda: 0, isian_singkat: 1, essay: 2 };

const BUDGET_MS = parseInt(process.env.AI_BUDGET_MS, 10) || 24000;
const daftarKoma = (v, def) => String(v || def || '').split(',').map((x) => x.trim()).filter(Boolean);

// ---------- Definisi provider ----------
// Tiap kandidat = { provider, model, jenis: 'gemini' | 'openai', ... }
function bangunKandidat() {
  const env = process.env;
  const peta = {
    gemini: () => {
      if (!env.GEMINI_API_KEY) return [];
      const models = [env.GEMINI_MODEL || 'gemini-3.6-flash', ...daftarKoma(env.GEMINI_FALLBACK_MODELS, 'gemini-3.5-flash-lite,gemini-2.5-flash')];
      return [...new Set(models)].map((m) => ({ provider: 'gemini', model: m, jenis: 'gemini', apiKey: env.GEMINI_API_KEY }));
    },
    groq: () => (env.GROQ_API_KEY || env.GROOQ_API_KEY)
      ? [{ provider: 'groq', model: env.GROQ_MODEL || 'openai/gpt-oss-120b', jenis: 'openai', url: 'https://api.groq.com/openai/v1/chat/completions', apiKey: env.GROQ_API_KEY || env.GROOQ_API_KEY }]
      : [],
    cerebras: () => env.CEREBRAS_API_KEY
      ? [{ provider: 'cerebras', model: env.CEREBRAS_MODEL || 'gpt-oss-120b', jenis: 'openai', url: 'https://api.cerebras.ai/v1/chat/completions', apiKey: env.CEREBRAS_API_KEY, konteksKecil: true }]
      : [],
    mistral: () => env.MISTRAL_API_KEY
      ? [{ provider: 'mistral', model: env.MISTRAL_MODEL || 'mistral-small-latest', jenis: 'openai', url: 'https://api.mistral.ai/v1/chat/completions', apiKey: env.MISTRAL_API_KEY }]
      : [],
    openrouter: () => env.OPENROUTER_API_KEY
      ? [{ provider: 'openrouter', model: env.OPENROUTER_MODEL || 'openrouter/free', jenis: 'openai', url: 'https://openrouter.ai/api/v1/chat/completions', apiKey: env.OPENROUTER_API_KEY, headerTambahan: { 'X-Title': 'NUSA PKBM' } }]
      : [],
  };
  const urutan = daftarKoma(env.AI_PROVIDER_ORDER, 'gemini,groq,cerebras,mistral,openrouter');
  return urutan.flatMap((p) => (peta[p] ? peta[p]() : []));
}

// ---------- Kategori error ----------
// 'sementara' = server sibuk (503/5xx/timeout) -> boleh coba ulang 1x pada kandidat yang sama.
// 'limit'     = kuota/rate limit (429)         -> jangan diulang, langsung pindah.
// 'lainnya'   = key salah, model tidak ada, format ditolak, dsb -> langsung pindah.
const PESAN_SIBUK = /overloaded|high demand|unavailable|try again later|temporarily/i;
const PESAN_LIMIT = /quota|rate.?limit|resource_exhausted|too many requests/i;
function kategoriError(status, message) {
  if (status === 429 || PESAN_LIMIT.test(message || '')) return 'limit';
  if (status === 503 || status === 502 || status === 504 || status === 500 || status === 408 || status === 0 || PESAN_SIBUK.test(message || '')) return 'sementara';
  return 'lainnya';
}

class ErrorAI extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function fetchDenganTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } catch (e) {
    if (e.name === 'AbortError') throw new ErrorAI(408, 'Waktu tunggu habis');
    throw new ErrorAI(0, e.message || 'Gagal terhubung');
  } finally {
    clearTimeout(t);
  }
}

// ---------- Panggilan per jenis provider ----------
async function panggilGemini(k, promptText, totalSoal, ms, ekstra) {
  const generationConfig = {
    temperature: (ekstra && ekstra.temperature != null) ? ekstra.temperature : 0.7,
    maxOutputTokens: (ekstra && ekstra.tokens) || Math.min(32768, Math.max(2048, totalSoal * 380 + 1000)),
    responseMimeType: 'application/json',
    responseSchema: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          pertanyaan: { type: 'STRING' },
          jenis: { type: 'STRING', enum: JENIS_VALID },
          tingkat_kesulitan: { type: 'STRING' },
          opsi_a: { type: 'STRING' }, opsi_b: { type: 'STRING' }, opsi_c: { type: 'STRING' },
          opsi_d: { type: 'STRING' }, opsi_e: { type: 'STRING' },
          kunci_jawaban: { type: 'STRING' },
          tp_kode: { type: 'STRING' },
          cp_kode: { type: 'STRING' },
        },
        required: ['pertanyaan', 'jenis', 'kunci_jawaban'],
      },
    },
  };
  if (ekstra && ekstra.schema) generationConfig.responseSchema = ekstra.schema;
  // Pengaturan "thinking" berbeda antar generasi model Gemini
  if (/gemini-3/i.test(k.model)) generationConfig.thinkingConfig = { thinkingLevel: 'low' };
  else if (/gemini-2\.5-flash/i.test(k.model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };

  const res = await fetchDenganTimeout(
    `https://generativelanguage.googleapis.com/v1beta/models/${k.model}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': k.apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: promptText }, ...((ekstra && ekstra.gambarList) ? ekstra.gambarList : (ekstra && ekstra.gambar) ? [ekstra.gambar] : []).map((g) => ({ inlineData: { mimeType: g.mime, data: g.data } }))] }],
        generationConfig,
      }),
    },
    ms
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ErrorAI(res.status, data?.error?.message || `Gemini error (${res.status})`);
  return data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
}

async function panggilOpenAICompat(k, promptText, totalSoal, ms, ekstra) {
  const body = {
    model: k.model,
    messages: [
      { role: 'system', content: (ekstra && ekstra.sistem) || 'Kamu asisten pembuat soal ujian. Balas HANYA dengan JSON valid, tanpa teks lain.' },
      { role: 'user', content: promptText },
    ],
    temperature: (ekstra && ekstra.temperature != null) ? ekstra.temperature : 0.7,
    max_tokens: (ekstra && ekstra.tokens)
      ? Math.min(k.konteksKecil ? 6000 : 8000, ekstra.tokens)
      : Math.min(k.konteksKecil ? 6000 : 8000, Math.max(1500, totalSoal * 380 + 800)),
    response_format: { type: 'json_object' },
  };
  if (/gpt-oss/i.test(k.model)) body.reasoning_effort = 'low';

  const res = await fetchDenganTimeout(
    k.url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${k.apiKey}`, ...(k.headerTambahan || {}) },
      body: JSON.stringify(body),
    },
    ms
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ErrorAI(res.status, data?.error?.message || data?.message || `${k.provider} error (${res.status})`);
  return data?.choices?.[0]?.message?.content || '';
}

// ---------- Parsing & pembersihan hasil ----------
function ekstrakArray(raw) {
  let t = String(raw || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let parsed;
  try {
    parsed = JSON.parse(t);
  } catch (e) {
    const a = t.indexOf('['), b = t.lastIndexOf(']');
    const c = t.indexOf('{'), d = t.lastIndexOf('}');
    if (a !== -1 && b > a && (c === -1 || a < c)) parsed = JSON.parse(t.slice(a, b + 1));
    else if (c !== -1 && d > c) parsed = JSON.parse(t.slice(c, d + 1));
    else throw new Error('Bukan JSON');
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.soal)) return parsed.soal;
    const arr = Object.values(parsed).find((v) => Array.isArray(v));
    if (arr) return arr;
  }
  throw new Error('Struktur JSON tidak dikenali');
}

function bersihkanSoal(arr, tingkatDefault) {
  return (arr || [])
    .filter((s) => s && s.pertanyaan && JENIS_VALID.includes(s.jenis))
    .map((s) => {
      const pg = s.jenis === 'pilihan_ganda';
      let kunci = String(s.kunci_jawaban == null ? '' : s.kunci_jawaban).trim();
      if (pg) { const m = kunci.match(/^[A-Ea-e]/); kunci = m ? m[0].toUpperCase() : kunci; }
      return {
        pertanyaan: String(s.pertanyaan).trim(),
        jenis: s.jenis,
        tingkat_kesulitan: s.tingkat_kesulitan || tingkatDefault,
        opsi_a: pg ? s.opsi_a || null : null,
        opsi_b: pg ? s.opsi_b || null : null,
        opsi_c: pg ? s.opsi_c || null : null,
        opsi_d: pg ? s.opsi_d || null : null,
        opsi_e: pg ? s.opsi_e || null : null,
        kunci_jawaban: kunci,
        tp_kode: s.tp_kode ? String(s.tp_kode).trim().slice(0, 40) : null,
        cp_kode: s.cp_kode ? String(s.cp_kode).trim().slice(0, 40) : null,
      };
    })
    // Pilihan ganda tanpa minimal 2 opsi tidak berguna
    .filter((s) => s.jenis !== 'pilihan_ganda' || (s.opsi_a && s.opsi_b));
}

// =====================================================================
// MODE CP/TP: membuat Capaian Pembelajaran (CP) & Tujuan Pembelajaran (TP)
//   mode 'cp_tp' -> { mapel, program, kelas, fase, jumlah_cp, tp_per_cp, semester?, catatan? }  => { cp:[{kode,elemen,deskripsi,tp:[{kode,deskripsi,semester}]}] }
//   mode 'tp'    -> { mapel, program, kelas, fase, cp:{kode,elemen,deskripsi}, tp_per_cp, semester?, catatan?, hindari? } => { tp:[{kode,deskripsi,semester}] }
// =====================================================================
const SKEMA_TP = {
  type: 'OBJECT',
  properties: { kode: { type: 'STRING' }, deskripsi: { type: 'STRING' }, semester: { type: 'STRING' } },
  required: ['deskripsi'],
};
const SKEMA_CP_TP = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      kode: { type: 'STRING' }, elemen: { type: 'STRING' }, deskripsi: { type: 'STRING' },
      tp: { type: 'ARRAY', items: SKEMA_TP },
    },
    required: ['deskripsi', 'tp'],
  },
};
const SKEMA_TP_SAJA = { type: 'ARRAY', items: SKEMA_TP };

function bersihkanTp(arr) {
  return (arr || [])
    .filter((t) => t && String(t.deskripsi || '').trim())
    .map((t) => ({
      kode: String(t.kode || '').trim().slice(0, 30),
      deskripsi: String(t.deskripsi).trim(),
      semester: /genap/i.test(t.semester || '') ? 'Genap' : (/ganjil/i.test(t.semester || '') ? 'Ganjil' : null),
    }));
}
function bersihkanCp(arr) {
  return (arr || [])
    .filter((c) => c && String(c.deskripsi || '').trim())
    .map((c) => ({
      kode: String(c.kode || '').trim().slice(0, 30),
      elemen: String(c.elemen || '').trim().slice(0, 120),
      deskripsi: String(c.deskripsi).trim(),
      tp: bersihkanTp(c.tp),
    }))
    .filter((c) => c.tp.length);
}

async function handleCpTp(body, kandidat) {
  const mode = body.mode;
  const mapel = String(body.mapel || '').trim();
  if (!mapel) return { statusCode: 400, body: JSON.stringify({ error: 'Mapel wajib diisi' }) };
  const program = String(body.program || '').trim();
  const kelas = String(body.kelas || '').trim();
  const fase = String(body.fase || '').trim();
  const tpPerCp = Math.min(Math.max(parseInt(body.tp_per_cp, 10) || 4, 1), 8);
  const jumlahCp = Math.min(Math.max(parseInt(body.jumlah_cp, 10) || 3, 1), 6);
  const semester = /^(ganjil|genap)$/i.test(body.semester || '') ? (/genap/i.test(body.semester) ? 'Genap' : 'Ganjil') : '';
  const catatan = String(body.catatan || '').slice(0, 1500);

  const identitas = `Mata pelajaran: ${mapel}\nJenjang: ${program || 'Paket B/C'}${kelas ? `, Kelas ${kelas}` : ''}${fase ? `, Fase ${fase}` : ''} (pendidikan kesetaraan/PKBM, Kurikulum Merdeka)`;
  const aturanTp = `Aturan TP (Tujuan Pembelajaran):
- Satu kalimat operasional, diawali kata kerja ("Peserta didik dapat/mampu ..."), terukur, dan cukup spesifik sehingga bisa dibuatkan soal.
- Urutkan dari yang paling dasar ke yang lebih kompleks.
- ${semester ? `Isi field "semester" dengan "${semester}" untuk semua TP.` : 'Isi field "semester" dengan "Ganjil" untuk materi paruh awal dan "Genap" untuk materi paruh akhir.'}`;

  let teksTugas, skema, tokens, pembungkus;
  if (mode === 'cp_tp') {
    teksTugas = `Susun ${jumlahCp} Capaian Pembelajaran (CP), masing-masing mewakili satu elemen/ruang lingkup mata pelajaran, dan untuk tiap CP susun ${tpPerCp} Tujuan Pembelajaran (TP).
Aturan CP: rumuskan kompetensi akhir fase seperti yang tercantum pada Capaian Pembelajaran Kurikulum Merdeka untuk mata pelajaran dan fase ini sejauh yang kamu ketahui, dengan kata-katamu sendiri, 1-3 kalimat. Isi "elemen" dengan nama elemen/ruang lingkupnya. Jangan menyebut nomor dokumen/regulasi.
${aturanTp}
Beri "kode" CP berformat CP-1, CP-2, ... dan "kode" TP berformat 1.1, 1.2, 2.1, ... (nomor CP.nomor TP).${catatan ? `\nCakupan/materi yang harus diperhatikan:\n${catatan}` : ''}`;
    skema = SKEMA_CP_TP;
    tokens = Math.min(8000, Math.max(2048, 900 + jumlahCp * (tpPerCp * 120 + 160)));
    pembungkus = '{"cp":[{"kode":"CP-1","elemen":"","deskripsi":"","tp":[{"kode":"1.1","deskripsi":"","semester":"Ganjil"}]}]}';
  } else {
    const cp = body.cp && typeof body.cp === 'object' ? body.cp : null;
    if (!cp || !String(cp.deskripsi || '').trim()) return { statusCode: 400, body: JSON.stringify({ error: 'CP wajib diisi untuk membuat TP' }) };
    const hindari = (Array.isArray(body.hindari) ? body.hindari : []).map((x) => String(x || '').slice(0, 160)).filter(Boolean).slice(0, 30);
    teksTugas = `Susun ${tpPerCp} Tujuan Pembelajaran (TP) yang menjabarkan Capaian Pembelajaran (CP) berikut:
CP${cp.kode ? ` (${cp.kode})` : ''}${cp.elemen ? ` — elemen ${cp.elemen}` : ''}: ${String(cp.deskripsi).slice(0, 1500)}
${aturanTp}
Beri "kode" TP berformat nomor urut (mis. 1.1, 1.2).${catatan ? `\nCakupan/materi yang harus diperhatikan:\n${catatan}` : ''}${hindari.length ? `\nJANGAN mengulang TP yang sudah ada berikut:\n${hindari.map((h) => `- ${h}`).join('\n')}` : ''}`;
    skema = SKEMA_TP_SAJA;
    tokens = Math.min(6000, Math.max(1500, 700 + tpPerCp * 130));
    pembungkus = '{"tp":[{"kode":"1.1","deskripsi":"","semester":"Ganjil"}]}';
  }

  const dasar = `Kamu adalah pakar kurikulum pendidikan kesetaraan di Indonesia. Gunakan bahasa Indonesia baku.\n${identitas}\n\n${teksTugas}`;
  const promptGemini = `${dasar}\nBalas HANYA dengan JSON array sesuai skema yang diberikan, tanpa teks tambahan.`;
  const promptOpenAI = `${dasar}\nBalas HANYA dengan satu JSON object berbentuk:\n${pembungkus}\nTanpa teks tambahan, tanpa markdown/code fence.`;

  const mulai = Date.now();
  const sisaWaktu = () => BUDGET_MS - (Date.now() - mulai);
  const log = [];
  const providerKeyBermasalah = new Set();

  for (const k of kandidat) {
    if (providerKeyBermasalah.has(k.provider)) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (API key ditolak)' }); continue; }
    let percobaan = 0;
    while (percobaan < 2) {
      percobaan++;
      const sisa = sisaWaktu();
      if (sisa < 3000) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (waktu habis)' }); break; }
      try {
        const ekstra = { schema: skema, tokens };
        const raw = k.jenis === 'gemini'
          ? await panggilGemini(k, promptGemini, 0, Math.min(sisa - 500, 22000), ekstra)
          : await panggilOpenAICompat(k, promptOpenAI, 0, Math.min(sisa - 500, 22000), ekstra);
        const arr = ekstrakArray(raw);
        const hasil = mode === 'cp_tp' ? bersihkanCp(arr) : bersihkanTp(arr);
        if (!hasil.length) throw new ErrorAI(422, 'AI tidak menghasilkan CP/TP yang valid');
        log.push({ provider: k.provider, model: k.model, hasil: 'berhasil' });
        return {
          statusCode: 200,
          body: JSON.stringify({ [mode === 'cp_tp' ? 'cp' : 'tp']: hasil, provider: k.provider, model: k.model, percobaan: log }),
        };
      } catch (err) {
        const status = err.status || 0;
        const kat = err instanceof SyntaxError || /JSON|Struktur/.test(err.message) ? 'lainnya' : kategoriError(status, err.message);
        log.push({ provider: k.provider, model: k.model, hasil: `gagal (${status || 'error'}): ${String(err.message).slice(0, 120)}` });
        if (status === 401 || status === 403 || /api.?key|unauthori[sz]ed|permission.?denied|invalid.?key|authentication/i.test(err.message || '')) providerKeyBermasalah.add(k.provider);
        if (kat === 'sementara' && percobaan < 2 && sisaWaktu() > 5000) { await new Promise((r) => setTimeout(r, 800)); continue; }
        break;
      }
    }
  }
  const detail = log.filter((l) => !/^dilewati/.test(l.hasil)).map((l) => `• ${l.provider}/${l.model}: ${l.hasil}`).join('\n');
  return { statusCode: 503, body: JSON.stringify({ error: `Semua penyedia AI gagal/sibuk. Tunggu sebentar lalu coba lagi.${detail ? `\n\nDetail:\n${detail}` : ''}`, percobaan: log }) };
}


// =====================================================================
// MODE DETEKSI CP/TP DARI FILE SOAL: membaca soal ujian yang sudah dibuat (teks hasil baca Word/Excel, atau foto)
// lalu menyimpulkan CP & TP yang diukur. Bila mapel sudah punya CP/TP, AI mencocokkan dulu agar tidak dobel.
//   mode 'cp_tp_dari_soal' -> { mapel, program, kelas, fase, teks?, gambar_list?:[{mime,data}], semester?, catatan?,
//                               cp_ada?:[{kode,elemen,deskripsi,tp:[{kode,deskripsi}]}] }
//   => { cp:[{kode,elemen,deskripsi,cp_ada,tp:[{kode,deskripsi,semester,nomor_soal,tp_ada}]}] }
// Foto hanya bisa dibaca model Gemini (butuh GEMINI_API_KEY); teks bisa oleh provider mana pun.
// =====================================================================
const SKEMA_TP_SOAL = {
  type: 'OBJECT',
  properties: {
    kode: { type: 'STRING' }, deskripsi: { type: 'STRING' }, semester: { type: 'STRING' },
    nomor_soal: { type: 'STRING' }, tp_ada: { type: 'STRING' },
  },
  required: ['deskripsi'],
};
const SKEMA_CP_SOAL = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      kode: { type: 'STRING' }, elemen: { type: 'STRING' }, deskripsi: { type: 'STRING' }, cp_ada: { type: 'STRING' },
      tp: { type: 'ARRAY', items: SKEMA_TP_SOAL },
    },
    required: ['deskripsi', 'tp'],
  },
};

function bersihkanCpSoal(arr) {
  return (arr || [])
    .filter((c) => c && String(c.deskripsi || '').trim())
    .map((c) => ({
      kode: String(c.kode || '').trim().slice(0, 30),
      elemen: String(c.elemen || '').trim().slice(0, 120),
      deskripsi: String(c.deskripsi).trim(),
      cp_ada: String(c.cp_ada || '').trim().slice(0, 30),
      tp: (c.tp || [])
        .filter((t) => t && String(t.deskripsi || '').trim())
        .map((t) => ({
          kode: String(t.kode || '').trim().slice(0, 30),
          deskripsi: String(t.deskripsi).trim(),
          semester: /genap/i.test(t.semester || '') ? 'Genap' : (/ganjil/i.test(t.semester || '') ? 'Ganjil' : null),
          nomor_soal: String(t.nomor_soal || '').trim().slice(0, 60),
          tp_ada: String(t.tp_ada || '').trim().slice(0, 30),
        })),
    }))
    .filter((c) => c.tp.length);
}

async function handleCpDariSoal(body, kandidat) {
  const mapel = String(body.mapel || '').trim();
  if (!mapel) return { statusCode: 400, body: JSON.stringify({ error: 'Mapel wajib diisi' }) };
  const program = String(body.program || '').trim();
  const kelas = String(body.kelas || '').trim();
  const fase = String(body.fase || '').trim();
  const semester = /^(ganjil|genap)$/i.test(body.semester || '') ? (/genap/i.test(body.semester) ? 'Genap' : 'Ganjil') : '';
  const catatan = String(body.catatan || '').slice(0, 1000);
  const teks = String(body.teks || '').slice(0, 16000);

  const gambarList = (Array.isArray(body.gambar_list) ? body.gambar_list : [])
    .filter((g) => g && typeof g === 'object' && g.data).slice(0, 4);
  if (!teks.trim() && !gambarList.length) return { statusCode: 400, body: JSON.stringify({ error: 'Tidak ada isi soal yang dikirim.' }) };
  if (gambarList.some((g) => !/^image\/(jpeg|png|webp)$/.test(String(g.mime || '')))) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Format gambar tidak didukung (pakai JPG/PNG/WebP).' }) };
  }
  if (gambarList.reduce((a, g) => a + String(g.data).length, 0) > 4200000) {
    return { statusCode: 413, body: JSON.stringify({ error: 'Ukuran gambar terlalu besar. Kurangi jumlah foto atau kecilkan ukurannya lalu coba lagi.' }) };
  }

  const cpAda = (Array.isArray(body.cp_ada) ? body.cp_ada : []).filter((c) => c && typeof c === 'object').slice(0, 12).map((c) => ({
    kode: String(c.kode || '').slice(0, 30),
    elemen: String(c.elemen || '').slice(0, 100),
    deskripsi: String(c.deskripsi || '').slice(0, 300),
    tp: (Array.isArray(c.tp) ? c.tp : []).slice(0, 15).map((t) => ({ kode: String(t.kode || '').slice(0, 30), deskripsi: String(t.deskripsi || '').slice(0, 180) })),
  }));

  const identitas = `Mata pelajaran: ${mapel}\nJenjang: ${program || 'Paket B/C'}${kelas ? `, Kelas ${kelas}` : ''}${fase ? `, Fase ${fase}` : ''} (pendidikan kesetaraan/PKBM, Kurikulum Merdeka)`;
  const blokAda = cpAda.length
    ? `\nCP & TP yang SUDAH ada di sistem untuk mapel ini:\n${cpAda.map((c) => `${c.kode || 'CP'}${c.elemen ? ` (${c.elemen})` : ''}: ${c.deskripsi}\n${c.tp.map((t) => `  - TP ${t.kode}: ${t.deskripsi}`).join('\n')}`).join('\n')}\nAturan pencocokan:\n- Bila soal mengukur CP yang sudah ada, isi "cp_ada" dengan kode CP itu persis, dan salin "kode", "elemen", "deskripsi" CP dari data di atas.\n- Bila sebuah TP sudah tercakup oleh TP yang sudah ada, isi "tp_ada" dengan kode TP itu dan salin deskripsinya. Biarkan "tp_ada" kosong hanya untuk TP yang benar-benar baru.\n- Jangan membuat CP/TP duplikat dari yang sudah ada.`
    : '';
  const aturan = `Tugasmu: membaca SOAL UJIAN di bawah, lalu menyimpulkan Capaian Pembelajaran (CP) dan Tujuan Pembelajaran (TP) yang diukur oleh soal-soal itu.
Aturan:
- Abaikan kop, identitas, petunjuk pengerjaan, dan kunci jawaban. Kelompokkan soal menurut materi/kompetensi yang diukur.
- Tiap kelompok soal menjadi satu TP: satu kalimat operasional diawali kata kerja ("Peserta didik dapat/mampu ..."), terukur, dan HANYA berdasarkan yang benar-benar ditanyakan soal. Jangan mengarang materi yang tidak muncul di soal.
- Isi "nomor_soal" dengan nomor soal yang mengukur TP itu (mis. "1, 4, 7"); kosongkan bila nomor tidak terlihat.
- Kelompokkan TP ke dalam CP menurut elemen/ruang lingkup mata pelajaran. Tiap CP: "elemen" (nama elemen) dan "deskripsi" 1-3 kalimat kompetensi akhir fase, dengan kata-katamu sendiri, selaras dengan Capaian Pembelajaran Kurikulum Merdeka sejauh yang kamu ketahui.
- Maksimal 6 CP dan 12 TP per CP. Urutkan TP dari yang dasar ke yang kompleks. Beri "kode" CP berformat CP-1, CP-2, ... dan "kode" TP berformat 1.1, 1.2, 2.1, ... (nomor CP.nomor TP).
- ${semester ? `Isi "semester" dengan "${semester}" untuk semua TP.` : 'Isi "semester" dengan "Ganjil" untuk materi paruh awal dan "Genap" untuk materi paruh akhir.'}${blokAda}${catatan ? `\nCatatan guru:\n${catatan}` : ''}`;
  const sumber = gambarList.length
    ? `Soal ada pada lampiran (${gambarList.length} foto).${teks.trim() ? `\n\nTeks soal tambahan (hasil baca file):\n${teks}` : ''}`
    : `Isi soal (hasil baca file):\n${teks}`;
  const dasar = `Kamu adalah pakar kurikulum pendidikan kesetaraan di Indonesia. Gunakan bahasa Indonesia baku.\n${identitas}\n\n${aturan}\n\n${sumber}`;
  const promptGemini = `${dasar}\n\nBalas HANYA dengan JSON array sesuai skema yang diberikan.`;
  const promptOpenAI = `${dasar}\n\nBalas HANYA dengan satu JSON object berbentuk:\n{"cp":[{"kode":"CP-1","cp_ada":"","elemen":"","deskripsi":"","tp":[{"kode":"1.1","deskripsi":"","semester":"Ganjil","nomor_soal":"1, 2","tp_ada":""}]}]}\nTanpa teks tambahan, tanpa markdown/code fence.`;

  const pakai = gambarList.length ? kandidat.filter((k) => k.jenis === 'gemini') : kandidat;
  if (!pakai.length) return { statusCode: 500, body: JSON.stringify({ error: 'Membaca foto soal membutuhkan GEMINI_API_KEY di Environment Variables. Atau unggah soal dalam bentuk Word/Excel.' }) };

  const mulai = Date.now();
  const sisaWaktu = () => BUDGET_MS - (Date.now() - mulai);
  const log = [];
  const providerKeyBermasalah = new Set();
  for (const k of pakai) {
    if (providerKeyBermasalah.has(k.provider)) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (API key ditolak)' }); continue; }
    let percobaan = 0;
    while (percobaan < 2) {
      percobaan++;
      const sisa = sisaWaktu();
      if (sisa < 3000) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (waktu habis)' }); break; }
      try {
        const ekstra = { schema: SKEMA_CP_SOAL, tokens: 6000, temperature: 0.2, gambarList: gambarList.length ? gambarList : undefined, sistem: 'Kamu pakar kurikulum yang menyimpulkan CP dan TP dari soal ujian. Balas HANYA dengan JSON valid, tanpa teks lain.' };
        const raw = k.jenis === 'gemini'
          ? await panggilGemini(k, promptGemini, 0, Math.min(sisa - 500, 22000), ekstra)
          : await panggilOpenAICompat(k, promptOpenAI, 0, Math.min(sisa - 500, 22000), ekstra);
        const hasil = bersihkanCpSoal(ekstrakArray(raw));
        if (!hasil.length) throw new ErrorAI(422, 'AI tidak menemukan soal yang bisa dipetakan ke CP/TP di file ini');
        log.push({ provider: k.provider, model: k.model, hasil: 'berhasil' });
        return { statusCode: 200, body: JSON.stringify({ cp: hasil, provider: k.provider, model: k.model, percobaan: log }) };
      } catch (err) {
        const status = err.status || 0;
        const kat = err instanceof SyntaxError || /JSON|Struktur/.test(err.message) ? 'lainnya' : kategoriError(status, err.message);
        log.push({ provider: k.provider, model: k.model, hasil: `gagal (${status || 'error'}): ${String(err.message).slice(0, 120)}` });
        if (status === 401 || status === 403 || /api.?key|unauthori[sz]ed|permission.?denied|invalid.?key|authentication/i.test(err.message || '')) providerKeyBermasalah.add(k.provider);
        if (kat === 'sementara' && percobaan < 2 && sisaWaktu() > 5000) { await new Promise((r) => setTimeout(r, 800)); continue; }
        break;
      }
    }
  }
  const detail = log.filter((l) => !/^dilewati/.test(l.hasil)).map((l) => `• ${l.provider}/${l.model}: ${l.hasil}`).join('\n');
  return { statusCode: 503, body: JSON.stringify({ error: `Semua penyedia AI gagal/sibuk atau soal tidak terbaca. Coba lagi sebentar lagi.${detail ? `\n\nDetail:\n${detail}` : ''}`, percobaan: log }) };
}


// =====================================================================
// MODE TOPIK SOAL: menentukan kolom "topik" (label materi singkat) tiap soal dengan membaca isi soalnya.
//   mode 'topik_soal' -> { mapel, program, kelas?, soal:[{i,pertanyaan,opsi?,cp?,tp?}], topik_sudah?:[...] }  (maks 30 soal)
//   => { topik:[{i,topik}] }
// =====================================================================
const SKEMA_TOPIK = {
  type: 'ARRAY',
  items: { type: 'OBJECT', properties: { i: { type: 'INTEGER' }, topik: { type: 'STRING' } }, required: ['i', 'topik'] },
};

async function handleTopikSoal(body, kandidat) {
  const mapel = String(body.mapel || '').trim();
  if (!mapel) return { statusCode: 400, body: JSON.stringify({ error: 'Mapel wajib diisi' }) };
  const program = String(body.program || '').trim().slice(0, 40);
  const soal = (Array.isArray(body.soal) ? body.soal : [])
    .filter((s) => s && String(s.pertanyaan || '').trim())
    .slice(0, 30)
    .map((s, idx) => ({
      i: Number.isInteger(s.i) ? s.i : idx,
      pertanyaan: String(s.pertanyaan).trim().slice(0, 300),
      opsi: String(s.opsi || '').slice(0, 200),
      cp: String(s.cp || '').slice(0, 80),
      tp: String(s.tp || '').slice(0, 120),
    }));
  if (!soal.length) return { statusCode: 400, body: JSON.stringify({ error: 'Tidak ada soal yang dikirim.' }) };
  const sudah = (Array.isArray(body.topik_sudah) ? body.topik_sudah : []).map((x) => String(x || '').trim().slice(0, 60)).filter(Boolean).slice(0, 40);
  const idSah = new Set(soal.map((s) => s.i));

  const daftar = soal.map((s) => `[${s.i}] ${s.pertanyaan.replace(/\s+/g, ' ')}${s.opsi ? ` | opsi: ${s.opsi.replace(/\s+/g, ' ')}` : ''}${s.cp ? ` | CP: ${s.cp}` : ''}${s.tp ? ` | TP: ${s.tp}` : ''}`).join('\n');
  const dasar = `Kamu guru yang merapikan Bank Soal sebuah PKBM di Indonesia (${program || 'Paket B/C'}).
Mata pelajaran: ${mapel}
Tugas: untuk setiap soal, tentukan "topik" = label materi yang diukur soal itu.
Aturan:
- Singkat: 1-4 kata, huruf kapital di awal (mis. "Nama Hari", "Anggota Keluarga", "Simple Present", "Pecahan Senilai"). Tanpa titik, tanpa nomor.
- Berdasarkan isi soal, bukan menebak. Soal yang materinya sama harus memakai label yang SAMA persis.
- Bahasa label: Bahasa Indonesia, kecuali istilah bakunya memang asing (mis. nama tenses).${sudah.length ? `\n- Label yang sudah dipakai di mapel ini (pakai ulang bila materinya sama, jangan membuat varian): ${sudah.join('; ')}.` : ''}

Soal (format: [nomor] pertanyaan):
${daftar}`;
  const promptGemini = `${dasar}\n\nBalas HANYA dengan JSON array sesuai skema; field "i" = nomor di dalam kurung siku.`;
  const promptOpenAI = `${dasar}\n\nBalas HANYA dengan satu JSON object berbentuk:\n{"topik":[{"i":0,"topik":"Nama Hari"}]}\n"i" = nomor di dalam kurung siku. Tanpa teks tambahan, tanpa markdown/code fence.`;

  const mulai = Date.now();
  const sisaWaktu = () => BUDGET_MS - (Date.now() - mulai);
  const log = [];
  const providerKeyBermasalah = new Set();
  for (const k of kandidat) {
    if (providerKeyBermasalah.has(k.provider)) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (API key ditolak)' }); continue; }
    let percobaan = 0;
    while (percobaan < 2) {
      percobaan++;
      const sisa = sisaWaktu();
      if (sisa < 3000) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (waktu habis)' }); break; }
      try {
        const ekstra = { schema: SKEMA_TOPIK, tokens: 2500, temperature: 0.1, sistem: 'Kamu asisten yang memberi label topik pada soal ujian. Balas HANYA dengan JSON valid, tanpa teks lain.' };
        const raw = k.jenis === 'gemini'
          ? await panggilGemini(k, promptGemini, 0, Math.min(sisa - 500, 22000), ekstra)
          : await panggilOpenAICompat(k, promptOpenAI, 0, Math.min(sisa - 500, 22000), ekstra);
        const hasil = ekstrakArray(raw)
          .map((r) => ({ i: parseInt(r && r.i, 10), topik: String((r && r.topik) || '').replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim().slice(0, 80) }))
          .filter((r) => idSah.has(r.i) && r.topik);
        if (!hasil.length) throw new ErrorAI(422, 'AI tidak menghasilkan topik yang valid');
        log.push({ provider: k.provider, model: k.model, hasil: 'berhasil' });
        return { statusCode: 200, body: JSON.stringify({ topik: hasil, provider: k.provider, model: k.model, percobaan: log }) };
      } catch (err) {
        const status = err.status || 0;
        const kat = err instanceof SyntaxError || /JSON|Struktur/.test(err.message) ? 'lainnya' : kategoriError(status, err.message);
        log.push({ provider: k.provider, model: k.model, hasil: `gagal (${status || 'error'}): ${String(err.message).slice(0, 120)}` });
        if (status === 401 || status === 403 || /api.?key|unauthori[sz]ed|permission.?denied|invalid.?key|authentication/i.test(err.message || '')) providerKeyBermasalah.add(k.provider);
        if (kat === 'sementara' && percobaan < 2 && sisaWaktu() > 5000) { await new Promise((r) => setTimeout(r, 800)); continue; }
        break;
      }
    }
  }
  const detail = log.filter((l) => !/^dilewati/.test(l.hasil)).map((l) => `• ${l.provider}/${l.model}: ${l.hasil}`).join('\n');
  return { statusCode: 503, body: JSON.stringify({ error: `Semua penyedia AI gagal/sibuk. Coba lagi sebentar lagi.${detail ? `\n\nDetail:\n${detail}` : ''}`, percobaan: log }) };
}


// =====================================================================
// MODE IMPOR JADWAL: membaca jadwal ujian dari teks (hasil baca Excel/Word) atau foto/PDF.
//   mode 'impor_jadwal' -> { program, kelas_tersedia:['X','XI','XII'], tahun, mapel?:[nama...], teks? , gambar?:{mime,data(base64)} }
//   => { baris:[{ tanggal:'YYYY-MM-DD'|'', hari, jam, mapel, kelas:'X, XI'|'SEMUA', keterangan }] }
// Foto/PDF hanya bisa dibaca oleh model Gemini (butuh GEMINI_API_KEY); teks bisa oleh provider mana pun.
// =====================================================================
const SKEMA_JADWAL = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      tanggal: { type: 'STRING' }, hari: { type: 'STRING' }, jam: { type: 'STRING' },
      mapel: { type: 'STRING' }, kelas: { type: 'STRING' }, keterangan: { type: 'STRING' },
    },
    required: ['mapel'],
  },
};

function bersihkanJadwal(arr) {
  return (arr || [])
    .filter((r) => r && String(r.mapel || '').trim())
    .map((r) => {
      const tgl = String(r.tanggal || '').trim();
      return {
        tanggal: /^\d{4}-\d{2}-\d{2}$/.test(tgl) ? tgl : '',
        hari: String(r.hari || '').trim().slice(0, 20),
        jam: String(r.jam || '').trim().slice(0, 40),
        mapel: String(r.mapel).trim().slice(0, 120),
        kelas: String(r.kelas || '').trim().slice(0, 60),
        keterangan: String(r.keterangan || '').trim().slice(0, 120),
      };
    })
    .slice(0, 200);
}

async function handleImporJadwal(body, kandidat) {
  const teks = String(body.teks || '').slice(0, 14000);
  const g = body.gambar && typeof body.gambar === 'object' && body.gambar.data ? body.gambar : null;
  if (!teks.trim() && !g) return { statusCode: 400, body: JSON.stringify({ error: 'Tidak ada isi jadwal yang dikirim.' }) };
  if (g) {
    if (!/^(image\/(jpeg|png|webp)|application\/pdf)$/.test(String(g.mime || ''))) return { statusCode: 400, body: JSON.stringify({ error: 'Format gambar tidak didukung (pakai JPG/PNG/WebP atau PDF).' }) };
    if (String(g.data).length > 4200000) return { statusCode: 413, body: JSON.stringify({ error: 'Ukuran file terlalu besar. Kecilkan foto/PDF lalu coba lagi.' }) };
  }
  const program = String(body.program || '').trim().slice(0, 20);
  const kelasTersedia = (Array.isArray(body.kelas_tersedia) ? body.kelas_tersedia : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 6);
  const tahun = /^\d{4}$/.test(String(body.tahun || '')) ? String(body.tahun) : String(new Date().getFullYear());
  const mapelDikenal = (Array.isArray(body.mapel) ? body.mapel : []).map((x) => String(x || '').trim().slice(0, 80)).filter(Boolean).slice(0, 60);

  const aturan = `Kamu membaca JADWAL UJIAN sebuah sekolah/PKBM di Indonesia${program ? ` (${program})` : ''} dan mengubahnya menjadi data terstruktur.
Ambil setiap mata pelajaran yang diujikan sebagai satu baris dengan field:
- tanggal: format YYYY-MM-DD. Bila tahun tidak tertulis, pakai tahun ${tahun}. Bila hanya hari yang tertulis tanpa tanggal, kosongkan tanggal.
- hari: nama hari (Senin, Selasa, ...) bila ada.
- jam: persis seperti tertulis (mis. "07.30 - 09.30"). Kosongkan bila tidak ada.
- mapel: nama mata pelajaran persis seperti tertulis.
- kelas: kelas yang mengikuti mapel itu, angka Romawi dipisah koma (mis. "X, XI")${kelasTersedia.length ? `; kelas yang mungkin: ${kelasTersedia.join(', ')}` : ''}. Angka biasa diubah ke Romawi (10=X, 11=XI, 12=XII, 7=VII, 8=VIII, 9=IX). Bila jadwal berlaku untuk semua kelas atau kelas tidak disebut, isi "SEMUA".
- keterangan: ruang/catatan lain bila ada, selain itu kosongkan.
Aturan penting:
- Bila jadwal berbentuk matriks (kolom per kelas, atau satu sel berisi beberapa mapel untuk kelas berbeda pada jam yang sama), buat baris TERPISAH untuk tiap mapel beserta kelasnya masing-masing.
- Bila sel tanggal digabung untuk beberapa baris, ulangi tanggal itu pada tiap baris.
- Abaikan judul, tanda tangan, istirahat, dan teks yang bukan jadwal. Jangan mengarang data yang tidak ada.${mapelDikenal.length ? `\n- Nama mapel yang dikenal di sistem (gunakan penulisan ini bila jelas sama): ${mapelDikenal.join('; ')}.` : ''}`;
  const sumber = g ? 'Jadwal ada pada lampiran (foto/PDF).' : `Isi jadwal (hasil baca file, kolom dipisah tab):\n${teks}`;
  const promptGemini = `${aturan}\n\n${sumber}\n\nBalas HANYA dengan JSON array sesuai skema yang diberikan.`;
  const promptOpenAI = `${aturan}\n\n${sumber}\n\nBalas HANYA dengan satu JSON object berbentuk:\n{"baris":[{"tanggal":"","hari":"","jam":"","mapel":"","kelas":"SEMUA","keterangan":""}]}\nTanpa teks tambahan, tanpa markdown/code fence.`;

  const pakai = g ? kandidat.filter((k) => k.jenis === 'gemini') : kandidat;
  if (!pakai.length) return { statusCode: 500, body: JSON.stringify({ error: 'Membaca foto/PDF membutuhkan GEMINI_API_KEY di Environment Variables. Atau unggah jadwal dalam bentuk Excel/Word.' }) };

  const mulai = Date.now();
  const sisaWaktu = () => BUDGET_MS - (Date.now() - mulai);
  const log = [];
  const providerKeyBermasalah = new Set();
  for (const k of pakai) {
    if (providerKeyBermasalah.has(k.provider)) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (API key ditolak)' }); continue; }
    let percobaan = 0;
    while (percobaan < 2) {
      percobaan++;
      const sisa = sisaWaktu();
      if (sisa < 3000) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (waktu habis)' }); break; }
      try {
        const ekstra = { schema: SKEMA_JADWAL, tokens: 6000, temperature: 0.1, gambar: g || undefined, sistem: 'Kamu asisten yang mengekstrak jadwal ujian dari dokumen. Balas HANYA dengan JSON valid, tanpa teks lain.' };
        const raw = k.jenis === 'gemini'
          ? await panggilGemini(k, promptGemini, 0, Math.min(sisa - 500, 22000), ekstra)
          : await panggilOpenAICompat(k, promptOpenAI, 0, Math.min(sisa - 500, 22000), ekstra);
        const hasil = bersihkanJadwal(ekstrakArray(raw));
        if (!hasil.length) throw new ErrorAI(422, 'AI tidak menemukan jadwal di file ini');
        log.push({ provider: k.provider, model: k.model, hasil: 'berhasil' });
        return { statusCode: 200, body: JSON.stringify({ baris: hasil, provider: k.provider, model: k.model, percobaan: log }) };
      } catch (err) {
        const status = err.status || 0;
        const kat = err instanceof SyntaxError || /JSON|Struktur/.test(err.message) ? 'lainnya' : kategoriError(status, err.message);
        log.push({ provider: k.provider, model: k.model, hasil: `gagal (${status || 'error'}): ${String(err.message).slice(0, 120)}` });
        if (status === 401 || status === 403 || /api.?key|unauthori[sz]ed|permission.?denied|invalid.?key|authentication/i.test(err.message || '')) providerKeyBermasalah.add(k.provider);
        if (kat === 'sementara' && percobaan < 2 && sisaWaktu() > 5000) { await new Promise((r) => setTimeout(r, 800)); continue; }
        break;
      }
    }
  }
  const detail = log.filter((l) => !/^dilewati/.test(l.hasil)).map((l) => `• ${l.provider}/${l.model}: ${l.hasil}`).join('\n');
  return { statusCode: 503, body: JSON.stringify({ error: `Semua penyedia AI gagal/sibuk atau jadwal tidak terbaca. Coba lagi sebentar lagi.${detail ? `\n\nDetail:\n${detail}` : ''}`, percobaan: log }) };
}


// =====================================================================
// MODE IMPOR SOAL: mengubah soal yang SUDAH ADA (Word/PDF/Excel bentuk bebas/foto) menjadi format Bank Soal.
//   mode 'impor_soal' -> { mapel, program, teks? , gambar?:{mime,data}, kunci_dokumen?, tebak_kunci?, bagian? }
//   => { soal:[{ nomor, jenis, pertanyaan, opsi_a..opsi_e, kunci_jawaban, pembahasan }], dilewati }
// Ini EKSTRAKSI, bukan membuat soal baru: isi soal tidak boleh diubah.
// =====================================================================
const SKEMA_IMPOR_SOAL = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      nomor: { type: 'STRING' },
      jenis: { type: 'STRING', enum: JENIS_VALID },
      pertanyaan: { type: 'STRING' },
      opsi_a: { type: 'STRING' }, opsi_b: { type: 'STRING' }, opsi_c: { type: 'STRING' },
      opsi_d: { type: 'STRING' }, opsi_e: { type: 'STRING' },
      kunci_jawaban: { type: 'STRING' },
      pembahasan: { type: 'STRING' },
      kotak_gambar: { type: 'ARRAY', items: { type: 'INTEGER' } },
    },
    required: ['pertanyaan', 'jenis'],
  },
};

// kotak_gambar = [ymin, xmin, ymax, xmax] skala 0-1000 (gambar/diagram milik soal pada FOTO). Dibuang bila tidak masuk akal.
function bersihkanKotak(k) {
  if (!Array.isArray(k) || k.length !== 4) return null;
  const v = k.map((x) => Math.round(Number(x)));
  if (v.some((x) => !Number.isFinite(x))) return null;
  const [y0, x0, y1, x1] = v.map((x) => Math.max(0, Math.min(1000, x)));
  if (y1 - y0 < 25 || x1 - x0 < 25) return null;
  if ((y1 - y0) * (x1 - x0) > 900000) return null; // hampir seluruh halaman: bukan gambar soal
  return [y0, x0, y1, x1];
}

function bersihkanImporSoal(arr) {
  let dilewati = 0;
  const soal = [];
  (arr || []).forEach((s) => {
    if (!s || !String(s.pertanyaan || '').trim() || !JENIS_VALID.includes(s.jenis)) { dilewati++; return; }
    const pg = s.jenis === 'pilihan_ganda';
    const opsi = (k) => {
      if (!pg || s['opsi_' + k] == null) return null;
      const t = String(s['opsi_' + k]).trim().replace(new RegExp('^\\(?' + k + '[\\.\\)]\\s+', 'i'), '');
      return t || null;
    };
    if (pg && (!opsi('a') || !opsi('b'))) { dilewati++; return; }
    let kunci = String(s.kunci_jawaban == null ? '' : s.kunci_jawaban).trim();
    if (pg) { const m = kunci.match(/^\(?([A-Ea-e])\b/); kunci = m ? m[1].toUpperCase() : ''; }
    soal.push({
      nomor: String(s.nomor == null ? '' : s.nomor).trim().slice(0, 10),
      jenis: s.jenis,
      pertanyaan: String(s.pertanyaan).trim(),
      opsi_a: opsi('a'), opsi_b: opsi('b'), opsi_c: opsi('c'), opsi_d: opsi('d'), opsi_e: opsi('e'),
      kunci_jawaban: kunci,
      pembahasan: s.pembahasan && String(s.pembahasan).trim() ? String(s.pembahasan).trim() : null,
      kotak_gambar: bersihkanKotak(s.kotak_gambar),
    });
  });
  return { soal: soal.slice(0, 80), dilewati };
}

async function handleImporSoal(body, kandidat) {
  const teks = String(body.teks || '').slice(0, 16000);
  const kunciDok = String(body.kunci_dokumen || '').slice(0, 6000);
  const g = body.gambar && typeof body.gambar === 'object' && body.gambar.data ? body.gambar : null;
  if (!teks.trim() && !g) return { statusCode: 400, body: JSON.stringify({ error: 'Tidak ada isi soal yang dikirim.' }) };
  if (g) {
    if (!/^(image\/(jpeg|png|webp)|application\/pdf)$/.test(String(g.mime || ''))) return { statusCode: 400, body: JSON.stringify({ error: 'Format gambar tidak didukung (pakai JPG/PNG/WebP atau PDF).' }) };
    if (String(g.data).length > 4300000) return { statusCode: 413, body: JSON.stringify({ error: 'Ukuran file terlalu besar. Kecilkan foto/PDF lalu coba lagi.' }) };
  }
  const mapel = String(body.mapel || '').trim().slice(0, 100);
  const program = String(body.program || '').trim().slice(0, 40);
  const tebak = body.tebak_kunci === true;
  const bagian = String(body.bagian || '').trim().slice(0, 30);
  const mintaKotak = body.minta_kotak_gambar === true && !!g && /^image\//.test(String(g.mime || ''));

  const aturan = `Kamu membantu guru memindahkan SOAL UJIAN YANG SUDAH ADA ke format bank soal${mapel ? ` untuk mata pelajaran ${mapel}` : ''}${program ? ` (${program})` : ''}. Ini EKSTRAKSI, bukan membuat soal baru.${bagian ? ` Ini bagian ${bagian} dari dokumen.` : ''}
Aturan:
- Ambil SETIAP soal yang ada, urut seperti di dokumen. JANGAN mengubah isi, makna, angka, atau bahasa soal. Perbaiki hanya salah ketik/OCR yang jelas. Jangan menambah soal baru.
- jenis: "pilihan_ganda" bila ada pilihan jawaban (A-E); "isian_singkat" bila soal berupa isian/titik-titik dengan jawaban pendek; "essay" bila soal uraian.
- pilihan_ganda: isi opsi_a sampai opsi_e (opsi_e boleh kosong) TANPA huruf/nomor awalan seperti "A." atau "b)". kunci_jawaban berupa SATU HURUF (A-E).
- isian_singkat: kunci_jawaban berisi jawaban benar; jika ada beberapa jawaban yang sama-sama benar pisahkan dengan tanda "|".
- essay: kunci_jawaban berisi pedoman/jawaban bila ada di dokumen, jika tidak ada kosongkan.
- Kunci jawaban: ${kunciDok ? 'gunakan KUNCI JAWABAN DOKUMEN di bawah, cocokkan berdasarkan nomor soal.' : 'ambil dari dokumen bila tertulis (mis. tabel kunci, tanda jawaban benar, atau teks tebal/bergaris bawah pada pilihan yang benar).'} ${tebak ? 'Bila kunci tidak tertulis sama sekali, tentukan jawaban yang paling tepat dengan hati-hati.' : 'Bila kunci tidak tertulis, KOSONGKAN kunci_jawaban (jangan menebak).'}
- pembahasan: isi hanya bila dokumen memuatnya, selain itu kosongkan.
- nomor: nomor soal seperti tertulis di dokumen (angka saja).
- Bila beberapa soal merujuk pada satu teks bacaan/wacana/tabel/data yang sama, sertakan teks itu di awal pertanyaan setiap soal yang merujuknya, supaya setiap soal berdiri sendiri.
- RUMUS: tulis SEMUA ekspresi matematika/sains dengan LaTeX di antara tanda $, baik pada pertanyaan MAUPUN pada setiap pilihan jawaban: variabel, persamaan, fungsi, pecahan, pangkat, akar, koordinat, vektor, matriks, derajat, himpunan, simbol (mis. $y = x - 7$, $y' = 2x + 4$, $A'(12,15)$, $\\frac{1}{2}$, $x^2$, $\\sqrt{3}$, $30^\\circ$, $T\\begin{pmatrix}2\\\\3\\end{pmatrix}$, $\\times$). Satu rumus = satu pasang $...$. Angka biasa dalam kalimat dan teks bahasa Indonesia tanpa $. Teks yang sudah berformat $...$ biarkan. Salin angka, tanda minus, dan indeks/pangkat persis seperti di sumber; periksa ulang agar tidak tertukar.
- Penanda "[gambar]" berarti ada gambar/diagram pada dokumen asli yang tidak ikut terbaca: pertahankan penanda itu pada pertanyaan agar guru menambahkan gambarnya. Pada foto/PDF, bila soal memerlukan gambar, tulis "[gambar: deskripsi singkat]" di akhir pertanyaan.${mintaKotak ? `
- KOTAK GAMBAR (khusus foto): bila sebuah soal memiliki gambar, diagram, grafik, bangun geometri, peta, atau tabel berbentuk gambar yang menjadi bagian soal, isi kotak_gambar dengan kotak pembatas gambar itu pada foto: [ymin, xmin, ymax, xmax], bilangan bulat skala 0-1000 (0,0 = pojok kiri atas foto; 1000,1000 = pojok kanan bawah). Kotak hanya memuat gambarnya (tanpa teks pertanyaan, nomor, dan pilihan jawaban) dengan margin kecil. Bila kotak_gambar terisi, JANGAN tulis penanda [gambar] pada pertanyaan. Soal tanpa gambar: kosongkan kotak_gambar. Teks, rumus, dan pilihan jawaban tetap ditulis sebagai teks.` : ''}
- Soal yang terpotong di tepi foto/halaman (pertanyaan atau pilihan jawabannya tidak lengkap) jangan diambil; soal itu akan terbaca utuh pada bagian lain.
- Abaikan judul, identitas sekolah, petunjuk umum pengerjaan, header/footer, dan nomor halaman. Bila bagian ini tidak berisi soal, kembalikan daftar kosong.
- Awalan "▪"/"•" hanya penanda daftar bernomor otomatis; bukan bagian isi.`;
  const sumber = g ? 'Soal ada pada lampiran (foto/PDF).' : `Isi dokumen:\n${teks}`;
  const kunciBlok = kunciDok ? `\n\nKUNCI JAWABAN DOKUMEN:\n${kunciDok}` : '';
  const promptGemini = `${aturan}\n\n${sumber}${kunciBlok}\n\nBalas HANYA dengan JSON array sesuai skema yang diberikan.`;
  const promptOpenAI = `${aturan}\n\n${sumber}${kunciBlok}\n\nBalas HANYA dengan satu JSON object berbentuk:\n{"soal":[{"nomor":"1","jenis":"pilihan_ganda","pertanyaan":"","opsi_a":"","opsi_b":"","opsi_c":"","opsi_d":"","opsi_e":"","kunci_jawaban":"","pembahasan":""}]}\nTanpa teks tambahan, tanpa markdown/code fence.`;

  const pakai = g ? kandidat.filter((k) => k.jenis === 'gemini') : kandidat;
  if (!pakai.length) return { statusCode: 500, body: JSON.stringify({ error: 'Membaca foto/PDF membutuhkan GEMINI_API_KEY di Environment Variables. Atau unggah soal dalam bentuk Word/Excel.' }) };

  const mulai = Date.now();
  const sisaWaktu = () => BUDGET_MS - (Date.now() - mulai);
  const log = [];
  const providerKeyBermasalah = new Set();
  for (const k of pakai) {
    if (providerKeyBermasalah.has(k.provider)) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (API key ditolak)' }); continue; }
    let percobaan = 0;
    while (percobaan < 2) {
      percobaan++;
      const sisa = sisaWaktu();
      if (sisa < 3000) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (waktu habis)' }); break; }
      try {
        const ekstra = { schema: SKEMA_IMPOR_SOAL, tokens: 9000, temperature: 0.1, gambar: g || undefined, sistem: 'Kamu asisten yang memindahkan soal ujian dari dokumen ke format terstruktur tanpa mengubah isinya. Balas HANYA dengan JSON valid, tanpa teks lain.' };
        const raw = k.jenis === 'gemini'
          ? await panggilGemini(k, promptGemini, 0, Math.min(sisa - 500, 22000), ekstra)
          : await panggilOpenAICompat(k, promptOpenAI, 0, Math.min(sisa - 500, 22000), ekstra);
        const hasil = bersihkanImporSoal(ekstrakArray(raw));
        log.push({ provider: k.provider, model: k.model, hasil: 'berhasil' });
        return { statusCode: 200, body: JSON.stringify({ soal: hasil.soal, dilewati: hasil.dilewati, provider: k.provider, model: k.model, percobaan: log }) };
      } catch (err) {
        const status = err.status || 0;
        const kat = err instanceof SyntaxError || /JSON|Struktur/.test(err.message) ? 'lainnya' : kategoriError(status, err.message);
        log.push({ provider: k.provider, model: k.model, hasil: `gagal (${status || 'error'}): ${String(err.message).slice(0, 120)}` });
        if (status === 401 || status === 403 || /api.?key|unauthori[sz]ed|permission.?denied|invalid.?key|authentication/i.test(err.message || '')) providerKeyBermasalah.add(k.provider);
        if (kat === 'sementara' && percobaan < 2 && sisaWaktu() > 5000) { await new Promise((r) => setTimeout(r, 800)); continue; }
        break;
      }
    }
  }
  const detail = log.filter((l) => !/^dilewati/.test(l.hasil)).map((l) => `• ${l.provider}/${l.model}: ${l.hasil}`).join('\n');
  return { statusCode: 503, body: JSON.stringify({ error: `Semua penyedia AI gagal/sibuk. Tunggu sebentar lalu coba lagi.${detail ? `\n\nDetail:\n${detail}` : ''}`, percobaan: log }) };
}

const { adaKonfigurasi, wajibLogin } = require('../lib/ujian-core');

// ============================================================
// LEMBAR KERJA DENGAN GAMBAR  (mode 'lembar_tugas')  — dipakai menu Kelola Tugas
//   Input : { mode:'lembar_tugas', prompt, mapel?, program?, kelas?, sertakan_gambar?:bool (bawaan true),
//             bagian?:'semua'|'gambar', instruksi? (dipakai saat bagian='gambar' agar gambar cocok dengan soal) }
//   Output: { judul, instruksi, kunci_jawaban, gambar_svg, catatan?, provider, model }
// Gambar dibuat sebagai SVG (teks), jadi jalan di SEMUA penyedia AI di atas, tajam saat dicetak, dan tidak
// memerlukan model pembuat gambar. SVG selalu dibersihkan (tanpa script/tautan luar) sebelum dikirim balik.
// ============================================================
const BUDGET_LEMBAR_MS = parseInt(process.env.AI_BUDGET_LEMBAR_MS, 10) || 45000;

// Ukuran resmi yang disisipkan ke perintah AI bila topiknya cocok, supaya gambar & kunci jawaban tidak "mengarang".
const UKURAN_RESMI = [
  { pola: /bulu\s*tangkis|badminton/i, teks: 'Bulu tangkis (BWF): panjang lapangan 13,40 m; lebar ganda 6,10 m; lebar tunggal 5,18 m (lajur samping 0,46 m di kiri dan kanan); garis servis pendek 1,98 m dari jaring; garis servis panjang untuk ganda 0,76 m dari garis belakang; garis tengah membagi dua petak servis (dari garis servis pendek sampai garis belakang); jaring tepat di tengah lapangan (6,70 m dari garis belakang). Petak servis tunggal 2,59 m x 4,72 m; petak servis ganda 3,05 m x 3,96 m. Tinggi jaring 1,55 m di tiang dan 1,524 m di tengah.' },
  { pola: /bola\s*voli|\bvoli\b|volley/i, teks: 'Bola voli: lapangan 18 m x 9 m (tiap sisi 9 m x 9 m); jaring di garis tengah; garis serang 3 m dari sumbu jaring; daerah servis selebar 9 m di belakang garis belakang. Tinggi jaring putra 2,43 m, putri 2,24 m.' },
  { pola: /bola\s*basket|\bbasket\b/i, teks: 'Bola basket (FIBA): lapangan 28 m x 15 m; lingkaran tengah berjari-jari 1,80 m; area terlarang (key) lebar 4,90 m dan panjang 5,80 m diukur dari garis akhir; garis lemparan bebas sepanjang 3,60 m, tepi terjauhnya 5,80 m dari garis akhir; garis tiga angka berjarak 6,75 m dari pusat ring; pusat ring 1,575 m dari garis akhir; tinggi ring 3,05 m.' },
  { pola: /futsal/i, teks: 'Futsal (ukuran umum): lapangan 40 m x 20 m; gawang 3 m x 2 m; titik penalti 6 m dan titik penalti kedua 10 m dari garis gawang; lingkaran tengah berjari-jari 3 m.' },
  { pola: /sepak\s*bola|sepakbola/i, teks: 'Sepak bola (FIFA): ukuran umum 105 m x 68 m; gawang 7,32 m x 2,44 m; kotak penalti 40,32 m x 16,5 m; kotak gawang 18,32 m x 5,5 m; titik penalti 11 m dari garis gawang; lingkaran tengah berjari-jari 9,15 m.' },
  { pola: /atletik|lintasan|lari\b/i, teks: 'Lintasan atletik standar 400 m: dua lurusan masing-masing 84,39 m dan dua tikungan setengah lingkaran berjari-jari 36,50 m (tepi dalam); lebar tiap lajur 1,22 m. Panjang 400 m diukur pada garis 0,30 m dari tepi dalam lajur 1 (jari-jari 36,80 m).' },
  { pola: /tenis\s*meja|pingpong|ping-pong/i, teks: 'Tenis meja: meja 2,74 m x 1,525 m, tinggi meja 76 cm; tinggi jaring 15,25 cm.' },
  { pola: /tenis\s*lapangan|\btenis\b(?!\s*meja)/i, teks: 'Tenis lapangan: panjang 23,77 m; lebar tunggal 8,23 m; lebar ganda 10,97 m; garis servis 6,40 m dari jaring; tinggi jaring 0,914 m di tengah.' },
  { pola: /takraw/i, teks: 'Sepak takraw: lapangan 13,40 m x 6,10 m; jaring di tengah; lingkaran servis berjari-jari 0,30 m; seperempat lingkaran berjari-jari 0,90 m di sudut dekat jaring.' },
];
function referensiUkuran(teks) {
  const t = String(teks || '');
  return UKURAN_RESMI.filter((u) => u.pola.test(t)).slice(0, 3).map((u) => `- ${u.teks}`).join('\n');
}

// Membersihkan SVG dari AI: hanya elemen gambar dasar. Dibuang: script, foreignObject, gambar/tautan luar, event handler.
function bersihkanSvg(s) {
  let t = String(s || '').trim();
  const a = t.search(/<svg[\s>]/i);
  const b = t.toLowerCase().lastIndexOf('</svg>');
  if (a === -1 || b === -1 || b < a) return '';
  t = t.slice(a, b + 6);
  t = t.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\s*(script|foreignObject|iframe|object|embed|image|use|style|link|audio|video|animate\w*|set)\b[\s\S]*?(?:<\/\s*\1\s*>|\/>)/gi, '')
    .replace(/<\s*\/?\s*(script|foreignObject|iframe|object|embed|image|use|style|link|audio|video|animate\w*|set)\b[^>]*>/gi, '')
    .replace(/\son\w+\s*=\s*(?:'[^']*'|"[^"]*"|[^\s>]+)/gi, '')
    .replace(/\s(?:xlink:)?href\s*=\s*(?:'[^']*'|"[^"]*"|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '')
    .replace(/url\(\s*['"]?\s*(?!#)[^)]*\)/gi, 'none');
  if (t.length < 60 || t.length > 60000) return '';
  if (!/<(rect|line|path|polyline|polygon|circle|ellipse)\b/i.test(t)) return '';
  // pastikan xmlns dan viewBox ada (viewBox diturunkan dari width/height bila perlu)
  t = t.replace(/^<svg\b([^>]*)>/i, (all, attrs) => {
    let at = attrs;
    if (!/\sxmlns\s*=/.test(' ' + at)) at += " xmlns='http://www.w3.org/2000/svg'";
    if (!/viewBox\s*=/i.test(at)) {
      const w = /\swidth\s*=\s*['"]?([\d.]+)/i.exec(at), h = /\sheight\s*=\s*['"]?([\d.]+)/i.exec(at);
      if (!w || !h) return null;
      at += ` viewBox='0 0 ${w[1]} ${h[1]}'`;
    }
    return `<svg${at}>`;
  });
  return /^<svg\b/i.test(t) ? t : '';
}

function ekstrakObjek(raw) {
  const t = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  let o;
  try {
    o = JSON.parse(t);
  } catch (e) {
    const c = t.indexOf('{'), d = t.lastIndexOf('}');
    if (c === -1 || d <= c) throw new Error('Bukan JSON');
    o = JSON.parse(t.slice(c, d + 1));
  }
  if (Array.isArray(o)) o = o[0];
  if (!o || typeof o !== 'object') throw new Error('Struktur JSON tidak dikenali');
  return o;
}

const SKEMA_LEMBAR = {
  type: 'OBJECT',
  properties: { judul: { type: 'STRING' }, instruksi: { type: 'STRING' }, kunci_jawaban: { type: 'STRING' }, gambar_svg: { type: 'STRING' } },
  required: ['judul', 'instruksi'],
};
const SKEMA_GAMBAR = { type: 'OBJECT', properties: { gambar_svg: { type: 'STRING' } }, required: ['gambar_svg'] };

const teksPolos = (v, maks) => String(v == null ? '' : v)
  .replace(/\*\*|__/g, '').replace(/^#{1,6}\s*/gm, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, maks);

async function handleLembarTugas(body, kandidat) {
  const perintah = String(body.prompt || '').trim().slice(0, 1200);
  if (perintah.length < 10) return { statusCode: 400, body: JSON.stringify({ error: 'Tulis perintah untuk AI minimal 10 karakter.' }) };
  const mapel = String(body.mapel || '').trim().slice(0, 80);
  const program = String(body.program || '').trim().slice(0, 40);
  const kelas = String(body.kelas || '').trim().slice(0, 10);
  const hanyaGambar = body.bagian === 'gambar';
  const sertakan = hanyaGambar ? true : body.sertakan_gambar !== false;
  const instruksiAda = String(body.instruksi || '').trim().slice(0, 4000);
  const ref = referensiUkuran(`${perintah} ${mapel} ${instruksiAda}`);

  const konteks = `Kamu guru${mapel ? ` mata pelajaran ${mapel}` : ''} di sebuah PKBM (pendidikan kesetaraan) di Indonesia${program ? `, jenjang ${program}` : ''}${kelas ? `, kelas ${kelas}` : ''}.`;
  const aturanSvg = `Aturan teknis untuk "gambar_svg":
- Satu elemen <svg> lengkap. Mulai dengan: <svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 800 H'> dengan H antara 300 dan 1000 sesuai bentuk gambar.
- WAJIB memakai tanda kutip TUNGGAL (') untuk semua atribut SVG. Jangan memakai tanda kutip ganda di dalam SVG, agar JSON tidak rusak.
- Hanya elemen dasar: rect, line, polyline, polygon, circle, ellipse, path, text, g. Tanpa script, tanpa gambar/tautan luar, tanpa foreignObject, tanpa CSS eksternal.
- Latar putih (rect fill='white'), garis hitam/abu-abu, tebal garis 2-3. Gambar akan DICETAK hitam-putih, jadi jangan bergantung pada warna; boleh arsiran abu-abu muda.
- Gambar BERSKALA: perbandingan panjang dan lebar gambar harus sesuai ukuran sebenarnya. Beri margin sekitar 60 px di tepi untuk tulisan ukuran.
- Ukuran yang sudah DIKETAHUI ditulis dengan angka dan satuan (mis. 13,4 m). Ukuran yang HARUS DIHITUNG siswa diberi huruf (A, B, C, ...) atau tanda tanya. JANGAN menampilkan jawaban pada gambar.
- Teks pakai font-family='Arial' dan font-size antara 16 dan 22, tidak saling menimpa, dan tidak keluar dari viewBox.
- Beri garis ukur/panah sederhana (garis dengan label) untuk ukuran yang ditunjukkan.`;
  const bagianRef = ref ? `\nUkuran resmi yang HARUS dipakai (jangan diubah):\n${ref}\n` : '\nBila memakai ukuran baku (mis. lapangan olahraga) dan kamu tidak yakin angkanya, jangan menulis angka itu pada gambar; gunakan huruf (A, B, C) lalu jelaskan ukurannya hanya bila kamu yakin.\n';

  let dasar, promptGemini, promptOpenAI, skema, tokens, suhu;
  if (hanyaGambar) {
    dasar = `${konteks}
Buat HANYA gambar pendukung (SVG) untuk lembar kerja siswa berikut.

Permintaan guru:
"""${perintah}"""
${instruksiAda ? `\nTeks tugas yang sudah ada (gambar harus cocok dengannya: huruf/label yang dirujuk soal harus tampak pada gambar):\n"""${instruksiAda}"""\n` : ''}${bagianRef}
${aturanSvg}`;
    promptGemini = `${dasar}\n\nBalas HANYA dengan JSON object sesuai skema; isi field "gambar_svg".`;
    promptOpenAI = `${dasar}\n\nBalas HANYA dengan satu JSON object: {"gambar_svg":"<svg ...>...</svg>"}. Tanpa teks tambahan, tanpa markdown/code fence.`;
    skema = SKEMA_GAMBAR; tokens = 5000; suhu = 0.5;
  } else {
    dasar = `${konteks}
Buat LEMBAR KERJA untuk siswa berdasarkan permintaan guru berikut.

Permintaan guru:
"""${perintah}"""
${bagianRef}
Aturan isi:
- Bahasa Indonesia yang jelas dan ringkas, sesuai tingkat siswa PKBM.
- "judul": singkat (maksimal 90 karakter).
- "instruksi": teks polos (tanpa markdown, tanpa tanda bintang, tanpa HTML). Awali dengan 1-2 kalimat petunjuk pengerjaan, lalu soal/perintah bernomor (1., 2., 3., ...). ${sertakan ? 'Rujuk gambar dengan huruf/label yang ada pada gambar (mis. "panjang A"), dan sebutkan bahwa gambar ada di bawah/di atas soal.' : ''} Jika ada hitungan, tulis ukuran yang diketahui beserta satuannya dan minta siswa mencari yang lain. 3-6 soal sudah cukup kecuali guru meminta lain.
- "kunci_jawaban": jawaban tiap nomor beserta langkah hitung singkat. Pastikan semua perhitungan BENAR dan konsisten dengan angka pada soal/gambar. Teks polos.
${sertakan ? `- "gambar_svg": gambar pendukung yang sesuai permintaan guru.\n${aturanSvg}` : '- "gambar_svg": kosongkan (string kosong).'}`;
    promptGemini = `${dasar}\n\nBalas HANYA dengan JSON object sesuai skema.`;
    promptOpenAI = `${dasar}\n\nBalas HANYA dengan satu JSON object berbentuk:\n{"judul":"...","instruksi":"...","kunci_jawaban":"...","gambar_svg":"..."}\nBaris baru di dalam teks ditulis sebagai \\n. Tanpa teks tambahan, tanpa markdown/code fence.`;
    skema = SKEMA_LEMBAR; tokens = sertakan ? 7500 : 3000; suhu = 0.4;
  }

  const mulai = Date.now();
  const sisaWaktu = () => BUDGET_LEMBAR_MS - (Date.now() - mulai);
  const log = [];
  const providerKeyBermasalah = new Set();
  for (const k of kandidat) {
    if (providerKeyBermasalah.has(k.provider)) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (API key ditolak)' }); continue; }
    let percobaan = 0;
    while (percobaan < 2) {
      percobaan++;
      const sisa = sisaWaktu();
      if (sisa < 4000) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (waktu habis)' }); break; }
      try {
        const ekstra = { schema: skema, tokens, temperature: suhu, sistem: 'Kamu guru yang membuat lembar kerja siswa beserta gambar SVG. Balas HANYA dengan JSON valid, tanpa teks lain.' };
        const raw = k.jenis === 'gemini'
          ? await panggilGemini(k, promptGemini, 0, Math.min(sisa - 500, 40000), ekstra)
          : await panggilOpenAICompat(k, promptOpenAI, 0, Math.min(sisa - 500, 40000), ekstra);
        const o = ekstrakObjek(raw);
        const svg = sertakan ? bersihkanSvg(o.gambar_svg) : '';
        if (hanyaGambar) {
          if (!svg) throw new ErrorAI(422, 'AI tidak menghasilkan gambar yang valid');
          log.push({ provider: k.provider, model: k.model, hasil: 'berhasil' });
          return { statusCode: 200, body: JSON.stringify({ gambar_svg: svg, provider: k.provider, model: k.model, percobaan: log }) };
        }
        const judul = teksPolos(o.judul, 150).replace(/\n+/g, ' ');
        const instruksi = teksPolos(o.instruksi, 6000);
        const kunci = teksPolos(o.kunci_jawaban, 4000);
        if (instruksi.length < 10) throw new ErrorAI(422, 'AI tidak menghasilkan isi tugas yang valid');
        const catatan = sertakan && !svg ? 'Teks tugas sudah jadi, tetapi gambarnya belum berhasil dibuat. Klik "Buat ulang gambar".' : '';
        log.push({ provider: k.provider, model: k.model, hasil: 'berhasil' });
        return { statusCode: 200, body: JSON.stringify({ judul: judul || 'Lembar Kerja', instruksi, kunci_jawaban: kunci, gambar_svg: svg, catatan, provider: k.provider, model: k.model, percobaan: log }) };
      } catch (err) {
        const status = err.status || 0;
        const kat = err instanceof SyntaxError || /JSON|Struktur|valid/.test(err.message) ? 'lainnya' : kategoriError(status, err.message);
        log.push({ provider: k.provider, model: k.model, hasil: `gagal (${status || 'error'}): ${String(err.message).slice(0, 120)}` });
        if (status === 401 || status === 403 || /api.?key|unauthori[sz]ed|permission.?denied|invalid.?key|authentication/i.test(err.message || '')) providerKeyBermasalah.add(k.provider);
        if (kat === 'sementara' && percobaan < 2 && sisaWaktu() > 8000) { await new Promise((r) => setTimeout(r, 800)); continue; }
        break;
      }
    }
  }
  const detail = log.filter((l) => !/^dilewati/.test(l.hasil)).map((l) => `• ${l.provider}/${l.model}: ${l.hasil}`).join('\n');
  return { statusCode: 503, body: JSON.stringify({ error: `Semua penyedia AI gagal/sibuk. Coba lagi sebentar lagi.${detail ? `\n\nDetail:\n${detail}` : ''}`, percobaan: log }) };
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }
  // Hanya guru/admin yang sudah login yang boleh memakai kuota AI.
  if (!adaKonfigurasi()) {
    return { statusCode: 500, body: JSON.stringify({ error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY belum diset di Vercel Environment Variables.' }) };
  }
  const guard = await wajibLogin(event);
  if (guard.error) return guard.error;

  const kandidat = bangunKandidat();
  if (!kandidat.length) {
    return {
      statusCode: 500,
      body: JSON.stringify({ error: 'Belum ada API key AI yang diset di Vercel Environment Variables. Isi minimal salah satu: GEMINI_API_KEY, GROQ_API_KEY, CEREBRAS_API_KEY, MISTRAL_API_KEY, atau OPENROUTER_API_KEY.' }),
    };
  }

  let body;
  try {
    body = JSON.parse(event.body);
  } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Body tidak valid' }) };
  }

  if (body.mode === 'impor_soal') {
    return await handleImporSoal(body, kandidat);
  }
  if (body.mode === 'impor_jadwal') {
    return await handleImporJadwal(body, kandidat);
  }
  if (body.mode === 'topik_soal') {
    return await handleTopikSoal(body, kandidat);
  }
  if (body.mode === 'cp_tp_dari_soal') {
    return await handleCpDariSoal(body, kandidat);
  }
  if (body.mode === 'lembar_tugas') {
    return await handleLembarTugas(body, kandidat);
  }
  if (body.mode === 'cp_tp' || body.mode === 'tp') {
    return await handleCpTp(body, kandidat);
  }

  const {
    mapel = '',
    program = '',
    topik: topikInput = '',
    tingkat_kesulitan = 'sedang',
  } = body;

  // Soal berbasis Capaian Pembelajaran: cp = {kode, elemen, deskripsi, fase}, tp = [{kode, deskripsi}]
  // Bisa lebih dari satu CP: body.cps = [{kode, elemen, deskripsi, fase}], tp = [{kode, cp_kode, deskripsi}].
  // body.cp (satu CP) tetap diterima agar kompatibel dengan versi lama.
  const cpDaftar = (Array.isArray(body.cps) && body.cps.length ? body.cps : body.cp ? [body.cp] : [])
    .filter((c) => c && typeof c === 'object' && String(c.deskripsi || '').trim())
    .slice(0, 10);
  const cp = cpDaftar[0] || null;
  const tpDipilih = cp && Array.isArray(body.tp)
    ? body.tp.filter((t) => t && String(t.deskripsi || '').trim()).slice(0, 40)
    : [];
  const topik = String(topikInput || '').trim() ||
    (cpDaftar.length === 1
      ? (cp.elemen || String(cp.deskripsi).slice(0, 120))
      : cpDaftar.map((c) => c.elemen || c.kode || String(c.deskripsi).slice(0, 40)).join(' + ').slice(0, 200));

  if (!mapel || !topik) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Mapel dan topik (atau CP) wajib diisi' }) };
  }

  // Terima format baru (komposisi: [{jenis, jumlah}]) maupun format lama
  // (jenis tunggal + jumlah) supaya tetap kompatibel.
  let komposisi = Array.isArray(body.komposisi) ? body.komposisi : null;
  if (!komposisi) {
    komposisi = [{ jenis: body.jenis || 'pilihan_ganda', jumlah: body.jumlah || 5 }];
  }

  komposisi = komposisi
    .filter((k) => k && JENIS_VALID.includes(k.jenis) && parseInt(k.jumlah, 10) > 0)
    .map((k) => ({ jenis: k.jenis, jumlah: Math.min(Math.max(parseInt(k.jumlah, 10) || 0, 1), 100) }));

  if (!komposisi.length) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Pilih minimal satu jenis soal dengan jumlah > 0' }) };
  }

  const totalSoal = komposisi.reduce((a, k) => a + k.jumlah, 0);
  if (totalSoal > 100) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Total soal maksimal 100 per generate' }) };
  }

  const instruksiJenis = {
    pilihan_ganda:
      'pilihan ganda dengan 5 opsi (A-E). Isi field "opsi_a".."opsi_e" dengan teks opsi, dan "kunci_jawaban" dengan salah satu huruf A/B/C/D/E',
    essay:
      'essay (uraian panjang). Field "opsi_a" s/d "opsi_e" diisi string kosong "". Field "kunci_jawaban" diisi kunci/pedoman jawaban singkat untuk membantu guru menilai',
    isian_singkat:
      'isian singkat (jawaban satu kata/frasa pendek/angka). Field "opsi_a" s/d "opsi_e" diisi string kosong "". Field "kunci_jawaban" diisi jawaban yang benar',
  };
  const labelJenis = { pilihan_ganda: 'Pilihan Ganda', essay: 'Essay', isian_singkat: 'Isian Singkat' };

  const rincianKomposisi = komposisi
    .map((k) => `- ${k.jumlah} soal ${labelJenis[k.jenis]}: buat soal berjenis ${instruksiJenis[k.jenis]}. Field "jenis" untuk soal jenis ini HARUS diisi persis "${k.jenis}".`)
    .join('\n');

  // Untuk generate bertahap (batch): daftar soal yang sudah ada supaya tidak dobel + info bagian ke-berapa.
  const hindari = (Array.isArray(body.hindari) ? body.hindari : [])
    .map((x) => String(x || '').slice(0, 110)).filter(Boolean).slice(0, 40);
  const bagian = body.bagian && body.bagian.ke && body.bagian.dari ? body.bagian : null;
  const catatanBatch =
    (bagian && bagian.dari > 1
      ? `\nIni adalah bagian ke-${bagian.ke} dari ${bagian.dari} bagian pembuatan soal untuk topik yang sama. Variasikan sub-topik/sudut pandang soal.`
      : '') +
    (hindari.length
      ? `\nJANGAN membuat soal yang sama atau mirip dengan soal-soal yang sudah ada berikut:\n${hindari.map((h) => `- ${h}`).join('\n')}`
      : '');

  // Blok tambahan bila soal dibuat berdasarkan CP/TP yang dipilih guru
  let blokCp = '';
  if (cpDaftar.length > 1) {
    const kodeCp = (c) => String(c.kode || 'CP').trim();
    blokCp = `\nSoal dibuat berdasarkan ${cpDaftar.length} Capaian Pembelajaran (CP)${cp.fase ? ` Fase ${cp.fase}` : ''} berikut:` +
      cpDaftar.map((c) => {
        const tps = tpDipilih.filter((t) => String(t.cp_kode || '').trim() === kodeCp(c));
        return `\n\nCP [${kodeCp(c)}]${c.elemen ? ` — elemen ${c.elemen}` : ''}: ${String(c.deskripsi).slice(0, 800)}` +
          (tps.length
            ? `\nTP untuk CP ini:\n${tps.map((t) => `- [${t.kode || 'TP'}] ${String(t.deskripsi).slice(0, 300)}`).join('\n')}`
            : `\n(Tidak ada TP khusus yang dipilih untuk CP ini; ukur CP-nya secara umum.)`);
      }).join('');
    blokCp += `\n\nBagi rata jumlah soal ke seluruh CP di atas (dan ke seluruh TP di dalam tiap CP). Setiap soal HARUS mengukur tepat satu TP, atau CP-nya bila CP itu tidak punya TP terpilih. Isi field "cp_kode" dengan kode CP yang diukur soal itu, dan field "tp_kode" dengan kode TP-nya (kosongkan bila tidak ada TP), keduanya persis seperti tertulis di dalam kurung siku (tanpa kurung). Sesuaikan kata kerja operasional dengan bentuk soalnya.`;
  } else if (cp) {
    blokCp = `\nCapaian Pembelajaran (CP)${cp.fase ? ` Fase ${cp.fase}` : ''}${cp.elemen ? ` — elemen ${cp.elemen}` : ''}: ${String(cp.deskripsi).slice(0, 1200)}`;
    if (tpDipilih.length) {
      blokCp += `\nTujuan Pembelajaran (TP) yang harus diukur:\n${tpDipilih.map((t) => `- [${t.kode || 'TP'}] ${String(t.deskripsi).slice(0, 400)}`).join('\n')}`;
      blokCp += `\nSetiap soal HARUS mengukur tepat satu TP di atas. Isi field "tp_kode" dengan kode TP persis seperti tertulis di dalam kurung siku (tanpa kurung). Bagi rata jumlah soal ke seluruh TP dan sesuaikan kata kerja operasional TP dengan bentuk soalnya.`;
    } else {
      blokCp += `\nSemua soal HARUS mengukur CP di atas. Kosongkan field "tp_kode".`;
    }
  }

  const promptDasar = `Kamu adalah asisten pembuat soal ujian untuk sekolah kesetaraan (PKBM) di Indonesia, jenjang ${program || 'Paket B/C'}.
Buat soal ujian berkualitas, sesuai kurikulum, dalam bahasa Indonesia yang baik dan jelas, dengan tingkat kesulitan "${tingkat_kesulitan}".

Mata pelajaran: ${mapel}
Topik/materi: ${topik}${blokCp}
Total soal yang harus dibuat: ${totalSoal}, dengan rincian jenis sebagai berikut:
${rincianKomposisi}
${catatanBatch}

Susun urutan soal dalam satu lembar: kelompokkan per jenis (semua pilihan ganda dulu, lalu isian singkat, lalu essay), agar rapi seperti lembar soal ujian sungguhan.`;

  const promptGemini = `${promptDasar}\nBalas HANYA dengan JSON array sesuai skema yang diberikan, tanpa teks tambahan apa pun.`;
  const promptOpenAI = `${promptDasar}
Balas HANYA dengan satu JSON object berbentuk:
{"soal":[{"pertanyaan":"...","jenis":"pilihan_ganda|isian_singkat|essay","tingkat_kesulitan":"${tingkat_kesulitan}","opsi_a":"","opsi_b":"","opsi_c":"","opsi_d":"","opsi_e":"","kunci_jawaban":"","tp_kode":"","cp_kode":""}]}
Tanpa teks tambahan, tanpa markdown/code fence.`;

  // ---------- Jalankan rantai cadangan ----------
  const mulai = Date.now();
  const sisaWaktu = () => BUDGET_MS - (Date.now() - mulai);
  const log = []; // ringkasan percobaan (untuk info di layar guru)
  let terbaik = null; // hasil parsial terbaik kalau tidak ada yang penuh

  const providerKeyBermasalah = new Set();
  for (const k of kandidat) {
    if (providerKeyBermasalah.has(k.provider)) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (API key ditolak)' }); continue; }
    let percobaan = 0;
    while (percobaan < 2) {
      percobaan++;
      const sisa = sisaWaktu();
      if (sisa < 3000) { log.push({ provider: k.provider, model: k.model, hasil: 'dilewati (waktu habis)' }); break; }
      try {
        const raw = k.jenis === 'gemini'
          ? await panggilGemini(k, promptGemini, totalSoal, Math.min(sisa - 500, 22000))
          : await panggilOpenAICompat(k, promptOpenAI, totalSoal, Math.min(sisa - 500, 22000));

        const soal = bersihkanSoal(ekstrakArray(raw), tingkat_kesulitan)
          .sort((a, b) => URUT_JENIS[a.jenis] - URUT_JENIS[b.jenis]);

        if (!soal.length) throw new ErrorAI(422, 'AI tidak menghasilkan soal yang valid');

        // Kalau jumlahnya jauh kurang dari yang diminta, simpan sebagai cadangan lalu coba provider lain.
        if (soal.length < Math.ceil(totalSoal * 0.7)) {
          if (!terbaik || soal.length > terbaik.soal.length) terbaik = { soal, provider: k.provider, model: k.model };
          log.push({ provider: k.provider, model: k.model, hasil: `hanya ${soal.length}/${totalSoal} soal` });
          break;
        }

        log.push({ provider: k.provider, model: k.model, hasil: 'berhasil' });
        return {
          statusCode: 200,
          body: JSON.stringify({ soal, provider: k.provider, model: k.model, percobaan: log }),
        };
      } catch (err) {
        const status = err.status || 0;
        const kat = err instanceof SyntaxError || /JSON|Struktur/.test(err.message) ? 'lainnya' : kategoriError(status, err.message);
        log.push({ provider: k.provider, model: k.model, hasil: `gagal (${status || 'error'}): ${String(err.message).slice(0, 120)}` });
        if (status === 401 || status === 403 || /api.?key|unauthori[sz]ed|permission.?denied|invalid.?key|authentication/i.test(err.message || '')) providerKeyBermasalah.add(k.provider);
        if (kat === 'sementara' && percobaan < 2 && sisaWaktu() > 5000) {
          await new Promise((r) => setTimeout(r, 800)); // server sibuk: coba sekali lagi sebentar lagi
          continue;
        }
        break; // pindah ke kandidat berikutnya
      }
    }
  }

  // Tidak ada yang berhasil penuh, tapi ada hasil parsial -> kembalikan (guru tetap bisa pakai / generate sisanya)
  if (terbaik) {
    return {
      statusCode: 200,
      body: JSON.stringify({
        soal: terbaik.soal, provider: terbaik.provider, model: terbaik.model, percobaan: log,
        peringatan: `AI hanya menghasilkan ${terbaik.soal.length} dari ${totalSoal} soal yang diminta.`,
      }),
    };
  }

  const semuaSementara = log.length && log.every((l) => /\((?:429|500|502|503|504|408|0)\)|waktu habis|overload|sibuk/i.test(l.hasil));
  const pesan = semuaSementara
    ? `Semua penyedia AI yang aktif (${[...new Set(kandidat.map((k) => k.provider))].join(', ')}) sedang sibuk atau kena limit. Tunggu 1-2 menit lalu coba lagi, atau tambahkan API key provider lain di Netlify (Groq/Cerebras/OpenRouter gratis).`
    : 'Semua penyedia AI gagal menghasilkan soal. Periksa API key & nama model di Vercel Environment Variables.';
  const detail = log.filter((l) => !/^dilewati/.test(l.hasil)).map((l) => `• ${l.provider}/${l.model}: ${l.hasil}`).join('\n');
  return { statusCode: 503, body: JSON.stringify({ error: detail ? `${pesan}\n\nDetail:\n${detail}` : pesan, percobaan: log }) };
};
