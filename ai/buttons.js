// Pesan bertombol WhatsApp lewat interactiveMessage + nativeFlowMessage (28 Nov, owner:
// fitur EKSPERIMENTAL, tidak aktif default). Akun biasa (bukan WA Business API) tidak
// resmi mendukung tombol; klien bisa menampilkan "pesan ini tidak didukung". Karena itu:
// fitur `tombol` mati default, dan setiap kegagalan kirim jatuh ke teks bernomor biasa.
//
// Bentuk yang dipakai klien/pustaka komunitas (Baileys tidak menambahkannya sendiri):
// - pesan dibungkus viewOnceMessage + messageContextInfo.deviceListMetadata
// - node stanza <biz><interactive type="native_flow" v="1"><native_flow v="9" name="mixed"/></interactive></biz>
// - di DM tambahan <bot biz_bot="1"/>
// Tombol: quick_reply {display_text,id}, cta_url {display_text,url}, cta_copy {display_text,copy_code},
// single_select {title, sections:[{title, rows:[{title,description,id}]}]}.
const crypto = require("crypto");

let getSock = () => null;
let sender = null;

function setSocket(getter) {
  getSock = getter;
}

// index.js memasang pengirim yang memakai rute DM (LID) & menyimpan pesan untuk retry.
function setSender(fn) {
  sender = fn;
}

const MAX_QUICK = 3;
const MAX_ROWS = 10;
const clip = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

function normalizeSpec({ text, footer, buttons = [], list = null } = {}) {
  const body = String(text || "").trim().slice(0, 1024);
  if (!body) return { error: "teks pesan kosong" };
  const out = [];
  let quick = 0;
  for (const raw of buttons || []) {
    const label = clip(raw?.label, 25);
    if (!label) continue;
    if (raw.url) {
      if (!/^https:\/\/[^\s]+$/i.test(raw.url)) return { error: `url tombol "${label}" harus https` };
      out.push({ type: "url", label, url: String(raw.url).slice(0, 500) });
    } else if (raw.copy) {
      out.push({ type: "copy", label, copy: String(raw.copy).slice(0, 200) });
    } else {
      if (++quick > MAX_QUICK) return { error: `maks ${MAX_QUICK} tombol balasan cepat; pakai list untuk pilihan lebih banyak` };
      out.push({ type: "reply", label, id: `grad:${crypto.randomBytes(4).toString("hex")}` });
    }
  }
  let menu = null;
  if (list?.rows?.length) {
    const rows = list.rows.slice(0, MAX_ROWS).map((row) => ({ title: clip(row?.title ?? row, 24), description: clip(row?.description, 72), id: `grad:${crypto.randomBytes(4).toString("hex")}` })).filter((row) => row.title);
    if (rows.length) menu = { button: clip(list.button || "Pilih", 20), title: clip(list.title || "Pilihan", 24), rows };
  }
  if (!out.length && !menu) return { error: "minimal satu tombol atau list" };
  return { text: body, footer: clip(footer, 60) || null, buttons: out, list: menu };
}

function nativeButtons(spec) {
  const buttons = spec.buttons.map((button) => {
    if (button.type === "url") return { name: "cta_url", buttonParamsJson: JSON.stringify({ display_text: button.label, url: button.url, merchant_url: button.url }) };
    if (button.type === "copy") return { name: "cta_copy", buttonParamsJson: JSON.stringify({ display_text: button.label, copy_code: button.copy }) };
    return { name: "quick_reply", buttonParamsJson: JSON.stringify({ display_text: button.label, id: button.id }) };
  });
  if (spec.list) {
    buttons.push({
      name: "single_select",
      buttonParamsJson: JSON.stringify({
        title: spec.list.button,
        sections: [{ title: spec.list.title, rows: spec.list.rows.map((row) => ({ header: "", title: row.title, description: row.description || "", id: row.id })) }],
      }),
    });
  }
  return buttons;
}

function buildMessage(spec) {
  return {
    viewOnceMessage: {
      message: {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
        interactiveMessage: {
          body: { text: spec.text },
          ...(spec.footer ? { footer: { text: spec.footer } } : {}),
          header: { title: "", subtitle: "", hasMediaAttachment: false },
          nativeFlowMessage: { buttons: nativeButtons(spec), messageParamsJson: "" },
        },
      },
    },
  };
}

function bizNodes(jid) {
  const nodes = [{
    tag: "biz",
    attrs: {},
    content: [{ tag: "interactive", attrs: { type: "native_flow", v: "1" }, content: [{ tag: "native_flow", attrs: { v: "9", name: "mixed" } }] }],
  }];
  if (!String(jid).endsWith("@g.us")) nodes.push({ tag: "bot", attrs: { biz_bot: "1" } });
  return nodes;
}

// Teks riwayat/fallback: semua label tombol & baris list terlihat.
function buttonsText(spec, { fallback = false } = {}) {
  const labels = [...spec.buttons.map((b) => b.type === "url" ? `${b.label} (${b.url})` : b.type === "copy" ? `${b.label}: ${b.copy}` : b.label), ...(spec.list?.rows || []).map((r) => r.title)];
  if (fallback) {
    return [spec.text, "", ...labels.map((label, index) => `${index + 1}. ${label}`), spec.footer ? `\n_${spec.footer}_` : ""].join("\n").trim();
  }
  return `${spec.text}\n[pesan bertombol · tombol: ${labels.join(" | ")}]`;
}

async function send(chatId, input, { sock = getSock() } = {}) {
  const spec = normalizeSpec(input);
  if (spec.error) return spec;
  if (!sock) return { error: "WhatsApp belum tersambung" };
  const message = buildMessage(spec);
  try {
    const sent = sender
      ? await sender(chatId, message, { additionalNodes: bizNodes(chatId) })
      : await relayDirect(sock, chatId, message);
    console.log(`[TOMBOL] terkirim chat=${String(chatId).split("@")[0].slice(-6)} tombol=${spec.buttons.length}${spec.list ? `+list${spec.list.rows.length}` : ""}`);
    return { ok: true, spec, sent, text: buttonsText(spec) };
  } catch (error) {
    console.warn("[TOMBOL] gagal kirim, pakai teks biasa:", error.message);
    const sent = await sock.sendMessage(chatId, { text: buttonsText(spec, { fallback: true }) });
    return { ok: true, fallback: true, spec, sent, text: buttonsText(spec, { fallback: true }) };
  }
}

async function relayDirect(sock, jid, message, extra = {}) {
  const { generateMessageIDV2 } = require("@whiskeysockets/baileys");
  const messageId = generateMessageIDV2(sock.user?.id);
  await sock.relayMessage(jid, message, { messageId, additionalNodes: bizNodes(jid), ...extra });
  return { key: { remoteJid: jid, fromMe: true, id: messageId }, message };
}

// Pesan masuk: tombol/list yang diketuk → teks riwayat. Juga bentuk lama (buttons/list/template).
function responseText(message) {
  const content = message?.ephemeralMessage?.message || message || {};
  const native = content.interactiveResponseMessage;
  if (native) {
    let params = {};
    try { params = JSON.parse(native.nativeFlowResponseMessage?.paramsJson || "{}"); } catch { /* bentuk aneh */ }
    const label = clip(native.body?.text || params.title || params.display_text || params.id, 120);
    return label ? `[menekan tombol: "${label}"]` : "[menekan tombol]";
  }
  const old = content.buttonsResponseMessage?.selectedDisplayText
    || content.templateButtonReplyMessage?.selectedDisplayText
    || content.listResponseMessage?.title
    || content.listResponseMessage?.singleSelectReply?.selectedRowId;
  return old ? `[menekan tombol: "${clip(old, 120)}"]` : "";
}

function responseContext(message) {
  const content = message?.ephemeralMessage?.message || message || {};
  return content.interactiveResponseMessage?.contextInfo
    || content.buttonsResponseMessage?.contextInfo
    || content.templateButtonReplyMessage?.contextInfo
    || content.listResponseMessage?.contextInfo
    || null;
}

// Pesan bertombol (milik siapa pun) yang dikutip/diterima → teks.
function interactiveText(message) {
  const content = message?.viewOnceMessage?.message || message?.viewOnceMessageV2?.message || message?.ephemeralMessage?.message || message || {};
  const interactive = content.interactiveMessage;
  if (!interactive) return "";
  const labels = (interactive.nativeFlowMessage?.buttons || []).map((button) => {
    try {
      const params = JSON.parse(button.buttonParamsJson || "{}");
      if (button.name === "single_select") return (params.sections || []).flatMap((s) => (s.rows || []).map((r) => r.title)).join(" | ");
      return params.display_text || "";
    } catch { return ""; }
  }).filter(Boolean);
  const body = String(interactive.body?.text || "").trim();
  return labels.length ? `${body}\n[pesan bertombol · tombol: ${labels.join(" | ")}]`.trim() : body;
}

// /debug tombol (owner): kirim SEMUA bentuk native_flow yang dikenal, satu pesan per format,
// supaya owner bisa melihat mana yang tampil di HP-nya. Format di luar yang dipakai Grad
// (cta_call, send_location, cta_reminder, address_message) sekadar dicoba; bisa tidak tampil.
const DEMO_FORMATS = [
  { title: "quick_reply ×3 (balas cepat)", header: "Header judul", footer: "footer kecil", buttons: [["quick_reply", { display_text: "Pilihan A", id: "demo:a" }], ["quick_reply", { display_text: "Pilihan B", id: "demo:b" }], ["quick_reply", { display_text: "Pilihan C", id: "demo:c" }]] },
  { title: "cta_url (buka link)", buttons: [["cta_url", { display_text: "Buka example.com", url: "https://example.com", merchant_url: "https://example.com" }]] },
  { title: "cta_copy (salin teks)", buttons: [["cta_copy", { display_text: "Salin kode", copy_code: "GRAD-12345" }]] },
  { title: "cta_call (telepon)", buttons: [["cta_call", { display_text: "Telepon", phone_number: "+620000000000" }]] },
  { title: "single_select (list, 2 bagian)", buttons: [["single_select", { title: "Buka list", sections: [{ title: "Makanan", rows: [{ header: "", title: "Bakso", description: "kuah sapi", id: "demo:bakso" }, { header: "", title: "Soto", description: "ayam", id: "demo:soto" }] }, { title: "Minuman", rows: [{ header: "", title: "Es teh", description: "manis", id: "demo:esteh" }] }] }]] },
  { title: "campuran (balas cepat + link + salin)", buttons: [["quick_reply", { display_text: "Oke", id: "demo:ok" }], ["cta_url", { display_text: "Link", url: "https://example.com", merchant_url: "https://example.com" }], ["cta_copy", { display_text: "Salin", copy_code: "SALIN-INI" }]] },
  { title: "send_location (minta lokasi)", buttons: [["send_location", { display_text: "Kirim lokasi" }]] },
  { title: "cta_reminder (pengingat)", buttons: [["cta_reminder", { display_text: "Ingatkan aku" }]] },
  { title: "address_message (alamat)", buttons: [["address_message", { display_text: "Isi alamat" }]] },
];

function demoMessage(format, index) {
  return {
    viewOnceMessage: {
      message: {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
        interactiveMessage: {
          body: { text: `🔧 Format #${index + 1}: ${format.title}` },
          ...(format.footer ? { footer: { text: format.footer } } : {}),
          header: { title: format.header || "", subtitle: "", hasMediaAttachment: false },
          nativeFlowMessage: { buttons: format.buttons.map(([name, params]) => ({ name, buttonParamsJson: JSON.stringify(params) })), messageParamsJson: "" },
        },
      },
    },
  };
}

// Mengembalikan ringkasan per format: terkirim / ditolak server (pesan error).
async function sendDemo(chatId, { sock = getSock(), pauseMs = 700 } = {}) {
  if (!sock) return { error: "WhatsApp belum tersambung" };
  const results = [];
  for (const [index, format] of DEMO_FORMATS.entries()) {
    const message = demoMessage(format, index);
    try {
      if (sender) await sender(chatId, message);
      else await relayDirect(sock, chatId, message);
      results.push({ index: index + 1, title: format.title, ok: true });
    } catch (error) {
      results.push({ index: index + 1, title: format.title, ok: false, error: String(error.message || error).slice(0, 80) });
    }
    if (pauseMs) await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  console.log(`[TOMBOL] demo ${results.filter((r) => r.ok).length}/${results.length} terkirim`);
  return { results };
}

// /debug userask (owner): pertanyaan berpilihan yang hanya bisa dijawab SEKALI. Ketukan
// pertama menang, pesan pertanyaannya langsung dihapus (untuk semua) supaya tidak ada yang
// memilih dobel; ketukan yang terlanjur datang setelahnya ditolak. Dasar fitur "Grad
// bertanya ke user" nanti. Disimpan di memori saja (hilang saat restart), kedaluwarsa 24 jam.
const ASK_TTL_MS = 24 * 60 * 60_000;
const asks = new Map(); // token → { chatId, key, question, options, answered, at }

// Owner 28 Nov: pertanyaan dan tombol dua pesan terpisah. Setelah dipilih hanya pesan tombol
// yang dihapus; pertanyaannya tetap ada sebagai jejak (dan dikutip pengumuman jawabannya).
function askMessage(token, { options }) {
  const useList = options.length > MAX_QUICK;
  const buttons = useList
    ? [{ name: "single_select", buttonParamsJson: JSON.stringify({ title: "Pilih jawaban", sections: [{ title: "Pilihan", rows: options.map((option, index) => ({ header: "", title: option, description: "", id: `ask:${token}:${index}` })) }] }) }]
    : options.map((option, index) => ({ name: "quick_reply", buttonParamsJson: JSON.stringify({ display_text: option, id: `ask:${token}:${index}` }) }));
  return {
    viewOnceMessage: {
      message: {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
        interactiveMessage: {
          body: { text: "👆 pilih satu" },
          footer: { text: "hanya jawaban pertama yang dihitung" },
          header: { title: "", subtitle: "", hasMediaAttachment: false },
          nativeFlowMessage: { buttons, messageParamsJson: "" },
        },
      },
    },
  };
}

async function sendAsk(chatId, { question, options }, { sock = getSock() } = {}) {
  const cleanQuestion = String(question || "").trim().slice(0, 1024);
  const cleanOptions = [...new Set((options || []).map((option) => clip(option, 24)).filter(Boolean))].slice(0, MAX_ROWS);
  if (!cleanQuestion || cleanOptions.length < 2) return { error: "butuh pertanyaan dan minimal 2 pilihan" };
  if (!sock) return { error: "WhatsApp belum tersambung" };
  const now = Date.now();
  for (const [token, ask] of asks) if (now - ask.at > ASK_TTL_MS) asks.delete(token);
  const token = crypto.randomBytes(5).toString("hex");
  const questionSent = await sock.sendMessage(chatId, { text: cleanQuestion });
  const message = askMessage(token, { options: cleanOptions });
  const sent = sender ? await sender(chatId, message) : await relayDirect(sock, chatId, message);
  asks.set(token, { chatId, key: sent.key, questionSent, question: cleanQuestion, options: cleanOptions, answered: null, at: now });
  return { ok: true, token, key: sent.key, questionKey: questionSent?.key || null, options: cleanOptions };
}

// Ketukan pada pertanyaan /debug userask → { token, index } (null bila bukan).
function askTap(message) {
  const content = message?.ephemeralMessage?.message || message || {};
  const native = content.interactiveResponseMessage?.nativeFlowResponseMessage;
  let id = "";
  try { id = JSON.parse(native?.paramsJson || "{}").id || ""; } catch { /* bukan JSON */ }
  // HP Android (uji 28 Nov) mengirim ketukan quick_reply sebagai templateButtonReplyMessage.selectedId.
  id ||= content.templateButtonReplyMessage?.selectedId || content.buttonsResponseMessage?.selectedButtonId || content.listResponseMessage?.singleSelectReply?.selectedRowId || "";
  const match = String(id).match(/^ask:([0-9a-f]{10}):(\d{1,2})$/);
  return match ? { token: match[1], index: Number(match[2]) } : null;
}

// Sinkron (tanpa await) supaya dua ketukan yang datang hampir bersamaan tidak sama-sama menang.
function claimAsk(token, index, by) {
  const ask = asks.get(token);
  if (!ask) return { unknown: true };
  if (ask.answered) return { duplicate: true, ask };
  const option = ask.options[index];
  if (option === undefined) return { unknown: true };
  ask.answered = { index, option, by, at: Date.now() };
  return { first: true, ask, option };
}

module.exports = { askTap, claimAsk, sendAsk, DEMO_FORMATS, demoMessage, sendDemo, relayDirect, bizNodes, buildMessage, buttonsText, interactiveText, normalizeSpec, responseContext, responseText, send, setSender, setSocket };
