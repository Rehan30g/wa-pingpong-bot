const { setupIsolatedTestEnv } = require("./helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("wa-test-ai-");

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const agent = require("../ai/group-agent");
const memoryStore = require("../ai/memory-store");

test("compact grup mengulang JSON model yang rusak tanpa menghapus konteks lama", async () => {
  const groupId = "compact-invalid-test@g.us";
  agent.resetGroupContext(groupId);
  for (let i = 0; i < 8; i++) agent.remember(groupId, { sender: "R", senderId: "628123456789", text: `Fakta ${i}` });
  const prior = memoryStore.getGroupMemory(groupId).glm;
  let calls = 0;
  const glmClient = { chatCompletion: async () => {
    calls++;
    return { text: calls === 1 ? '{"glm_memory":"terpotong' : JSON.stringify({ ops: [{ op: "add", id: 0, kind: "fakta", text: "Fakta terverifikasi" }], jev_context: "Topik fakta", people: [], relationships: [] }) };
  } };
  assert.equal(await agent.compactGroupMemory(groupId, { glmClient }), true);
  assert.equal(calls, 2);
  assert.equal(memoryStore.getGroupMemory(groupId).glm, "- (fakta) Fakta terverifikasi");
  assert.notEqual(prior, memoryStore.getGroupMemory(groupId).glm);
  agent.resetGroupContext(groupId);
});

test("compact grup gagal tertutup jika dua respons model rusak", async () => {
  const groupId = "compact-double-invalid@g.us";
  agent.resetGroupContext(groupId);
  for (let i = 0; i < 8; i++) agent.remember(groupId, { sender: "R", senderId: "628123456789", text: `Fakta ${i}` });
  const before = memoryStore.getGroupMemory(groupId).glm;
  const historyBefore = agent.getHistory(groupId).length;
  let calls = 0;
  await assert.rejects(agent.compactGroupMemory(groupId, { glmClient: { chatCompletion: async () => { calls++; return { text: '{"broken":' }; } } }), /compact_output_invalid_after_retry/);
  assert.equal(calls, 2);
  assert.equal(memoryStore.getGroupMemory(groupId).glm, before);
  assert.equal(agent.getHistory(groupId).length, historyBefore);
  agent.resetGroupContext(groupId);
});

test("reset saat compact berjalan menolak hasil model lama termasuk profil dan relasi", async () => {
  const groupId = "compact-reset-race@g.us";
  const phone = "628123456789";
  const other = "628999999999";
  agent.resetGroupContext(groupId);
  for (let i = 0; i < 8; i++) agent.remember(groupId, { sender: "R", senderId: phone, text: `Fakta ${i}` });
  let release;
  let called;
  const entered = new Promise((resolve) => { called = resolve; });
  const resultReady = new Promise((resolve) => { release = resolve; });
  const compacting = agent.compactGroupMemory(groupId, { glmClient: { chatCompletion: async () => { called(); await resultReady; return { text: JSON.stringify({ ops: [{ op: "add", id: 0, kind: "fakta", text: "memori basi" }], jev_context: "konteks basi", people: [{ phone, name: "R", profile: "profil basi", relation: "relasi basi" }], relationships: [{ a: phone, b: other, summary: "hubungan basi" }] }) }; } } });
  await entered;
  agent.resetGroupContext(groupId);
  release();
  assert.equal(await compacting, false);
  assert.equal(memoryStore.getGroupMemory(groupId).glm, "Belum ada memori terkompresi.");
  assert.equal(memoryStore.getPersonForChat(phone, groupId)?.profile || "", "");
  assert.equal(memoryStore.getRelationshipForChat(phone, other, groupId), null);
});

test.after(() => {
  cleanup();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeMockAiServer(hangFirstDecision = true) {
  const state = { decisions: [], chatCalls: [] };
  const mock = {
    state,
    decision: { choice: "reply", confidence: 0.9 },
    gratitude: { choice: "not_gratitude", confidence: 0.99 },
    reply: "Oke, aku jawab ya.",
  };
  let releaseFirstDecision;
  const firstDecisionGate = new Promise((resolve) => { releaseFirstDecision = resolve; });
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", async () => {
      if (req.url === "/api/alpha/decisions") {
        state.decisions.push(JSON.parse(body || "{}"));
        if (hangFirstDecision && state.decisions.length === 1) await firstDecisionGate;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          answers: {
            action: mock.decision,
            gratitude_target: mock.gratitude,
          },
        }));
        return;
      }
      if (req.url === "/api/v1/chat/completions") {
        state.chatCalls.push(JSON.parse(body || "{}"));
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: mock.reply } }] }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  const listen = () =>
    new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
    });
  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return {
    state,
    releaseFirstDecision,
    setDecision: (decision) => { mock.decision = decision; },
    setReply: (reply) => { mock.reply = reply; },
    listen,
    close,
  };
}

function makeAiSock() {
  const sent = [];
  const reads = [];
  return {
    sent,
    reads,
    sendMessage: async (jid, content, options) => {
      sent.push({ jid, ...content, options });
      return { key: { id: `sent-${sent.length}` } };
    },
    readMessages: async (keys) => reads.push(...keys.map((k) => k.id)),
    sendPresenceUpdate: async () => {},
  };
}

function aiMessage(id) {
  return { key: { id, remoteJid: "queue@g.us" } };
}

async function withMockAiServer(runTest, hangFirstDecision = true) {
  const mock = makeMockAiServer(hangFirstDecision);
  const oldEnv = {
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    AI_DEBOUNCE_MS: process.env.AI_DEBOUNCE_MS,
    OPENROUTER_BASE_URL: process.env.OPENROUTER_BASE_URL,
    AI_PROVIDER_SUPPORTS_VIDEO: process.env.AI_PROVIDER_SUPPORTS_VIDEO,
  };
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.AI_DEBOUNCE_MS = "50";
  process.env.OPENROUTER_BASE_URL = await mock.listen();
  process.env.AI_PROVIDER_SUPPORTS_VIDEO = "true";
  agent.resetHistories();
  try {
    await runTest(mock);
  } finally {
    agent.resetHistories();
    await mock.close();
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("choiceConfidence memakai confidence atau probabilitas pilihan", () => {
  assert.equal(agent.choiceConfidence({ choice: "reply", confidence: 0.91 }), 0.91);
  assert.equal(agent.choiceConfidence({ choice: "reply", probabilities: { reply: 0.83 } }), 0.83);
  assert.equal(agent.choiceConfidence(null), 0);
});

test("cleanReply membuang code fence dan membatasi panjang bubble", () => {
  assert.equal(agent.cleanReply("```\nHalo!\n```", 100), "Halo!");
  assert.equal(agent.cleanReply("1234567890", 6), "12345…");
});

test("parseGeneratedReply menerima JSON biasa dan JSON code fence", () => {
  assert.deepEqual(
    agent.parseGeneratedReply('{"text":"halo","reply_to_entry_id":12}', 100),
    { text: "halo", replyToEntryId: 12 },
  );
  assert.deepEqual(
    agent.parseGeneratedReply('```json\n{"text":"standalone","reply_to_entry_id":null}\n```', 100),
    { text: "standalone", replyToEntryId: null },
  );
});

test("riwayat grup terpisah dan dibatasi", () => {
  const oldLimit = process.env.AI_HISTORY_LIMIT;
  process.env.AI_HISTORY_LIMIT = "3";
  agent.resetHistories();

  agent.remember("grup-a", { sender: "A", text: "satu" });
  agent.remember("grup-a", { sender: "B", text: "dua" });
  agent.remember("grup-a", { sender: "C", text: "tiga" });
  agent.remember("grup-a", { sender: "D", text: "empat" });
  agent.remember("grup-b", { sender: "E", text: "sendiri" });

  assert.deepEqual(agent.getHistory("grup-a").map((x) => x.text), ["dua", "tiga", "empat"]);
  assert.deepEqual(agent.getHistory("grup-b").map((x) => x.text), ["sendiri"]);

  if (oldLimit === undefined) delete process.env.AI_HISTORY_LIMIT;
  else process.env.AI_HISTORY_LIMIT = oldLimit;
  agent.resetHistories();
});

test("batas compact selalu konsisten dengan kapasitas riwayat", () => {
  const previous = {
    AI_HISTORY_LIMIT: process.env.AI_HISTORY_LIMIT,
    AI_COMPACT_TRIGGER: process.env.AI_COMPACT_TRIGGER,
    AI_COMPACT_RETAIN: process.env.AI_COMPACT_RETAIN,
  };
  process.env.AI_HISTORY_LIMIT = "8";
  process.env.AI_COMPACT_TRIGGER = "18";
  process.env.AI_COMPACT_RETAIN = "99";

  const current = agent.config();
  assert.equal(current.historyLimit, 8);
  assert.equal(current.compactTrigger, 8);
  assert.equal(current.compactRetain, 7);

  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("prompt GLM meminta gaya singkat tanpa Markdown", () => {
  agent.resetHistories();
  agent.remember("grup", { sender: "Budi", text: "Server masih 502" });
  const messages = agent.buildChatMessages({
    groupId: "grup",
    latestMessage: { sender: "Ani", text: "Terus cek apa?" },
    quotedText: "Server masih 502",
  });

  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /Jangan gunakan heading, tabel, code fence, atau link Markdown/);
  assert.match(messages[1].content, /Budi \[nomor-tidak-diketahui\]: Server masih 502/);
  assert.match(messages[1].content, /Ani: Terus cek apa/);
});

test("nama bot di teks dianggap mention dengan batas kata", () => {
  assert.equal(agent.textMentionsBotName("Grad, bantu dong", "Grad"), true);
  assert.equal(agent.textMentionsBotName("@grad kenapa langit biru?", "Grad"), true);
  assert.equal(agent.textMentionsBotName("gradient warnanya bagus", "Grad"), false);
  assert.equal(agent.textMentionsBotName("Makasih Budi", "Grad"), false);
});

test("buildChatMessages melampirkan gambar dan frame video, tanpa video data URL", () => {
  agent.resetHistories();
  const withImage = agent.buildChatMessages({
    groupId: "img",
    latestMessage: { sender: "Ani", text: "lihat nih" },
    quotedText: "",
    media: { type: "image", dataUrl: "data:image/jpeg;base64,QUJD" },
  });
  assert.ok(Array.isArray(withImage[1].content), "konten harus multipart saat ada gambar");
  assert.equal(withImage[1].content.at(-1).type, "image_url");
  assert.equal(withImage[1].content.at(-1).image_url.url, "data:image/jpeg;base64,QUJD");

  const withVideo = agent.buildChatMessages({
    groupId: "vid",
    latestMessage: { sender: "Ani", text: "tengok ini" },
    quotedText: "",
    media: { type: "video", dataUrl: "data:video/mp4;base64,QUJD" },
  });
  assert.equal(typeof withVideo[1].content, "string", "video mentah tidak boleh dikirim sebagai data URL");

  const withFrame = agent.buildChatMessages({
    groupId: "vid-frame",
    latestMessage: { sender: "Ani", text: "tengok ini" },
    quotedText: "",
    media: { type: "video", frameDataUrl: "data:image/jpeg;base64,QUJD" },
  });
  assert.equal(withFrame[1].content.at(-1).type, "image_url");
  assert.equal(withFrame[1].content.at(-1).image_url.url, "data:image/jpeg;base64,QUJD");

  const plain = agent.buildChatMessages({
    groupId: "img",
    latestMessage: { sender: "Ani", text: "halo" },
    quotedText: "",
    media: { type: "image", dataUrl: "bukan-data-url" },
  });
  assert.equal(typeof plain[1].content, "string", "data URL tidak valid harus diabaikan");
});

test("ekstraksi frame gagal dengan aman bila ffmpeg tidak tersedia", async () => {
  const { extractVideoFrame } = require("../ai/media/video-frame");
  const { EventEmitter } = require("node:events");
  const result = await extractVideoFrame(Buffer.from("video"), {
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdin = { on() {}, end() {} };
      child.kill = () => {};
      queueMicrotask(() => child.emit("error", new Error("ENOENT")));
      return child;
    },
  });
  assert.equal(result, null);
});

test("media dari percakapan aktif lama ikut dilampirkan ke GLM", () => {
  agent.resetHistories();
  agent.remember("history-media", {
    sender: "Ani",
    senderId: "+6281111",
    text: "ini gambar errornya",
    hasImage: true,
    media: { type: "image", dataUrl: "data:image/jpeg;base64,TEFNQQ==" },
  });

  const messages = agent.buildChatMessages({
    groupId: "history-media",
    latestMessage: { sender: "Budi", sender_id: "+6282222", text: "menurutmu kenapa?" },
    quotedText: "",
  });
  assert.ok(Array.isArray(messages[1].content));
  assert.ok(messages[1].content.some((part) => part.type === "image_url" && part.image_url.url.includes("TEFNQQ==")));
  assert.ok(messages[1].content.some((part) => part.type === "text" && /Media lama dari #\d+ Ani/.test(part.text)));
});

test("jumlah media aktif yang disimpan mengikuti AI_HISTORY_MEDIA_LIMIT", () => {
  const previous = process.env.AI_HISTORY_MEDIA_LIMIT;
  process.env.AI_HISTORY_MEDIA_LIMIT = "2";
  agent.resetHistories();
  for (let index = 1; index <= 3; index++) {
    agent.remember("media-limit", {
      sender: "Ani",
      text: `gambar ${index}`,
      hasImage: true,
      media: { type: "image", dataUrl: `data:image/jpeg;base64,${index}` },
    });
  }
  assert.equal(agent.getHistory("media-limit").filter((item) => item.media).length, 2);
  assert.equal(agent.getHistory("media-limit")[0].has_image, true, "penanda media lama tetap dipertahankan");
  if (previous === undefined) delete process.env.AI_HISTORY_MEDIA_LIMIT;
  else process.env.AI_HISTORY_MEDIA_LIMIT = previous;
  agent.resetHistories();
});

test("processGroupMessage mengirim media ke GLM dan sinyal ke Jev", async () => {
  await withMockAiServer(async (mock) => {
    const sock = makeAiSock();
    const result = await agent.processGroupMessage({
      sock,
      message: aiMessage("img1"),
      groupId: "image@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "lihat nih",
      explicitMention: true,
      replyToBot: false,
      quotedText: "",
      media: { type: "image", dataUrl: "data:image/jpeg;base64,QUJD" },
    });

    assert.equal(result.action, "reply");
    const decisionState = mock.state.decisions[0].state.signals;
    assert.equal(decisionState.has_image, true);
    assert.equal(decisionState.has_video, false);
    assert.equal(
      agent.getHistory("image@g.us").find((entry) => entry.sender === "Ani").has_image,
      true,
      "pesan manusia dengan gambar harus tercatat has_image",
    );
    const content = mock.state.chatCalls[0].messages.at(-1).content;
    assert.ok(Array.isArray(content), "request GLM harus membawa gambar");
    assert.equal(content.at(-1).type, "image_url");
  }, false);
});

test("processGroupMessage mengirim frame video sebagai image_url ke GLM", async () => {
  await withMockAiServer(async (mock) => {
    const sock = makeAiSock();
    const result = await agent.processGroupMessage({
      sock,
      message: aiMessage("vid1"),
      groupId: "video@g.us",
      senderId: "+6281111",
      senderName: "Budi",
      text: "[mengirim video]",
      explicitMention: true,
      replyToBot: false,
      quotedText: "",
      media: { type: "video", frameDataUrl: "data:image/jpeg;base64,QUJD" },
    });

    assert.equal(result.action, "reply");
    const decisionState = mock.state.decisions[0].state.signals;
    assert.equal(decisionState.has_video, true);
    const content = mock.state.chatCalls[0].messages.at(-1).content;
    assert.ok(Array.isArray(content), "request GLM harus membawa frame video");
    assert.equal(content.at(-1).type, "image_url");
  }, false);
});

test("Jev menerima perbedaan stiker, GIF, dan lampiran", async () => {
  await withMockAiServer(async (mock) => {
    const sock = makeAiSock();
    await agent.processGroupMessage({
      sock,
      message: aiMessage("sticker-kind"),
      groupId: "sticker-kind@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "[mengirim stiker]",
      explicitMention: false,
      replyToBot: false,
      quotedText: "",
      media: { type: "video", kind: "sticker", format: "gif", dataUrl: "data:video/mp4;base64,QUJD" },
    });
    const signals = mock.state.decisions[0].state.signals;
    assert.equal(signals.media_kind, "sticker");
    assert.equal(signals.media_format, "gif");
    assert.equal(signals.is_sticker, true);
    assert.equal(signals.is_attachment, false);
    assert.equal(signals.is_gif, true);
  }, false);
});

test("GLM dapat memilih pesan lama untuk di-reply atau mengirim standalone", async () => {
  await withMockAiServer(async (mock) => {
    const sock = makeAiSock();
    mock.setReply(JSON.stringify({ text: "Jawaban pertama", reply_to_entry_id: null }));
    await agent.processGroupMessage({
      sock,
      message: aiMessage("select-1"),
      groupId: "select-reply@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "pertanyaan awal",
      explicitMention: true,
      replyToBot: false,
      quotedText: "",
    });
    const target = agent.getHistory("select-reply@g.us").find((item) => item.text === "pertanyaan awal");
    assert.equal(sock.sent[0].options, undefined, "null harus dikirim tanpa quote");

    mock.setReply(JSON.stringify({ text: "Aku jawab yang awal", reply_to_entry_id: target.entry_id }));
    const secondMessage = { key: { id: "select-2", remoteJid: "select-reply@g.us" }, message: { conversation: "lanjut" } };
    await agent.processGroupMessage({
      sock,
      message: secondMessage,
      groupId: "select-reply@g.us",
      senderId: "+6282222",
      senderName: "Budi",
      text: "lanjut",
      explicitMention: true,
      replyToBot: false,
      quotedText: "",
    });
    assert.equal(sock.sent[1].options.quoted.key.id, "select-1");
  }, false);
});

test("processGroupMessage mengirim ulang gambar lama saat membalas pesan berikutnya", async () => {
  await withMockAiServer(async (mock) => {
    const sock = makeAiSock();
    await agent.processGroupMessage({
      sock,
      message: aiMessage("old-img"),
      groupId: "old-image@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "lihat error ini",
      explicitMention: true,
      replyToBot: false,
      quotedText: "",
      media: { type: "image", dataUrl: "data:image/jpeg;base64,R0FNQkFS" },
    });
    await agent.processGroupMessage({
      sock,
      message: aiMessage("followup-img"),
      groupId: "old-image@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "jadi penyebabnya apa?",
      explicitMention: true,
      replyToBot: false,
      quotedText: "",
    });

    const followupContent = mock.state.chatCalls[1].messages.at(-1).content;
    assert.ok(Array.isArray(followupContent));
    assert.ok(followupContent.some((part) => part.type === "image_url" && part.image_url.url.includes("R0FNQkFS")));
  }, false);
});

test("read receipt dan status mengetik memakai API Baileys", async () => {
  const calls = [];
  const sock = {
    readMessages: async (keys) => calls.push(["read", keys]),
    sendPresenceUpdate: async (state, jid) => calls.push([state, jid]),
  };
  const message = { key: { remoteJid: "grup@g.us", id: "pesan-1" } };

  await agent.markRead(sock, message);
  await agent.setTyping(sock, "grup@g.us", "composing");
  await agent.setTyping(sock, "grup@g.us", "paused");

  assert.deepEqual(calls, [
    ["read", [message.key]],
    ["composing", "grup@g.us"],
    ["paused", "grup@g.us"],
  ]);
});

test("prompt membedakan identitas berdasarkan nomor, bukan nama saja", () => {
  agent.resetHistories();
  agent.remember("identitas", { sender: "Rian", senderId: "+628511111111", text: "Pesan pertama" });
  agent.remember("identitas", { sender: "Rian", senderId: "+628522222222", text: "Pesan orang lain" });
  const messages = agent.buildChatMessages({
    groupId: "identitas",
    latestMessage: { sender: "Rian", sender_id: "+628522222222", text: "Pesan orang lain" },
    quotedText: "",
  });
  assert.match(messages[1].content, /Rian \[\+628511111111\]/);
  assert.match(messages[1].content, /Rian \[\+628522222222\]/);
});

test("processGroupMessage menyimpan senderId dari argumen tanpa ReferenceError", async () => {
  const oldKey = process.env.OPENROUTER_API_KEY;
  const oldDebounce = process.env.AI_DEBOUNCE_MS;
  process.env.OPENROUTER_API_KEY = "test-key-tidak-dikirim";
  process.env.AI_DEBOUNCE_MS = "60000";
  agent.resetHistories();

  const pending = agent.processGroupMessage({
    sock: {},
    message: { key: { id: "runtime-1", remoteJid: "runtime@g.us" } },
    groupId: "runtime@g.us",
    senderId: "+6285212345678 (085212345678)",
    senderName: "Rehan",
    text: "Grad",
    explicitMention: true,
    replyToBot: false,
    quotedText: "",
  });

  assert.equal(agent.getHistory("runtime@g.us")[0].sender_id, "+6285212345678 (085212345678)");
  agent.resetHistories();
  assert.equal((await pending).action, "superseded");

  if (oldKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = oldKey;
  if (oldDebounce === undefined) delete process.env.AI_DEBOUNCE_MS;
  else process.env.AI_DEBOUNCE_MS = oldDebounce;
});

test("pesan saat evaluasi berjalan mengantri dan tetap diproses, tidak dibatalkan", async () => {
  await withMockAiServer(async (mock) => {
    const sock = makeAiSock();
    const p1 = agent.processGroupMessage({
      sock,
      message: aiMessage("m1"),
      groupId: "queue@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "pertanyaan satu",
      explicitMention: false,
      replyToBot: false,
      quotedText: "",
    });
    await sleep(150); // debounce selesai, evaluasi m1 sedang berjalan (menunggu Jev)
    const p2 = agent.processGroupMessage({
      sock,
      message: aiMessage("m2"),
      groupId: "queue@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "pertanyaan dua",
      explicitMention: false,
      replyToBot: false,
      quotedText: "",
    });
    await sleep(150); // evaluasi m2 masuk antrian di belakang m1
    mock.releaseFirstDecision();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.action, "reply", "evaluasi yang berjalan tidak boleh dibatalkan pesan baru");
    assert.equal(r2.action, "reply", "pesan baru harus diproses setelah antrian");
    assert.equal(sock.sent.length, 2);
    assert.deepEqual(
      [...sock.reads].sort(),
      ["m1", "m2"],
      "read receipt dikirim saat Jev merespons tiap pesan",
    );
    assert.equal(mock.state.decisions.length, 2);
    const firstReplyContent = mock.state.chatCalls[0].messages.at(-1).content;
    const firstReplyText = Array.isArray(firstReplyContent)
      ? firstReplyContent.find((part) => part.type === "text")?.text || ""
      : firstReplyContent;
    assert.doesNotMatch(
      firstReplyText,
      /pertanyaan dua/,
      "GLM untuk pesan pertama tidak boleh melihat pesan yang datang setelah evaluasi dimulai",
    );
  });
});

test("clear membatalkan evaluasi aktif dan antrean lama", async () => {
  await withMockAiServer(async (mock) => {
    const sock = makeAiSock();
    const groupId = "clear-race@g.us";
    const p1 = agent.processGroupMessage({
      sock,
      message: aiMessage("clear-1"),
      groupId,
      senderId: "+6281111",
      senderName: "Ani",
      text: "pesan lama satu",
      explicitMention: true,
      replyToBot: false,
      quotedText: "",
    });
    await sleep(150);
    const p2 = agent.processGroupMessage({
      sock,
      message: aiMessage("clear-2"),
      groupId,
      senderId: "+6282222",
      senderName: "Budi",
      text: "pesan lama dua",
      explicitMention: true,
      replyToBot: false,
      quotedText: "",
    });
    await sleep(150);

    agent.clearConversation(groupId);
    mock.releaseFirstDecision();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(r1.action, "superseded");
    assert.equal(r2.action, "superseded");
    assert.equal(sock.sent.filter((item) => !item.react).length, 0, "evaluasi dari konteks sebelum clear tidak boleh membalas (reaction 👀 antrean tidak dihitung)");
    assert.equal(mock.state.chatCalls.length, 0, "GLM tidak boleh dijalankan untuk konteks yang sudah dihapus");
  });
});

test("lanjutan percakapan dengan bot dijawab meski confidence Jev rendah", async () => {
  await withMockAiServer(async (mock) => {
    mock.setDecision({ choice: "reply", confidence: 0.4 }); // di bawah replyConfidence 0.55
    const sock = makeAiSock();
    agent.remember("dialog@g.us", { sender: "Grad", senderId: "BOT", text: "Hai Rehan, ada apa?", isBot: true });

    const result = await agent.processGroupMessage({
      sock,
      message: aiMessage("d1"),
      groupId: "dialog@g.us",
      senderId: "+6281111",
      senderName: "Rehan",
      text: "Mau lihat ga art baru ku?",
      explicitMention: false,
      replyToBot: false,
      quotedText: "",
    });
    assert.equal(result.action, "reply", "pesan lanjutan dialog bot harus dijawab walau confidence rendah");
    assert.equal(sock.sent.length, 1);
  }, false);
});

test("percakapan antarmanusia tetap diabaikan walau confidence rendah", async () => {
  await withMockAiServer(async (mock) => {
    mock.setDecision({ choice: "reply", confidence: 0.4 });
    const sock = makeAiSock();
    agent.remember("human@g.us", { sender: "Andi", senderId: "+628333", text: "Nanti makan di mana?" });

    const result = await agent.processGroupMessage({
      sock,
      message: aiMessage("h1"),
      groupId: "human@g.us",
      senderId: "+628444",
      senderName: "Sari",
      text: "Di warung depan saja.",
      explicitMention: false,
      replyToBot: false,
      quotedText: "",
    });
    assert.equal(result.action, "ignore", "confidence rendah tanpa konteks bot harus tetap diam");
    assert.equal(sock.sent.length, 0);
  }, false);
});

// Sejak 27 Sep: untuk pesan yang ditujukan ke bot, Jev hanya memutuskan diam/tidak;
// GLM yang memilih reaction vs teks vs stiker (Jev memberi 👍 untuk "iyap, simpan dong").
async function withScriptedGlm(options, run) {
  const { createMockOpenRouter } = require("./helpers/mock-openrouter");
  const mock = await createMockOpenRouter(options).start();
  agent.resetHistories();
  try {
    await run(mock);
  } finally {
    agent.resetHistories();
    await mock.stop();
  }
}

const dialogueArgs = (sock, groupId, text, id) => ({
  sock, message: { key: { id, remoteJid: groupId } }, groupId, senderId: "+6281111", senderName: "Rehan",
  text, explicitMention: false, replyToBot: false, quotedText: "",
});

test("konfirmasi singkat dalam dialog bot: GLM yang memilih reaction (tool react, tanpa teks)", async () => {
  const { toolCall } = require("./helpers/mock-openrouter");
  await withScriptedGlm({ decision: { choice: "react_ack", confidence: 0.8 }, chat: [{ content: null, tool_calls: [toolCall("react", { emoji: "👍" })] }, ""] }, async (mock) => {
    const sock = makeAiSock();
    agent.remember("ack@g.us", { sender: "Grad", senderId: "BOT", text: "Bagus tuh, karya mu sendiri?", isBot: true });
    const result = await agent.processGroupMessage(dialogueArgs(sock, "ack@g.us", "iyap", "a1"));
    assert.equal(result.action, "react", "konfirmasi ke bot harus dapat reaction, bukan diabaikan");
    assert.equal(result.emoji, "👍");
    assert.equal(result.decision.jevAction, "react_ack");
    assert.ok(mock.state.chat[0].tools.some((t) => t.function?.name === "react"));
    assert.match(JSON.stringify(mock.state.chat[0].messages[0]), /cukup reaction lewat tool react/);
    assert.deepEqual(sock.sent.map((item) => item.react?.text || item.text), ["👍"]);
    assert.equal(sock.sent[0].react.key.id, "a1", "reaction ke pesan pemicu");
  });
});

test("'iyap, simpan dong' dalam dialog bot: Jev bilang react_ack, tapi GLM mengerjakan permintaannya", async () => {
  await withScriptedGlm({ decision: { choice: "react_ack", confidence: 0.9 }, chat: ["Oke, udah kusimpan."] }, async () => {
    const sock = makeAiSock();
    agent.remember("ack2@g.us", { sender: "Grad", senderId: "BOT", text: "Tebakanku: kamu lagi kesal. Bener nggak?", isBot: true });
    const result = await agent.processGroupMessage(dialogueArgs(sock, "ack2@g.us", "Iyap, simpan dong", "a2"));
    assert.equal(result.action, "reply");
    assert.deepEqual(sock.sent.map((item) => item.text), ["Oke, udah kusimpan."]);
    assert.ok(!sock.sent.some((item) => item.react), "tidak ada 👍 otomatis dari Jev");
  });
});

test("ajakan main ke bot (Jev react_laugh) tidak lagi dibalas stiker acak; GLM menjawab", async () => {
  await withScriptedGlm({ decision: { choice: "react_laugh", confidence: 0.9 }, chat: ["Siap, kirim aja stikernya!"] }, async () => {
    const sock = makeAiSock();
    const result = await agent.processGroupMessage({ ...dialogueArgs(sock, "game@g.us", "Grad, aku akan kirim stiker, dan kamu tebak apa maksud stiker ini", "g1"), explicitMention: true });
    assert.equal(result.action, "reply");
    assert.deepEqual(sock.sent.map((item) => item.text), ["Siap, kirim aja stikernya!"]);
  });
});

test("reaction Jev untuk obrolan yang tidak ditujukan ke bot tetap instan (tanpa GLM)", async () => {
  await withScriptedGlm({ decision: { choice: "react_laugh", confidence: 0.95 }, chat: ["tidak boleh dipanggil"] }, async (mock) => {
    const sock = makeAiSock();
    agent.remember("amb@g.us", { sender: "Ani", senderId: "+6282222", text: "eh kemarin aku kepleset di depan dosen", isBot: false });
    const result = await agent.processGroupMessage(dialogueArgs(sock, "amb@g.us", "WKWKWK sumpah malu banget", "x1"));
    assert.equal(result.action, "react");
    assert.equal(result.emoji, "😂");
    assert.equal(mock.state.chat.length, 0);
  });
});

test("reaction heart untuk orang lain tidak dicuri bot", async () => {
  await withMockAiServer(async (mock) => {
    mock.setDecision({ choice: "react_heart", confidence: 0.9 });
    mock.gratitude = { choice: "other_person", confidence: 0.9 };
    const sock = makeAiSock();
    agent.remember("heart@g.us", { sender: "Grad", senderId: "BOT", text: "Semangat ya!", isBot: true });

    const result = await agent.processGroupMessage({
      sock,
      message: aiMessage("h1"),
      groupId: "heart@g.us",
      senderId: "+6281111",
      senderName: "Rehan",
      text: "Makasih Budi sayang",
      explicitMention: false,
      replyToBot: false,
      quotedText: "",
    });
    assert.equal(result.action, "ignore", "apresiasi untuk orang lain tidak boleh direact bot");
    assert.equal(sock.sent.length, 0);
  }, false);
});

test("pesan dalam jendela debounce yang sama digabung (superseded)", async () => {
  await withMockAiServer(async (mock) => {
    const sock = makeAiSock();
    const p1 = agent.processGroupMessage({
      sock,
      message: aiMessage("m1"),
      groupId: "burst@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "satu",
      explicitMention: false,
      replyToBot: false,
      quotedText: "",
    });
    const p2 = agent.processGroupMessage({
      sock,
      message: aiMessage("m2"),
      groupId: "burst@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "dua",
      explicitMention: false,
      replyToBot: false,
      quotedText: "",
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.action, "superseded");
    assert.equal(r2.action, "reply");
    assert.equal(sock.sent.length, 1);
    assert.deepEqual([...sock.reads].sort(), ["m1", "m2"], "yang digabung pun ditandai dibaca");
    assert.equal(mock.state.decisions.length, 1);
  }, false);
});

test("pesan ke Grad yang antre di belakang evaluasi berjalan langsung dibaca + di-react 👀", async () => {
  await withMockAiServer(async (mock) => {
    const sock = makeAiSock();
    const base = { sock, groupId: "queue@g.us", senderId: "+6281111", senderName: "Ani", replyToBot: false, quotedText: "" };
    const p1 = agent.processGroupMessage({ ...base, message: aiMessage("m1"), text: "pertanyaan satu", explicitMention: false });
    await sleep(150); // evaluasi m1 berjalan (menunggu Jev)
    const p2 = agent.processGroupMessage({ ...base, message: aiMessage("m2"), text: "@Grad tolong yang ini", explicitMention: true });
    await sleep(50);
    // Sebelum antrean jalan: sudah dicentang biru dan di-react.
    assert.ok(sock.reads.includes("m2"), "pesan yang antre langsung ditandai dibaca");
    const ack = sock.sent.find((item) => item.react?.key?.id === "m2");
    assert.equal(ack?.react?.text, "👀");
    mock.releaseFirstDecision();
    await Promise.all([p1, p2]);
    // Pesan biasa (tanpa tag) tidak mendapat reaction antrean.
    assert.ok(!sock.sent.some((item) => item.react?.key?.id === "m1" && item.react?.text === "👀"));
  });
});

test("tag/reply ke Grad memakai debounce pendek; pesan biasa tetap jeda penuh", async () => {
  const oldDirect = process.env.AI_DEBOUNCE_DIRECT_MS;
  try {
    await withMockAiServer(async () => {
      process.env.AI_DEBOUNCE_MS = "500";
      process.env.AI_DEBOUNCE_DIRECT_MS = "20";
      const sock = makeAiSock();
      const run = async (id, groupId, explicitMention, replyToBot) => {
        const started = Date.now();
        await agent.processGroupMessage({
          sock, message: aiMessage(id), groupId, senderId: "+6281111", senderName: "Ani",
          text: "halo", explicitMention, replyToBot, quotedText: "",
        });
        return Date.now() - started;
      };
      // Waktu total = debounce + evaluasi mock; yang dibandingkan hanya apakah jeda 500 ms terpakai.
      const tagged = await run("d1", "direct1@g.us", true, false);
      const replied = await run("d2", "direct2@g.us", false, true);
      const plain = await run("d3", "direct3@g.us", false, false);
      assert.ok(tagged < plain - 300, `tag lebih cepat dari pesan biasa (${tagged} vs ${plain})`);
      assert.ok(replied < plain - 300, `reply ke Grad lebih cepat dari pesan biasa (${replied} vs ${plain})`);
    }, false);
  } finally {
    if (oldDirect === undefined) delete process.env.AI_DEBOUNCE_DIRECT_MS;
    else process.env.AI_DEBOUNCE_DIRECT_MS = oldDirect;
  }
});

test("evaluasi antrean yang basi (ada pesan lebih baru) dilewati", async () => {
  await withMockAiServer(async (mock) => {
    // Jendela waktu dilebarkan supaya tidak rapuh saat mesin sibuk (dipulihkan withMockAiServer).
    process.env.AI_DEBOUNCE_MS = "200";
    const sock = makeAiSock();
    const p1 = agent.processGroupMessage({
      sock,
      message: aiMessage("m1"),
      groupId: "stale@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "pertanyaan satu",
      explicitMention: false,
      replyToBot: false,
      quotedText: "",
    });
    await sleep(250); // evaluasi m1 sedang berjalan
    const p2 = agent.processGroupMessage({
      sock,
      message: aiMessage("m2"),
      groupId: "stale@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "pertanyaan dua",
      explicitMention: false,
      replyToBot: false,
      quotedText: "",
    });
    await sleep(250); // evaluasi m2 masuk antrian
    const p3 = agent.processGroupMessage({
      sock,
      message: aiMessage("m3"),
      groupId: "stale@g.us",
      senderId: "+6281111",
      senderName: "Ani",
      text: "pertanyaan tiga",
      explicitMention: false,
      replyToBot: false,
      quotedText: "",
    });
    await sleep(20); // m3 masih dalam jendela debounce
    mock.releaseFirstDecision();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.action, "reply");
    assert.equal(r2.action, "superseded", "evaluasi basi dilewati, pesan terbaru mewakili");
    assert.equal(r3.action, "reply");
    assert.equal(sock.sent.length, 2);
    // 28 Nov (owner: "keterima → kebaca lama"): centang biru dikirim begitu jeda tunggu
    // pesan itu habis, jadi m2 terbaca walau evaluasinya kemudian dilewati karena basi.
    assert.deepEqual([...sock.reads].sort(), ["m1", "m2", "m3"]);
    assert.equal(mock.state.decisions.length, 2);
  });
});

test("[[lanjut]] memecah obrolan jadi beberapa bubble; jawaban berdaftar tetap satu bubble", async () => {
  await withScriptedGlm({ chat: ["wkwk dosennya lagi ngedongeng ya [[lanjut]] tahan ni, bentar lagi istirahat"] }, async () => {
    const sock = makeAiSock();
    const result = await agent.processGroupMessage({ ...dialogueArgs(sock, "bubble@g.us", "grad aku ngantuk bgt di kelas", "b1"), explicitMention: true });
    assert.equal(result.action, "reply");
    assert.deepEqual(sock.sent.map((item) => item.text), ["wkwk dosennya lagi ngedongeng ya", "tahan ni, bentar lagi istirahat"]);
    assert.equal(result.text, "wkwk dosennya lagi ngedongeng ya\ntahan ni, bentar lagi istirahat");
    assert.deepEqual(agent.getHistory("bubble@g.us").filter((item) => item.is_bot).map((item) => item.text), ["wkwk dosennya lagi ngedongeng ya", "tahan ni, bentar lagi istirahat"]);
  });
  await withScriptedGlm({ chat: ["harganya beda tipis:\n\n• *A*: Rp10 ribu\n• *B*: Rp12 ribu [[lanjut]] btw murah semua"] }, async () => {
    const sock = makeAiSock();
    await agent.processGroupMessage({ ...dialogueArgs(sock, "bubble2@g.us", "grad bandingin harga A sama B", "b2"), explicitMention: true });
    assert.equal(sock.sent.length, 1, "daftar informatif tidak dipecah");
    assert.ok(!sock.sent[0].text.includes("[[lanjut]]"));
  });
});

test("chatBubbles: balasan satu paragraf dipecah seperti orang ngetik beruntun", () => {
  const { chatBubbles } = require("../ai/humanize");
  const previous = process.env.AI_AUTO_BUBBLES;
  delete process.env.AI_AUTO_BUBBLES;
  try {
    assert.deepEqual(chatBubbles("belum, kenapa emang?"), ["belum", "kenapa emang?"]);
    assert.deepEqual(chatBubbles("Maya bener. Sydney cuma kota terbesarnya."), ["Maya bener.", "Sydney cuma kota terbesarnya."]);
    assert.deepEqual(chatBubbles("satu. dua dua. tiga tiga. empat empat."), ["satu. dua dua.", "tiga tiga.", "empat empat."], "pecahan 1 kata digabung");
    assert.deepEqual(chatBubbles("a a. b b. c c. d d."), ["a a.", "b b.", "c c. d d."], "maks 3 bubble");
    // Yang tidak dipecah: jawaban satu kata, koma tanpa isi di kanan, angka bertitik, link, daftar.
    assert.deepEqual(chatBubbles("iya"), ["iya"]);
    assert.deepEqual(chatBubbles("lagi rebahan sih, kenapa"), ["lagi rebahan sih, kenapa"]);
    assert.deepEqual(chatBubbles("Harga emas Rp2.501.000 per gram."), ["Harga emas Rp2.501.000 per gram."]);
    assert.deepEqual(chatBubbles("cek di https://a.com. udah"), ["cek di https://a.com. udah"]);
    assert.deepEqual(chatBubbles("pilihan:\n• A\n• B"), ["pilihan:\n• A\n• B"]);
    process.env.AI_AUTO_BUBBLES = "false";
    assert.deepEqual(chatBubbles("belum, kenapa emang?"), ["belum, kenapa emang?"]);
  } finally {
    if (previous === undefined) delete process.env.AI_AUTO_BUBBLES;
    else process.env.AI_AUTO_BUBBLES = previous;
  }
});

test("rem humor: setelah beberapa balasan bercanda, prompt meminta jawaban lurus", async () => {
  const { humorBrake, recentJokeCount } = require("../ai/agent/persona");
  const bot = (text) => ({ is_bot: true, text });
  const calm = [bot("oke, udah kucatat"), bot("Harga X Rp10 ribu."), bot("[mengirim stiker: ngakak]")];
  assert.equal(humorBrake(calm), "");
  const jokey = [bot("kok dramatis wkwk"), bot("kayak drama korea haha"), bot("siap 😂")];
  assert.deepEqual(recentJokeCount(jokey), { jokes: 3, total: 3 });
  assert.match(humorBrake(jokey), /3 dari 3 balasan terakhirmu sudah bercanda; kali ini jawab datar dan biasa aja/);
  assert.equal(humorBrake([bot("wkwk iya"), bot("siap")]), "", "sesekali bercanda itu wajar");
  // Ekspresi yang sama berulang (mis. 😑 dari riwayat sendiri) dilarang dulu.
  assert.match(humorBrake([bot("jir 😑 yaudah"), bot("oke"), bot("serius? 😑")]), /berulang kali memakai 😑; JANGAN pakai itu/);

  await withScriptedGlm({ chat: ["kenapa? mau dibantu apa"] }, async (mock) => {
    const sock = makeAiSock();
    for (const text of ["kenapa emangnya, kok dramatis wkwk", "bantuan macem apa nih, kayak drama korea wkwk", "hah? wkwk"]) agent.remember("brake@g.us", { sender: "Grad", senderId: "BOT", text, isBot: true });
    await agent.processGroupMessage({ ...dialogueArgs(sock, "brake@g.us", "B-bantu AKU", "k1"), explicitMention: true });
    assert.match(JSON.stringify(mock.state.chat[0].messages), /jawab datar dan biasa aja/);
    assert.match(JSON.stringify(mock.state.chat[0].messages[0]), /BACA NADA DULU/);
  });
});

test("penanda karangan [[react:👍]] di teks jadi reaction sungguhan dan tidak pernah terkirim sebagai teks", async () => {
  await withScriptedGlm({ decision: { choice: "react_ack", confidence: 0.9 }, chat: ["[[react:👍]]"] }, async () => {
    const sock = makeAiSock();
    agent.remember("mk@g.us", { sender: "Grad", senderId: "BOT", text: "1 liter itu 4 gelas.", isBot: true });
    const result = await agent.processGroupMessage(dialogueArgs(sock, "mk@g.us", "oke makasih", "r1"));
    assert.equal(result.action, "react");
    assert.deepEqual(sock.sent.map((item) => item.react?.text || item.text), ["👍"]);
  });
  await withScriptedGlm({ chat: ["siap [[lanjut]] nanti aku kabarin [[apa:ini]]"] }, async () => {
    const sock = makeAiSock();
    await agent.processGroupMessage({ ...dialogueArgs(sock, "mk2@g.us", "grad cek ya", "r2"), explicitMention: true });
    assert.deepEqual(sock.sent.map((item) => item.text), ["siap", "nanti aku kabarin"]);
  });
});

test("tag kosong: pesan sebelumnya dari pengirim yang sama ditunjuk, bukan ditanya 'kenapa'", () => {
  agent.resetHistories();
  agent.remember("grup-tag", { sender: "Bimo", senderId: "6281", text: "hadiah 200k itu dari mana ya hitungnya" });
  agent.remember("grup-tag", { sender: "Tan", senderId: "6282", text: "wkwk" });
  agent.remember("grup-tag", { sender: "Bimo", senderId: "6281", text: "@Grad" });
  const messages = agent.buildChatMessages({
    groupId: "grup-tag",
    latestMessage: { sender: "Bimo", sender_id: "6281", text: "@Grad" },
    quotedText: "",
  });
  assert.match(messages[1].content, /HANYA tag\/panggilan tanpa isi/);
  assert.match(messages[1].content, /hadiah 200k itu dari mana/);
  assert.doesNotMatch(messages[1].content.split("HANYA tag")[1] || "", /wkwk/);

  const normal = agent.buildChatMessages({ groupId: "grup-tag", latestMessage: { sender: "Bimo", sender_id: "6281", text: "@Grad hitungin dong" }, quotedText: "" });
  assert.doesNotMatch(normal[1].content, /HANYA tag\/panggilan/);
});

test("compact gagal: pesan lama ditahan, tidak dibuang di batas 24", async () => {
  const groupId = "compact-hold-test@g.us";
  agent.resetGroupContext(groupId);
  for (let i = 0; i < 20; i += 1) agent.remember(groupId, { sender: "Budi", senderId: "6281", text: `pesan ${i}` });
  const broken = { chatCompletion: async () => ({ text: '{"glm_memory":"terpotong' }) };
  await assert.rejects(agent.compactGroupMemory(groupId, { glmClient: broken }), /compact_output_invalid/);
  for (let i = 20; i < 50; i += 1) agent.remember(groupId, { sender: "Budi", senderId: "6281", text: `pesan ${i}` });
  const messages = agent.buildChatMessages({ groupId, latestMessage: { sender: "Budi", sender_id: "6281", text: "cek" }, quotedText: "" });
  assert.match(messages[1].content, /pesan 0\b/);
  agent.resetGroupContext(groupId);
});
