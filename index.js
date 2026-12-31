// 해정이의 보스사냥 — 디코 연동 중계 서버 (한 파일)
//   마크 (/connect 주소) ⇄ 이 서버 (웹소켓) ⇄ 디코 봇
//   · 게임 → 서버: 이 서버가 1초마다 애드온 명령 as:wsout 을 보내고, 애드온은 명령 결과 글에 보낼 조각을 담아 돌려줌
//   · 서버 → 게임: 이 서버가 애드온 명령 as:wsin "<조각>" 을 보냄
//   · 글은 압축 (lz-string 과 같은 방식 → 글자 64종) 해서 조각내고, 조각마다 서명 (LINK_KEY · 애드온과 같아야 함)
//   · 기록은 애드온이 만든 서명된 코드 (HJ1.…) 를 그대로 보관 → 불러올 때 애드온이 코드를 다시 검사 (이름 · 서명 · 되돌리기)
//   · 서버는 한 기록을 한 줄로만 이어 받음: 이미 있는 기록보다 새것 (그 기록에서 이어진 것) 만 받음 → 두 월드에서 따로 키우기 X
//   데이터: DATA_DIR/db.json (레일웨이 볼륨에 두면 재배포해도 그대로)
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WSServer } from "mcpews";

// ───────── 설정 (레일웨이 Variables 에서 바꿈) ─────────
const CFG = {
  port: Number(process.env.MC_PORT || process.env.PORT || 8080),
  linkKey: process.env.LINK_KEY || "hjl-394e0c13458217b8e7d395120980a3c1", // 애드온 link.js 의 LINK_KEY 와 같아야 함
  token: process.env.DISCORD_TOKEN || "",
  dataDir: process.env.DATA_DIR || "./data",
  silent: process.env.DM_SILENT !== "0", // DM 을 알림 없이 (조용히)
  outChunk: Number(process.env.OUT_CHUNK || 1500), // 게임 → 서버 한 조각
  inChunk: Number(process.env.IN_CHUNK || 700), // 서버 → 게임 한 조각
  maxRecs: 5,
};
const SAVE_SECRET = ["h4e", "J0ng", "-b0ss", "Hunt", "/v137", "#c4ct1le", "~arden", ".mugyeol"].join("|"); // 애드온 save.js 와 같음 (코드 서명 확인용)
const log = (...a) => console.log(new Date().toISOString().slice(5, 19).replace("T", " "), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nk = (n) => String(n || "").trim().toLowerCase();
const plain = (s) => String(s ?? "").replace(/§./g, "");

// ───────── 압축 (lz-string compressToBase64 와 같음 — 애드온 savecode.js 와 짝) ─────────
const KEY64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
const REV64 = Object.fromEntries([...KEY64].map((c, i) => [c, i]));
function lzCompress(input, bitsPerChar, charOf) {
  const dict = new Map();
  const toCreate = new Set();
  let w = "";
  let enlargeIn = 2;
  let dictSize = 3;
  let numBits = 2;
  const out = [];
  let val = 0;
  let pos = 0;
  const bit = (b) => {
    val = (val << 1) | b;
    if (pos === bitsPerChar - 1) {
      pos = 0;
      out.push(charOf(val));
      val = 0;
    } else pos++;
  };
  const bitsLE = (value, n) => {
    for (let i = 0; i < n; i++) {
      bit(value & 1);
      value >>= 1;
    }
  };
  const emitW = () => {
    if (toCreate.has(w)) {
      const code = w.charCodeAt(0);
      if (code < 256) {
        bitsLE(0, numBits);
        bitsLE(code, 8);
      } else {
        bitsLE(1, numBits);
        bitsLE(code, 16);
      }
      enlargeIn--;
      if (enlargeIn === 0) {
        enlargeIn = 2 ** numBits;
        numBits++;
      }
      toCreate.delete(w);
    } else bitsLE(dict.get(w), numBits);
    enlargeIn--;
    if (enlargeIn === 0) {
      enlargeIn = 2 ** numBits;
      numBits++;
    }
  };
  for (let i = 0; i < input.length; i++) {
    const c = input.charAt(i);
    if (!dict.has(c)) {
      dict.set(c, dictSize++);
      toCreate.add(c);
    }
    const wc = w + c;
    if (dict.has(wc)) w = wc;
    else {
      emitW();
      dict.set(wc, dictSize++);
      w = c;
    }
  }
  if (w !== "") emitW();
  bitsLE(2, numBits);
  for (;;) {
    val <<= 1;
    if (pos === bitsPerChar - 1) {
      out.push(charOf(val));
      break;
    }
    pos++;
  }
  return out.join("");
}
function lzDecompress(length, resetValue, nextValue) {
  const dict = [0, 1, 2];
  let enlargeIn = 4;
  let dictSize = 4;
  let numBits = 3;
  const result = [];
  const data = { val: nextValue(0), position: resetValue, index: 1 };
  const read = (n) => {
    let bits = 0;
    const max = 2 ** n;
    let power = 1;
    while (power !== max) {
      const resb = data.val & data.position;
      data.position >>= 1;
      if (data.position === 0) {
        data.position = resetValue;
        data.val = nextValue(data.index++);
      }
      bits |= (resb > 0 ? 1 : 0) * power;
      power <<= 1;
    }
    return bits;
  };
  let c;
  const first = read(2);
  if (first === 0) c = String.fromCharCode(read(8));
  else if (first === 1) c = String.fromCharCode(read(16));
  else return "";
  dict[3] = c;
  let w = c;
  result.push(c);
  for (;;) {
    if (data.index > length) return null;
    let cc = read(numBits);
    if (cc === 0) {
      dict[dictSize++] = String.fromCharCode(read(8));
      cc = dictSize - 1;
      enlargeIn--;
    } else if (cc === 1) {
      dict[dictSize++] = String.fromCharCode(read(16));
      cc = dictSize - 1;
      enlargeIn--;
    } else if (cc === 2) return result.join("");
    if (enlargeIn === 0) {
      enlargeIn = 2 ** numBits;
      numBits++;
    }
    let entry;
    if (typeof dict[cc] === "string") entry = dict[cc];
    else if (cc === dictSize) entry = w + w.charAt(0);
    else return null;
    result.push(entry);
    dict[dictSize++] = w + entry.charAt(0);
    enlargeIn--;
    w = entry;
    if (enlargeIn === 0) {
      enlargeIn = 2 ** numBits;
      numBits++;
    }
  }
}
const pack = (s) => {
  const r = lzCompress(String(s), 6, (a) => KEY64.charAt(a));
  return r + ["", "===", "==", "="][r.length % 4];
};
const unpack = (s) => {
  s = String(s || "").replace(/[^A-Za-z0-9+/=]/g, "");
  if (!s) return null;
  try {
    return lzDecompress(s.length, 32, (i) => REV64[s.charAt(i)] ?? 0);
  } catch {
    return null;
  }
};
const hmac = (key, msg) => crypto.createHmac("sha256", key).update(String(msg), "utf8").digest("hex");
const sign = (s) => hmac(CFG.linkKey, s).slice(0, 16);
// 애드온 코드 (HJ1.<압축>.<서명>) 확인 → 안의 내용
function readCode(code) {
  const m = /^HJ1\.([A-Za-z0-9+/=]+)\.([0-9a-f]{24})$/.exec(String(code || "").replace(/\s+/g, ""));
  if (!m) return null;
  if (hmac(SAVE_SECRET, m[1]).slice(0, 24) !== m[2]) return null;
  try {
    return JSON.parse(unpack(m[1]));
  } catch {
    return null;
  }
}

// ───────── 저장소 (DATA_DIR/db.json) ─────────
const DB_FILE = path.join(CFG.dataDir, "db.json");
let DB = { links: {}, discord: {}, recs: {} }; // links: 이름 → { id, tag, at } · discord: 디코 id → 이름 · recs: 이름 → { 기록 id → 기록 }
function loadDB() {
  try {
    fs.mkdirSync(CFG.dataDir, { recursive: true });
    if (fs.existsSync(DB_FILE)) DB = { links: {}, discord: {}, recs: {}, ...JSON.parse(fs.readFileSync(DB_FILE, "utf8")) };
    log(`저장소: ${DB_FILE} (이름 ${Object.keys(DB.recs).length}명 · 연동 ${Object.keys(DB.links).length}명)`);
  } catch (e) {
    log("저장소를 못 읽었어요 — 새로 시작", e.message);
  }
}
let saveTimer = null;
function saveDB() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const tmp = `${DB_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(DB));
      fs.renameSync(tmp, DB_FILE);
    } catch (e) {
      log("저장 실패", e.message);
    }
  }, 300);
}
const recsOf = (n) => Object.values(DB.recs[nk(n)] || {}).sort((a, b) => (b.ts || 0) - (a.ts || 0));
const PENDING = new Map(); // 연동 코드 → { n, w, until }

// ───────── 마크 연결 ─────────
const LINKS = new Set();
class Link {
  constructor(session, req) {
    this.s = session;
    this.addr = req?.socket?.remoteAddress || "?";
    this.world = null;
    this.players = [];
    this.alive = true;
    this.ack = "-:0";
    this.rx = null; // 받는 중 { id, total, buf }
    this.q = []; // 보낼 것 { id, data, off }
    this.outChunk = CFG.outChunk;
    this.inChunk = CFG.inChunk;
    this.fails = 0;
    this.seq = 0;
    LINKS.add(this);
    log(`마크 연결 (${this.addr}) · 지금 ${LINKS.size}곳`);
    session.on("disconnect", () => {
      this.alive = false;
      LINKS.delete(this);
      log(`마크 연결 끊김 (${this.world || this.addr}) · 지금 ${LINKS.size}곳`);
    });
    session.on("error", (e) => log("연결 오류", e?.message || e));
    let started = false;
    const start = () => {
      if (started || !this.alive) return;
      started = true;
      this.loop();
    };
    try {
      session.enableEncryption(() => {
        log(`암호화 연결됨 (${this.addr})`);
        start();
      });
    } catch (e) {
      log("암호화 시작 실패 — 그냥 진행", e.message);
    }
    setTimeout(start, 8000); // 암호화 답이 없으면 그냥
  }
  cmd(line, timeout = 10000) {
    return new Promise((resolve) => {
      let done = false;
      const t = setTimeout(() => {
        if (!done) (done = true), resolve(null);
      }, timeout);
      try {
        this.s.sendCommand(line, (frame) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          resolve(frame);
        });
      } catch (e) {
        done = true;
        clearTimeout(t);
        resolve(null);
      }
    });
  }
  send(msg) {
    this.q.push({ id: `${(this.seq++).toString(36)}${crypto.randomBytes(2).toString("hex")}`, data: pack(JSON.stringify(msg)), off: 0 });
  }
  async loop() {
    while (this.alive) {
      let busy = false;
      try {
        busy = (await this.pollOnce()) || busy;
        busy = (await this.pushOnce()) || busy;
      } catch (e) {
        log("주고받기 오류", e?.message || e);
      }
      await sleep(busy ? 120 : 900);
    }
  }
  async pollOnce() {
    const f = await this.cmd(`as:wsout "${this.ack}~${this.outChunk}"`);
    if (!this.alive) return false;
    const raw = String(f?.body?.statusMessage ?? "");
    const at = raw.indexOf("HJW1|");
    if (!f || at < 0) {
      this.fails++;
      if (this.fails === 3) log(`애드온 답이 없어요 (${this.addr}) — 해정이의 보스사냥 v1.38 이상이 켜진 월드인지 확인`, raw.slice(0, 120) || "(응답 없음)");
      if (this.fails > 3) await sleep(3000);
      return false;
    }
    this.fails = 0;
    const parts = raw.slice(at).trim().split("|");
    if (parts[1] === "-") {
      this.world = (parts[2] || "").replace(/[^0-9a-z]/g, "") || this.world;
      return false;
    }
    const [, id, offS, totS, sig] = parts;
    const slice = String(parts[5] || "").replace(/[^A-Za-z0-9+/=][\s\S]*$/, "");
    const off = Number(offS);
    const total = Number(totS);
    if (sign(`${id}|${off}|${total}|${slice}`) !== sig) {
      // 글이 잘려 왔을 가능성이 큼 → 조각을 줄여서 다시
      this.outChunk = Math.max(100, Math.floor(this.outChunk / 2));
      log(`서명이 맞지 않는 조각 — 조각 크기 줄임 → ${this.outChunk}`);
      return true;
    }
    if (!this.rx || this.rx.id !== id || off === 0) this.rx = { id, total, buf: "" };
    if (off === this.rx.buf.length) this.rx.buf += slice;
    this.ack = `${id}:${this.rx.buf.length}`;
    if (this.rx.buf.length >= total) {
      const msg = (() => {
        try {
          return JSON.parse(unpack(this.rx.buf));
        } catch {
          return null;
        }
      })();
      this.rx = null;
      if (msg) await onGame(this, msg);
    } else if (slice.length < Math.min(this.outChunk, total - off) - 1) {
      // 조각이 잘려 옴 → 다음부터 작게
      this.outChunk = Math.max(100, Math.floor(this.outChunk / 2));
      log(`조각 크기 줄임 → ${this.outChunk}`);
    }
    return true;
  }
  async pushOnce() {
    const m = this.q[0];
    if (!m) return false;
    const slice = m.data.slice(m.off, m.off + this.inChunk);
    const frame = `${m.id}|${m.off}|${m.data.length}|${sign(`${m.id}|${m.off}|${m.data.length}|${slice}`)}|${slice}`;
    const f = await this.cmd(`as:wsin "${frame}"`);
    if (!this.alive) return false;
    const text = String(f?.body?.statusMessage ?? "");
    const ok = /HJW1\|ok\|([0-9a-z]+)\|(\d+)/.exec(text);
    if (ok && ok[1] === m.id) {
      m.off = Number(ok[2]);
      if (m.off >= m.data.length) this.q.shift();
      return true;
    }
    // 실패: 명령이 너무 길었을 수도 → 조각을 줄여서 다시
    this.inChunk = Math.max(100, Math.floor(this.inChunk / 2));
    m.fail = (m.fail || 0) + 1;
    log(`게임으로 보내기 실패 (${text.slice(0, 60) || "응답 없음"}) → 조각 ${this.inChunk}`);
    if (m.fail > 6) this.q.shift();
    return true;
  }
}

// ───────── 게임에서 온 글 ─────────
async function onGame(L, m) {
  const reply = (o) => L.send({ ...o, rq: m.rq });
  const mine = (n) => L.players.some((x) => nk(x) === nk(n));
  switch (m.t) {
    case "hello": {
      L.world = m.w || L.world;
      L.players = Array.isArray(m.ps) ? m.ps.map(String).slice(0, 40) : [];
      const map = {};
      for (const n of L.players) map[n] = DB.links[nk(n)] ? { d: DB.links[nk(n)].tag } : null;
      L.send({ t: "links", m: map });
      return;
    }
    case "link": {
      if (!mine(m.n) || !/^[A-Z0-9]{6}$/.test(String(m.code))) return;
      PENDING.set(m.code, { n: String(m.n), w: m.w, until: Date.now() + 10 * 60 * 1000 });
      log(`연동 코드 ${m.code} → ${m.n}`);
      return;
    }
    case "save": {
      if (!mine(m.n)) return reply({ t: "saved", ok: false, e: "name" });
      const body = readCode(m.code);
      if (!body || body.n !== nk(m.n) || body.id !== m.id || body.sid !== m.sid) return reply({ t: "saved", ok: false, e: "§c코드가 맞지 않아요." });
      if (String(m.code).length > 120000) return reply({ t: "saved", ok: false, e: "§c기록이 너무 커요." });
      const box = (DB.recs[nk(m.n)] ||= {});
      const old = box[m.id];
      const anc = Array.isArray(body.anc) ? body.anc : [];
      if (old && old.sid !== body.sid && !anc.includes(old.sid)) return reply({ t: "saved", ok: false, e: "fork" });
      if (!old && Object.keys(box).length >= CFG.maxRecs) return reply({ t: "saved", ok: false, e: "full" });
      box[m.id] = { id: m.id, sid: body.sid, ts: Number(body.t) || Date.now(), w: body.w, wl: m.wl || "", sum: body.sum || m.sum || {}, code: String(m.code), at: Date.now() };
      saveDB();
      const no = recsOf(m.n).findIndex((r) => r.id === m.id) + 1;
      const dm = await Promise.race([dmSaved(m.n, box[m.id], no), sleep(4000).then(() => false)]);
      log(`저장: ${m.n} · 기록 ${m.id} (${String(m.code).length}자) · DM ${dm ? "O" : "X"}`);
      return reply({ t: "saved", ok: true, no, dm });
    }
    case "list": {
      if (!mine(m.n)) return reply({ t: "err", e: "name" });
      return reply({ t: "list", n: m.n, recs: recsOf(m.n).map(({ id, sid, ts, w, wl, sum }) => ({ id, sid, ts, w, wl, sum })) });
    }
    case "get": {
      if (!mine(m.n)) return reply({ t: "err", e: "name" });
      const r = (DB.recs[nk(m.n)] || {})[m.id];
      if (!r) return reply({ t: "err", e: "gone" });
      return reply({ t: "rec", n: m.n, id: r.id, code: r.code });
    }
    case "note": {
      if (m.k === "loaded" && mine(m.n)) {
        const r = (DB.recs[nk(m.n)] || {})[m.id];
        dm(m.n, { title: "📥 기록을 불러왔어요", desc: r ? summary(r) : "", color: 0x4fa3ff });
      }
      return reply({ t: "ok" });
    }
    default:
      return;
  }
}

// ───────── 디코 ↔ 게임 (디코 명령 · 버튼이 부름) ─────────
const onlineLink = (n) => [...LINKS].find((L) => L.players.some((x) => nk(x) === nk(n)));
// /연동 코드
function linkDiscord(code, user) {
  code = String(code || "").trim().toUpperCase();
  const p = PENDING.get(code);
  if (!p || p.until < Date.now()) return { ok: false, e: "code" };
  PENDING.delete(code);
  const old = DB.discord[user.id];
  if (old && nk(old) !== nk(p.n)) delete DB.links[nk(old)];
  const prev = DB.links[nk(p.n)];
  if (prev && prev.id !== user.id) delete DB.discord[prev.id];
  DB.links[nk(p.n)] = { id: user.id, tag: user.username, at: Date.now() };
  DB.discord[user.id] = p.n;
  saveDB();
  for (const L of LINKS) if (L.players.some((x) => nk(x) === nk(p.n))) L.send({ t: "linked", n: p.n, d: user.username });
  log(`연동: ${p.n} ↔ ${user.username}`);
  return { ok: true, n: p.n };
}
function unlinkDiscord(user) {
  const n = DB.discord[user.id];
  if (!n) return { ok: false };
  delete DB.discord[user.id];
  delete DB.links[nk(n)];
  saveDB();
  for (const L of LINKS) if (L.players.some((x) => nk(x) === nk(n))) L.send({ t: "unlinked", n });
  return { ok: true, n };
}
// 「게임으로 보내기」
function offerToGame(user, id) {
  const n = DB.discord[user.id];
  if (!n) return { ok: false, e: "nolink" };
  const r = (DB.recs[nk(n)] || {})[id];
  if (!r) return { ok: false, e: "gone" };
  const L = onlineLink(n);
  if (!L) return { ok: false, e: "offline" };
  L.send({ t: "offer", n, id: r.id, sum: r.sum, w: r.w, ts: r.ts });
  return { ok: true };
}
function deleteRec(user, id) {
  const n = DB.discord[user.id];
  if (!n || !(DB.recs[nk(n)] || {})[id]) return { ok: false };
  delete DB.recs[nk(n)][id];
  saveDB();
  log(`기록 지움: ${n} · ${id}`);
  return { ok: true };
}

// ───────── 디코 봇 ─────────
let discord = null;
const fmtTime = (t) => {
  const k = new Date(Number(t) + 9 * 3600000);
  return `${k.getUTCMonth() + 1}/${k.getUTCDate()} ${String(k.getUTCHours()).padStart(2, "0")}:${String(k.getUTCMinutes()).padStart(2, "0")}`;
};
const goldTxt = (g) => (g >= 1e8 ? `${(g / 1e8).toFixed(1)}억` : g >= 1e4 ? `${Math.floor(g / 1000) / 10}만` : `${g || 0}`);
const summary = (r) => {
  const s = r.sum || {};
  return [`월드 ${String(r.w || "????").slice(0, 4).toUpperCase()} · ${fmtTime(r.ts)}`, `레이드 ${s.lv || 0}단계${s.tr ? ` · ★${s.tr}` : ""} · ${goldTxt(s.g)}G${s.hj ? ` · 해정 ${s.hj}` : ""}`, s.best ? `대표 장비: ${plain(s.best)}` : ""].filter(Boolean).join("\n");
};
async function dm(name, { title, desc, color }) {
  const l = DB.links[nk(name)];
  if (!discord || !l) return false;
  try {
    const D = await import("discord.js");
    const u = await discord.users.fetch(l.id);
    const e = new D.EmbedBuilder().setTitle(title).setColor(color || 0x6fd36f);
    if (desc) e.setDescription(desc);
    e.setFooter({ text: `해정이의 보스사냥 · ${name}` });
    await u.send({ embeds: [e], ...(CFG.silent ? { flags: D.MessageFlags.SuppressNotifications } : {}) });
    return true;
  } catch (e) {
    log(`DM 실패 (${name})`, e.message);
    return false;
  }
}
const dmSaved = (name, r, no) => dm(name, { title: `💾 저장했어요 (기록 ${no} / ${CFG.maxRecs})`, desc: summary(r), color: 0x6fd36f });
// 슬래시 명령 (디코 서버 · 봇 DM 둘 다)
function buildDefs(D) {
  const ctx = (b) => {
    if (typeof b.setContexts === "function" && D.InteractionContextType) b.setContexts(D.InteractionContextType.Guild, D.InteractionContextType.BotDM);
    else if (typeof b.setDMPermission === "function") b.setDMPermission(true);
    return b;
  };
  return [
    ctx(new D.SlashCommandBuilder().setName("연동").setDescription("게임에 뜬 6자리 코드로 마크 이름과 연동").addStringOption((o) => o.setName("코드").setDescription("게임: 메뉴 → 설정 → 저장 · 불러오기 → 디코 연동하기").setRequired(true))),
    ctx(new D.SlashCommandBuilder().setName("기록").setDescription("서버에 저장된 내 기록 (게임으로 보내기 · 지우기)")),
    ctx(new D.SlashCommandBuilder().setName("연동해제").setDescription("마크 이름과의 연동 풀기")),
  ].map((b) => b.toJSON());
}
// /기록 화면
function recordsView(D, uid) {
  const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = D;
  const n = DB.discord[uid];
  const list = n ? recsOf(n) : [];
  const e = new EmbedBuilder().setTitle(n ? `🗂 ${n} 의 기록 (${list.length} / ${CFG.maxRecs})` : "연동 안 됨").setColor(0x8f7bff);
  const on = n && onlineLink(n);
  if (!n) e.setDescription("게임: 메뉴 → 설정 → 저장 · 불러오기 → 디코 연동하기 → 나온 코드로 `/연동 코드`");
  else if (!list.length) e.setDescription(`게임 ${on ? "🟢 접속 중" : "⚪ 꺼짐"}\n아직 저장된 기록이 없어요. 게임에서 「디코로 저장」을 눌러 주세요.`);
  else {
    e.setDescription(`게임 ${on ? "🟢 접속 중 — 「게임으로」를 누르면 바로 보내요" : "⚪ 꺼짐 — 게임에 들어가 연결한 뒤 「게임으로」"}`);
    list.forEach((r, i) => e.addFields({ name: `기록 ${i + 1}`, value: summary(r).slice(0, 1000) }));
  }
  const rows = [];
  if (n && list.length) {
    rows.push(new ActionRowBuilder().addComponents(...list.map((r, i) => new ButtonBuilder().setCustomId(`send:${r.id}`.slice(0, 100)).setLabel(`게임으로 ${i + 1}`).setStyle(ButtonStyle.Primary))));
    rows.push(new ActionRowBuilder().addComponents(...list.map((r, i) => new ButtonBuilder().setCustomId(`del:${r.id}`.slice(0, 100)).setLabel(`지우기 ${i + 1}`).setStyle(ButtonStyle.Secondary))));
  }
  return { embeds: [e], components: rows, flags: MessageFlags.Ephemeral };
}
async function startDiscord() {
  if (!CFG.token) {
    log("DISCORD_TOKEN 이 없어서 디코 봇은 끔 (마크 연결 · 저장은 그대로 됨)");
    return;
  }
  const D = await import("discord.js");
  const { Client, GatewayIntentBits, Events, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = D;
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const defs = buildDefs(D);
  const eph = { flags: MessageFlags.Ephemeral };
  const nameOf = (uid) => DB.discord[uid];
  client.once(Events.ClientReady, async (c) => {
    log(`디코 봇 켜짐: ${c.user.tag}`);
    try {
      await c.application.commands.set(defs);
      log("명령 등록: /연동 · /기록 · /연동해제 (안 보이면 디코를 껐다 켜 주세요)");
    } catch (e) {
      log("명령 등록 실패", e.message);
    }
  });
  client.on(Events.InteractionCreate, async (i) => {
    try {
      if (i.isChatInputCommand()) {
        if (i.commandName === "연동") {
          const r = linkDiscord(i.options.getString("코드"), i.user);
          if (!r.ok) return i.reply({ content: "❌ 코드가 없거나 시간이 지났어요. 게임에서 다시 받아 주세요. (게임이 연결된 채여야 해요)", ...eph });
          return i.reply({ content: `✅ **${r.n}** 와 연동했어요! 이제 게임에서 「디코로 저장」하면 여기로 알려 드려요.`, ...eph });
        }
        if (i.commandName === "기록") return i.reply(recordsView(D, i.user.id));
        if (i.commandName === "연동해제") {
          const r = unlinkDiscord(i.user);
          if (!r.ok) return i.reply({ content: "연동된 마크 이름이 없어요.", ...eph });
          return i.reply({ content: `연동을 풀었어요 (${r.n}). 서버에 저장된 기록은 그대로예요.`, ...eph });
        }
      }
      if (i.isButton()) {
        const [act, id] = String(i.customId).split(":");
        const n = nameOf(i.user.id);
        if (!n) return i.reply({ content: "연동이 안 돼 있어요.", ...eph });
        const r = (DB.recs[nk(n)] || {})[id];
        if (!r) return i.reply({ content: "그 기록이 없어요.", ...eph });
        if (act === "send") {
          const o = offerToGame(i.user, id);
          if (!o.ok) return i.reply({ content: "지금 연결된 월드에 접속해 있지 않아요. 게임에 들어가 「연결하기」(/connect) 한 뒤 다시 눌러 주세요.", ...eph });
          return i.reply({ content: "🎮 게임으로 보냈어요. 게임에 뜬 창에서 「바꾸기」를 눌러 주세요.", ...eph });
        }
        if (act === "del") {
          return i.reply({
            content: `정말 지울까요? 되돌릴 수 없어요.\n${summary(r)}`,
            components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`delok:${id}`).setLabel("지우기").setStyle(ButtonStyle.Danger))],
            ...eph,
          });
        }
        if (act === "delok") {
          deleteRec(i.user, id);
          return i.update({ content: "🗑 지웠어요.", components: [] });
        }
      }
    } catch (e) {
      log("디코 처리 오류", e.message);
    }
  });
  await client.login(CFG.token);
  discord = client;
}

// ───────── 시작 ─────────
setInterval(() => {
  const now = Date.now();
  for (const [c, p] of PENDING) if (p.until < now) PENDING.delete(c);
}, 60000);
loadDB();
const server = new WSServer(CFG.port);
server.on("client", ({ session, request }) => new Link(session, request));
server.server.on("error", (e) => {
  log(`포트 ${CFG.port} 를 열 수 없어요`, e.message);
  process.exit(1);
});
log(`마크 연결 대기: 포트 ${CFG.port} (게임에서 /connect <주소>:<포트>)`);
startDiscord().catch((e) => log("디코 봇 시작 실패", e.message));
process.on("SIGTERM", () => {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(DB));
  } catch {}
  process.exit(0);
});
export const __test = { CFG, DB: () => DB, LINKS, PENDING, pack, unpack, sign, readCode, onGame, recsOf, linkDiscord, unlinkDiscord, offerToGame, deleteRec, summary, server, buildDefs, recordsView };
