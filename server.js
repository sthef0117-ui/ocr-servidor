// server.js — Servidor OCR para Railway
// Recibe PDFs desde tu app, extrae metadatos con Gemini 2.0 Flash (gratis)
// y actualiza Supabase directamente.
// Costo: $5 USD/mes en Railway, sin costos variables.

import express from "express";
import cors from "cors";
import { createClient } from "@supabase/supabase-js";
import fetch from "node-fetch";
import crypto from "crypto";

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "50mb" }));

// ── Variables de entorno ──────────────────────────────────────────────────────
const GEMINI_KEY    = process.env.GEMINI_API_KEY;
const SUPABASE_URL  = process.env.SUPABASE_URL;
const SUPABASE_KEY  = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GEMINI_URL    = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent";

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// ── Health check ──────────────────────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({ ok: true, message: "Servidor OCR funcionando ✓", version: "1.0" });
});

// ── ENDPOINT PRINCIPAL: procesar PDF ─────────────────────────────────────────
app.post("/ocr", async (req, res) => {
  try {
    const { storage_path, oficio_id } = req.body;
    if (!storage_path) return res.status(400).json({ error: "storage_path requerido" });

    // 1. Descargar PDF de Supabase Storage
    const { data: fileBlob, error: dlErr } = await supabase.storage
      .from("oficios")
      .download(storage_path);
    if (dlErr || !fileBlob) throw new Error(`No se pudo descargar: ${dlErr?.message}`);

    const arrayBuf   = await fileBlob.arrayBuffer();
    const buffer     = Buffer.from(arrayBuf);
    const fileSizeKb = Math.round(buffer.length / 1024);

    // 2. Calcular hash SHA-256 para cache
    const pdfHash = crypto.createHash("sha256").update(buffer).digest("hex");
    console.log(`[OCR] hash=${pdfHash.slice(0,12)}… size=${fileSizeKb}KB`);

    // 3. Verificar cache
    const { data: cacheRows } = await supabase
      .rpc("get_or_reserve_cache", { p_hash: pdfHash });

    if (cacheRows?.[0]?.cache_hit) {
      console.log("[OCR] CACHE HIT ✓");
      if (oficio_id) {
        await supabase.from("oficios").update({ pdf_hash: pdfHash }).eq("id", oficio_id);
      }
      return res.json({
        ok: true, cache_hit: true,
        text:      cacheRows[0].full_text,
        suggested: cacheRows[0].suggested,
      });
    }

    // 4. Convertir a base64
    const base64 = buffer.toString("base64");
    const mime   = guessMime(storage_path);

    // 5. OCR con Gemini 2.0 Flash (GRATIS)
    console.log("[OCR] Llamando a Gemini 2.0 Flash...");
    const maxTokens  = fileSizeKb < 300 ? 3000 : fileSizeKb < 1500 ? 5000 : 6000;
    const compact    = fileSizeKb > 1500;
    let   fullText   = await geminiOcr(base64, mime, maxTokens, compact);

    console.log(`[OCR] Texto extraído: ${fullText.length} chars`);

    // 6. Extracción local de metadatos (sin costo)
    const guessed = extractMetadata(fullText);

    // 7. Refinar con Gemini si faltan campos críticos
    let suggested = { ...guessed };
    if (!isExtractionComplete(guessed)) {
      console.log("[OCR] Refinando metadatos con Gemini...");
      const refined = await geminiRefine(fullText, guessed);
      if (refined) suggested = { ...guessed, ...refined };
    } else {
      console.log("[OCR] Extracción completa ✓ — sin llamada extra");
    }

    // 8. Guardar en cache y actualizar oficio
    await Promise.all([
      supabase.from("ocr_cache").upsert(
        { pdf_hash: pdfHash, full_text: fullText, suggested, hit_count: 1, last_used_at: new Date().toISOString() },
        { onConflict: "pdf_hash" }
      ),
      oficio_id
        ? supabase.from("oficios").update({
            pdf_hash:      pdfHash,
            ocr_texto:     fullText,
            numero_oficio: suggested.numero_oficio ?? undefined,
            fecha_oficio:  suggested.fecha_oficio  ?? undefined,
            asunto:        suggested.asunto        ?? undefined,
            remitente:     suggested.remitente     ?? undefined,
            destinatario:  suggested.destinatario  ?? undefined,
            ocr_status:    "done",
          }).eq("id", oficio_id)
        : Promise.resolve(),
    ]);

    console.log(`[OCR] ✓ Completado para oficio ${oficio_id}`);

    return res.json({
      ok:        true,
      cache_hit: false,
      text:      fullText,
      suggested,
    });

  } catch (e) {
    console.error("[OCR] Error:", e.message);
    return res.status(500).json({ error: e.message });
  }
});

// ── ENDPOINT: procesar lote de pendientes ─────────────────────────────────────
app.post("/procesar-pendientes", async (req, res) => {
  try {
    const limit = req.body.limit ?? 20;

    // Obtener oficios pendientes de OCR
    const { data: pendientes, error } = await supabase
      .from("oficios")
      .select("id, storage_path")
      .in("ocr_status", ["pending", "error", null])
      .not("storage_path", "is", null)
      .order("created_at", { ascending: true })
      .limit(limit);

    if (error) throw error;
    if (!pendientes?.length) {
      return res.json({ ok: true, procesados: 0, message: "Sin pendientes" });
    }

    console.log(`[BATCH] Procesando ${pendientes.length} documentos...`);

    let procesados = 0;
    let errores    = 0;

    // Procesar de 5 en 5 para no saturar Gemini
    for (let i = 0; i < pendientes.length; i += 5) {
      const lote = pendientes.slice(i, i + 5);
      await Promise.all(lote.map(async (oficio) => {
        try {
          await supabase.from("oficios")
            .update({ ocr_status: "running" })
            .eq("id", oficio.id);

          // Llamarse a sí mismo para procesar
          const r = await fetch(`http://localhost:${PORT}/ocr`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              storage_path: oficio.storage_path,
              oficio_id:    oficio.id,
            }),
          });

          if (r.ok) procesados++;
          else {
            errores++;
            await supabase.from("oficios")
              .update({ ocr_status: "error" })
              .eq("id", oficio.id);
          }
        } catch (e) {
          errores++;
          console.error(`[BATCH] Error en ${oficio.id}:`, e.message);
        }
      }));

      // Pausa entre lotes para respetar rate limit de Gemini
      if (i + 5 < pendientes.length) {
        await new Promise(r => setTimeout(r, 2000));
      }
    }

    return res.json({ ok: true, procesados, errores, total: pendientes.length });

  } catch (e) {
    console.error("[BATCH] Error:", e.message);
    return res.status(500).json({ error: e.message });
  }
});

// ── Gemini OCR ────────────────────────────────────────────────────────────────
async function geminiOcr(base64, mime, maxTokens, compact) {
  const promptText = compact
    ? `Oficio oficial mexicano escaneado. Extrae SOLO de las primeras páginas:
número de oficio, fecha, ASUNTO completo (no recortes), remitente, destinatario, cuerpo principal.
Transcribe EXACTAMENTE como aparece.`
    : `Transcribe TODO el texto visible página por página. Mantén números, siglas, fechas y nombres EXACTOS. Sin resumir.`;

  try {
    const r = await fetch(`${GEMINI_URL}?key=${GEMINI_KEY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          role: "user",
          parts: [
            { inlineData: { mimeType: mime, data: base64 } },
            { text: promptText },
          ],
        }],
        generationConfig: { temperature: 0, maxOutputTokens: maxTokens },
      }),
    });

    const d = await r.json();
    if (!r.ok) {
      console.warn("[Gemini OCR] Error:", JSON.stringify(d).slice(0, 200));
      return "";
    }
    return (d?.candidates?.[0]?.content?.parts?.map(p => p?.text ?? "").join("\n") ?? "").trim();
  } catch (e) {
    console.warn("[Gemini OCR] Excepción:", e.message);
    return "";
  }
}

// ── Gemini Refine ─────────────────────────────────────────────────────────────
async function geminiRefine(text, hint) {
  const truncated = (text || "").slice(0, 10000);
  if (truncated.length < 50) return null;

  const prompt = `Eres extractor de metadatos de oficios mexicanos de gobierno.
REGLAS:
1. numero_oficio: SOLO el de la dirección emisora (prefijo ≥6 dígitos o sigla institucional). Ignora números de unidades subordinadas.
2. asunto: extenso, mínimo 150 chars, con contexto completo. NO recortes.
3. fecha_oficio: formato AAAA-MM-DD.
4. remitente: nombre+cargo del firmante (después de ATENTAMENTE), no el membrete.
Devuelve SOLO JSON sin markdown.

Pista del extractor local:
${JSON.stringify(hint, null, 2)}

OCR:
"""
${truncated}
"""`;

  try {
    const r = await fetch(`${GEMINI_URL}?key=${GEMINI_KEY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 1024,
          responseMimeType: "application/json",
        },
      }),
    });

    if (!r.ok) return null;
    const d   = await r.json();
    const raw = d?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!raw) return null;

    const parsed = JSON.parse(raw);
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === null || v === undefined) continue;
      if (typeof v === "string" && !v.trim()) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      out[k] = v;
    }
    return out;
  } catch { return null; }
}

// ── Utilidades ────────────────────────────────────────────────────────────────
function guessMime(path) {
  const p = path.toLowerCase();
  if (p.endsWith(".pdf"))                       return "application/pdf";
  if (p.endsWith(".png"))                       return "image/png";
  if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
  return "application/octet-stream";
}

function isExtractionComplete(g) {
  if (!g.numero_oficio) return false;
  const u = g.numero_oficio.toUpperCase().replace(/\s+/g, "");
  if (!/^\d{6,}/.test(u) && !/^[A-Z]{2,8}\/[A-Z0-9\-]{1,20}\/\d{4}$/.test(u)) return false;
  if (!g.fecha_oficio) return false;
  if (!g.asunto || g.asunto.length < 80) return false;
  return true;
}

function extractMetadata(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim());
  const flat  = text.replace(/\s+/g, " ");

  const numero = extractNumeroOficio(flat, lines);
  let fechaOficio = null;
  const m0 = flat.match(/a\s+(\d{1,2})\s+de\s+([a-záéíóú]+)\s+de\s+(\d{4})/i);
  if (m0) fechaOficio = parseFechaEs(m0[1], m0[2], m0[3]);

  const asunto       = matchOne(flat, /ASUNTO\s*[:.\-]\s*([^\.]{5,250})/i);
  const remitente    = extractRemitente(lines);
  const destinatario = extractDestinatario(lines);

  return {
    numero_oficio:  numero,
    fecha_oficio:   fechaOficio,
    asunto:         asunto?.replace(/\s+/g, " ").trim() ?? null,
    remitente,
    destinatario,
  };
}

function matchOne(t, re) {
  const m = t.match(re); return m ? m[1].trim() : null;
}

function extractNumeroOficio(flat, lines) {
  const all = [flat, ...lines];
  for (const text of all) {
    const patterns = [
      /\b(\d{6,}[A-Z0-9]{0,12}\/[A-Za-z][A-Za-z0-9.\s&]{0,18}\/[A-Z0-9-]{1,20}\/\d{2,4})\b/gi,
      /Oficio\s*N[uú]m\.?\s*[:#]?\s*([A-Z0-9][A-Z0-9\/\-.\s&]{8,120})/gi,
      /\b([A-Z]{2,14}\/[A-Z0-9-]{1,20}\/\d{2,4})\b/g,
    ];
    for (const re of patterns) {
      const m = re.exec(text);
      if (m) {
        const v = m[1].trim();
        if (v.includes("/") && v.length >= 10) return v;
      }
    }
  }
  return null;
}

function parseFechaEs(d, mes, y) {
  const m = { enero:"01",febrero:"02",marzo:"03",abril:"04",mayo:"05",junio:"06",julio:"07",agosto:"08",septiembre:"09",octubre:"10",noviembre:"11",diciembre:"12" };
  return `${y}-${m[mes.toLowerCase()]??"01"}-${d.padStart(2,"0")}`;
}

function extractRemitente(lines) {
  const idx = lines.findIndex(l => {
    const c = l.replace(/\s+/g,"").toUpperCase();
    return c==="ATENTAMENTE"||c==="RESPETUOSAMENTE";
  });
  if (idx === -1) return null;
  const buf = [];
  for (let k = idx+1; k < Math.min(lines.length, idx+8); k++) {
    const r = lines[k].trim();
    if (!r) continue;
    if (/^(Tel\.|C\.P\.|Calle|www\.)/i.test(r)) break;
    if (!/[A-Za-zÁÉÍÓÚÑáéíóúñ]{3,}/.test(r)) continue;
    buf.push(r);
    if (buf.length >= 3) break;
  }
  return buf.length ? buf.join(" — ").slice(0, 200) : null;
}

function extractDestinatario(lines) {
  const idx = lines.findIndex(l => /^PRESENTE[S]?\s*\.?$/i.test(l.trim()));
  if (idx === -1) return null;
  const buf = [];
  for (let k = idx-1; k >= Math.max(0, idx-8); k--) {
    const r = lines[k].trim();
    if (!r) { if (buf.length >= 1) break; continue; }
    if (/^(Asunto|Oficio|Folio|Toluca|México)/i.test(r)) break;
    if (!/[A-Za-zÁÉÍÓÚÑáéíóúñ]{3,}/.test(r)) continue;
    buf.unshift(r);
    if (buf.length >= 4) break;
  }
  return buf.length ? buf.join(" — ").slice(0, 250) : null;
}

// ── Iniciar servidor ──────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✅ Servidor OCR corriendo en puerto ${PORT}`);
  console.log(`   Gemini API: ${GEMINI_KEY ? "✓ configurada" : "✗ FALTA GEMINI_API_KEY"}`);
  console.log(`   Supabase:   ${SUPABASE_URL ? "✓ configurada" : "✗ FALTA SUPABASE_URL"}`);
});