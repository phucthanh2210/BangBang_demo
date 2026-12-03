"use strict";

// Local-only demo bridge for the decompiled BangBang client.
// It deliberately accepts throwaway credentials and keeps all state in memory.
// Do not expose this server to a network or use a real account password.

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const HOST = process.env.BANGBANG_HOST || "127.0.0.1";
const PORT = Number(process.env.BANGBANG_PORT || 8080);
const PUBLIC_ROOT = path.resolve(__dirname, "public");
const PROJECT_ROOT = path.resolve(__dirname, "../client_godot");
const DATA_DIR = path.resolve(__dirname, "data");
const PROFILE_FILE = path.join(DATA_DIR, "profiles.json");

function loadGdDictionary(file, constantName) {
  const source = fs.readFileSync(file, "utf8");
  const marker = `const ${constantName}: Dictionary =`;
  const start = source.indexOf("{", source.indexOf(marker));
  const end = source.lastIndexOf("\n}");
  if (start < 0 || end <= start) throw new Error(`Cannot read ${constantName} from ${file}`);
  const json = source.slice(start, end + 2).replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(json);
}

const schema = loadGdDictionary(path.join(PROJECT_ROOT, "net/protocol/protocol_schema.gd"), "CLASSES");
const garageData = JSON.parse(fs.readFileSync(path.join(PUBLIC_ROOT, "godot/a/l/garage.json"), "utf8"));
const helperData = JSON.parse(fs.readFileSync(path.join(PUBLIC_ROOT, "godot/a/l/helper.json"), "utf8"));
const DEMO_HELPER_ID = Object.entries(helperData.tpl || {})
  .filter(([, row]) => Array.isArray(row) && Number.isInteger(Number(row[2])))
  .sort((a, b) => Number(b[1][2]) - Number(a[1][2]))[0];
if (!DEMO_HELPER_ID) throw new Error("No helper templates found in helper.json");
const DEMO_HELPER_LEVEL = Number(DEMO_HELPER_ID[1][2]);
const DEMO_TANK_IDS = Object.keys(garageData.tanks || {}).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
const idsSource = fs.readFileSync(path.join(PROJECT_ROOT, "net/protocol/message_ids.gd"), "utf8");
const byId = new Map();
for (const match of idsSource.matchAll(/^\s*(\d+):\s*"([^"]+)"/gm)) byId.set(Number(match[1]), match[2]);
const byClass = new Map([...byId].map(([id, name]) => [name, id]));

function readScalar(buffer, cursor, type) {
  const sizes = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, f32: 4, u64_words: 8, i64_words: 8 };
  if (type === "utf8") {
    if (cursor.offset + 2 > buffer.length) throw new Error("truncated string length");
    const size = buffer.readUInt16LE(cursor.offset); cursor.offset += 2;
    if (cursor.offset + size > buffer.length) throw new Error("truncated string");
    const text = buffer.toString("utf8", cursor.offset, cursor.offset + size); cursor.offset += size;
    return text;
  }
  const size = sizes[type];
  if (!size || cursor.offset + size > buffer.length) throw new Error(`truncated ${type}`);
  let value;
  switch (type) {
    case "u8": value = buffer.readUInt8(cursor.offset); break;
    case "i8": value = buffer.readInt8(cursor.offset); break;
    case "u16": value = buffer.readUInt16LE(cursor.offset); break;
    case "i16": value = buffer.readInt16LE(cursor.offset); break;
    case "u32": value = buffer.readUInt32LE(cursor.offset); break;
    case "i32": value = buffer.readInt32LE(cursor.offset); break;
    case "f32": value = buffer.readFloatLE(cursor.offset); break;
    case "u64_words": value = { lowpart: buffer.readUInt32LE(cursor.offset), hipart: buffer.readUInt32LE(cursor.offset + 4) }; break;
    case "i64_words": value = { lowpart: buffer.readUInt32LE(cursor.offset), hipart: buffer.readInt32LE(cursor.offset + 4) }; break;
  }
  cursor.offset += size;
  return value;
}

function decodeClass(className, buffer, cursor, depth = 0) {
  if (depth > 64 || !schema[className]) throw new Error(`unknown protocol class ${className}`);
  const value = {};
  for (const field of schema[className].fields) value[field.name] = decodeValue(field, buffer, cursor, depth);
  return value;
}

function decodeValue(field, buffer, cursor, depth) {
  if (field.kind === "scalar") return readScalar(buffer, cursor, field.type);
  if (field.kind === "struct") return decodeClass(field.class, buffer, cursor, depth + 1);
  if (field.kind === "array") {
    const count = readScalar(buffer, cursor, field.length_type);
    if (count > 4096) throw new Error("protocol array too large");
    return Array.from({ length: count }, () => decodeValue(field.element, buffer, cursor, depth + 1));
  }
  throw new Error(`unknown field kind ${field.kind}`);
}

function encodeScalar(type, value) {
  if (type === "utf8") {
    const text = Buffer.from(String(value ?? ""), "utf8");
    const length = Buffer.allocUnsafe(2); length.writeUInt16LE(text.length);
    return Buffer.concat([length, text]);
  }
  if (type === "u64_words" || type === "i64_words") {
    const out = Buffer.alloc(8); out.writeUInt32LE(Number(value?.lowpart || 0), 0);
    type === "i64_words" ? out.writeInt32LE(Number(value?.hipart || 0), 4) : out.writeUInt32LE(Number(value?.hipart || 0), 4);
    return out;
  }
  const size = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, f32: 4 }[type];
  if (!size) throw new Error(`unknown scalar ${type}`);
  const out = Buffer.alloc(size); const n = Number(value || 0);
  const write = { u8: "writeUInt8", i8: "writeInt8", u16: "writeUInt16LE", i16: "writeInt16LE", u32: "writeUInt32LE", i32: "writeInt32LE", f32: "writeFloatLE" }[type];
  out[write](n, 0); return out;
}

function encodeClass(className, value, depth = 0) {
  if (depth > 64 || !schema[className]) throw new Error(`unknown protocol class ${className}`);
  return Buffer.concat(schema[className].fields.map(field => encodeValue(field, value?.[field.name], depth)));
}

function encodeValue(field, value, depth) {
  if (field.kind === "scalar") return encodeScalar(field.type, value);
  if (field.kind === "struct") return encodeClass(field.class, value || {}, depth + 1);
  if (field.kind === "array") {
    const items = Array.isArray(value) ? value : [];
    return Buffer.concat([encodeScalar(field.length_type, items.length), ...items.map(item => encodeValue(field.element, item, depth + 1))]);
  }
  throw new Error(`unknown field kind ${field.kind}`);
}

function encodeMessage(shortName, fields = {}) {
  const className = `sixcube.protocol.${shortName}`;
  const id = byClass.get(className);
  if (!id) throw new Error(`no message id for ${className}`);
  const body = encodeClass(className, fields);
  const frame = Buffer.alloc(8 + body.length);
  frame.writeUInt16LE(frame.length, 0); frame.writeUInt16LE(id, 2); frame.writeUInt32LE(0, 4); body.copy(frame, 8);
  return frame;
}

function encodeVersionReply() {
  const frame = Buffer.alloc(20);
  frame.writeUInt16LE(20, 0); frame.writeUInt16LE(903, 2);
  return frame;
}

function parseProtocolFrame(data) {
  if (data.length < 8 || data.length > 65535) throw new Error("invalid protocol frame size");
  const size = data.readUInt16LE(0);
  if (size !== data.length) throw new Error("protocol frame length mismatch");
  const id = data.readUInt16LE(2); const className = byId.get(id);
  if (!className) return { id, className: "", fields: {} };
  const cursor = { offset: 8 };
  return { id, className: className.replace("sixcube.protocol.", ""), fields: decodeClass(className, data, cursor) };
}

const tokens = new Map();
const sessions = new Map();
const profiles = loadProfiles();
const captchas = new Map();

function accountId(username) { return crypto.createHash("sha256").update(username.toLowerCase()).digest().readUInt32LE(0) || 1; }
function passwordRecord(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return { passwordSalt: salt.toString("hex"), passwordHash: hash.toString("hex") };
}

function passwordMatches(profile, password) {
  if (!/^[a-f0-9]{32}$/.test(profile.passwordSalt || "") || !/^[a-f0-9]{128}$/.test(profile.passwordHash || "")) return false;
  const expected = Buffer.from(profile.passwordHash, "hex");
  const actual = crypto.scryptSync(password, Buffer.from(profile.passwordSalt, "hex"), 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return crypto.timingSafeEqual(actual, expected);
}

function newProfile(username, password) {
  const id = accountId(username);
  const uuid = `local-${id}`;
  return {
    accountId: id,
    username,
    ...passwordRecord(password),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    character: { uuid, name: username, sex: 1, level: 1, exp: 0, tankId: 0 },
    progress: { worldEntries: 0, lastWorldAt: null },
  };
}

function loadProfiles() {
  try {
    const parsed = JSON.parse(fs.readFileSync(PROFILE_FILE, "utf8"));
    if (parsed?.version !== 1 || !parsed.profiles || typeof parsed.profiles !== "object") return new Map();
    return new Map(Object.entries(parsed.profiles).filter(([key, value]) => /^[a-z0-9_.-]{1,48}$/.test(key) && value && typeof value === "object"));
  } catch (error) {
    if (error.code !== "ENOENT") console.warn(`Could not load demo profiles: ${error.message}`);
    return new Map();
  }
}

function saveProfiles() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporary = `${PROFILE_FILE}.${process.pid}.tmp`;
  const output = { version: 1, profiles: Object.fromEntries(profiles) };
  fs.writeFileSync(temporary, `${JSON.stringify(output, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, PROFILE_FILE);
}

function registerProfile(username, password) {
  const key = username.trim().toLowerCase();
  const existing = profiles.get(key);
  if (existing) {
    if (existing.passwordHash) return null;
    // Upgrade an older anonymous demo profile in place so its character/progress survives.
    Object.assign(existing, passwordRecord(password));
    saveProfile(key, existing);
    return { key, profile: existing };
  }
  const profile = newProfile(username.trim(), password);
  profiles.set(key, profile);
  saveProfiles();
  return { key, profile };
}

function saveProfile(key, profile) {
  profile.updatedAt = new Date().toISOString();
  profiles.set(key, profile);
  saveProfiles();
}

function ensureDemoLoadout(profile) {
  if (profile.username.toLowerCase() !== "demo1") return false;
  let changed = false;
  if (!Array.isArray(profile.tanks) || profile.tanks.length !== DEMO_TANK_IDS.length || profile.tanks.some(tank => Number(tank.level) !== 6) || Number(profile.tanks[0]?.extFlag || 0) !== 2) {
    profile.tanks = DEMO_TANK_IDS.map((templateId, index) => ({
      uuid: `demo1-tank-${templateId}`, templateId, level: 6, exp: 0, container: 0, slot: index,
      extFlag: index === 0 ? 2 : 0,
    }));
    changed = true;
  }
  if (!Array.isArray(profile.items) || !profile.items.some(item => Number(item.templateId) === Number(DEMO_HELPER_ID[0]) && Number(item.level) === DEMO_HELPER_LEVEL)) {
    profile.items = (Array.isArray(profile.items) ? profile.items.filter(item => Number(item.container) !== 5) : []).concat([{
      uuid: "demo1-max-helper", templateId: Number(DEMO_HELPER_ID[0]), level: DEMO_HELPER_LEVEL,
      upLevel: 0, exp: 0, rank: 0,
      upCost: 0, rankCost: 0, container: 5, slot: 0,
    }]);
    changed = true;
  }
  return changed;
}

function tankPacket(tank) {
  return {
    m_tankUuid: tank.uuid, m_tpltId: tank.templateId, m_level: tank.level, m_nExp: tank.exp,
    m_contType: tank.container, m_extFlag: Number(tank.extFlag || 0), m_externalId: 0,
  };
}

function itemPacket(item) {
  return {
    m_itemUuid: item.uuid, m_templateId: item.templateId, m_count: 1, m_level: item.level,
    m_upLevel: item.upLevel, m_exp: item.exp, m_rank: item.rank, m_upCost: item.upCost,
    m_rankCost: item.rankCost, m_slotNo: item.slot,
  };
}

function tokenFor(profileKey) {
  const token = crypto.randomBytes(24).toString("base64url");
  tokens.set(token, profileKey); return token;
}

function json(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
  res.end(body);
}

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on("data", chunk => { size += chunk.length; if (size > limit) { reject(new Error("request too large")); req.destroy(); } else chunks.push(chunk); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function mimeType(file) {
  return ({ ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".json": "application/json", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav", ".bin": "application/octet-stream", ".k3": "application/octet-stream", ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" })[path.extname(file).toLowerCase()] || "application/octet-stream";
}

const CAPTCHA_GLYPHS = {
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
};
function pngChunk(type, data) {
  const name = Buffer.from(type); const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const crcInput = Buffer.concat([name, data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(crcInput));
  return Buffer.concat([length, name, data, crc]);
}
function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function demoCaptchaPng() {
  const width = 112, height = 40, scale = 3;
  const pixels = Buffer.alloc((width * 4 + 1) * height, 255);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1); pixels[row] = 0;
    for (let x = 0; x < width; x++) {
      const at = row + 1 + x * 4; pixels[at] = 244; pixels[at + 1] = 243; pixels[at + 2] = 250; pixels[at + 3] = 255;
    }
  }
  const put = (x, y) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const at = y * (width * 4 + 1) + 1 + x * 4;
    pixels[at] = 19; pixels[at + 1] = 24; pixels[at + 2] = 39; pixels[at + 3] = 255;
  };
  for (const [index, digit] of [..."1234"].entries()) {
    const glyph = CAPTCHA_GLYPHS[digit];
    for (let gy = 0; gy < glyph.length; gy++) for (let gx = 0; gx < glyph[gy].length; gx++) {
      if (glyph[gy][gx] === "1") for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) put(10 + index * 24 + gx * scale + sx, 9 + gy * scale + sy);
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(pixels)), pngChunk("IEND", Buffer.alloc(0))]);
}
const CAPTCHA_PNG = demoCaptchaPng().toString("base64");

function captchaId() {
  const now = Date.now();
  for (const [id, item] of captchas) if (item.expiresAt <= now) captchas.delete(id);
  const id = crypto.randomBytes(16).toString("hex");
  captchas.set(id, { answer: "1234", expiresAt: now + 10 * 60 * 1000 });
  return id;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
  if (req.method === "OPTIONS") { res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, X-Client-Instance", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" }); return res.end(); }
  if (url.pathname === "/health") return json(res, 200, { ok: true, mode: "local-demo" });
  if (req.method === "GET" && url.pathname === "/api/register/status") return json(res, 200, { ok: true, state: "open", quiz: false, regcode: false });
  if (req.method === "GET" && url.pathname === "/api/register/captcha") return json(res, 200, { ok: true, id: captchaId(), png: CAPTCHA_PNG, email: false, quiz: false, regcode: false });
  if (req.method === "POST" && url.pathname === "/api/register") {
    try {
      const payload = JSON.parse((await readBody(req)).toString("utf8"));
      const username = String(payload.username || "").trim().toLowerCase();
      const password = String(payload.password || "");
      if (!/^[a-z0-9_]{4,20}$/.test(username)) return json(res, 400, { ok: false, code: "BAD_USERNAME", error: "Tên tài khoản phải dài 4–20 ký tự, chỉ gồm chữ thường, số và dấu gạch dưới." });
      if (password.length < 6 || password.length > 64 || password.toLowerCase() === username) return json(res, 400, { ok: false, code: "WEAK_PASSWORD", error: "Mật khẩu không đạt yêu cầu." });
      const captcha = captchas.get(String(payload.captchaId || ""));
      if (!captcha || captcha.expiresAt <= Date.now() || String(payload.captcha || "").trim() !== captcha.answer) return json(res, 400, { ok: false, code: "BAD_CAPTCHA", error: "Mã xác nhận sai hoặc đã hết hạn.", renew: true });
      captchas.delete(String(payload.captchaId));
      const created = registerProfile(username, password);
      if (!created) return json(res, 409, { ok: false, code: "USERNAME_TAKEN", error: "Tên tài khoản đã được sử dụng." });
      return json(res, 200, { ok: true, username: created.profile.username });
    } catch (error) {
      console.warn(`Registration failed: ${error.message}`);
      return json(res, 400, { ok: false, code: "INVALID", error: "Yêu cầu đăng ký không hợp lệ." });
    }
  }
  if (req.method === "POST" && url.pathname === "/api/auth") {
    try {
      const payload = JSON.parse((await readBody(req)).toString("utf8"));
      const username = String(payload.username || "").trim().slice(0, 48);
      const password = String(payload.password || "");
      if (!username || !password) return json(res, 400, { ok: false, code: "INVALID", error: "Nhập tài khoản và mật khẩu." });
      const key = username.toLowerCase();
      const profile = profiles.get(key);
      if (!profile || !passwordMatches(profile, password)) return json(res, 401, { ok: false, code: "INVALID_CREDENTIALS", error: "Tài khoản hoặc mật khẩu không đúng." });
      const authToken = tokenFor(key);
      return json(res, 200, { ok: true, authToken, account: { username: profile.username, name: profile.character.name } });
    } catch (_error) { return json(res, 400, { ok: false, code: "INVALID", error: "Yêu cầu đăng nhập không hợp lệ." }); }
  }
  const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  const target = path.resolve(PUBLIC_ROOT, relative || "index.html");
  if (!target.startsWith(PUBLIC_ROOT + path.sep)) return json(res, 403, { ok: false });
  fs.stat(target, (error, stat) => {
    if (error || !stat.isFile()) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": mimeType(target), "Content-Length": stat.size, "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" });
    fs.createReadStream(target).pipe(res);
  });
});

function sendWsFrame(socket, opcode, payload) {
  const data = Buffer.from(payload); let head;
  if (data.length < 126) { head = Buffer.from([0x80 | opcode, data.length]); }
  else if (data.length < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(data.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); }
  socket.write(Buffer.concat([head, data]));
}

function defaultValue(field) {
  if (field.kind === "array") return [];
  if (field.kind === "struct") return defaultClass(field.class);
  if (field.type === "utf8") return "";
  if (field.type.endsWith("_words")) return { lowpart: 0, hipart: 0 };
  return 0;
}
function defaultClass(name) { return Object.fromEntries(schema[name].fields.map(field => [field.name, defaultValue(field)])); }

function websocket(req, socket, head) {
  const key = req.headers["sec-websocket-key"];
  if (!key || !["/ws/login", "/ws/gate", "/ws/comm"].includes(new URL(req.url, "http://localhost").pathname)) { socket.destroy(); return; }
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
  const role = new URL(req.url, "http://localhost").pathname.split("/").pop();
  let buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
  let username = ""; let profileKey = ""; let sessionKey = 0; let account = 0;

  function send(shortName, fields) { sendWsFrame(socket, 2, encodeMessage(shortName, fields)); }
  function sendVersion() { sendWsFrame(socket, 2, encodeVersionReply()); }
  function handlePacket(payload) {
    let packet;
    try { packet = parseProtocolFrame(payload); } catch (error) { console.warn(`[ws:${role}] bad packet: ${error.message}`); return; }
    switch (packet.className) {
      case "AuthMessage.RequestProtocolVersion": sendVersion(); break;
      case "AuthMessage.RequestAuthLogin": {
        profileKey = tokens.get(String(packet.fields.m_passwd || "")) || "";
        const profile = profiles.get(profileKey);
        if (!profile || profile.username.toLowerCase() !== String(packet.fields.m_name || "").toLowerCase()) {
          send("AuthMessage.LoginFail", { m_reason: 1, m_uOpenTime: 0, m_errMsg: "Phiên demo không hợp lệ. Hãy đăng nhập lại." }); break;
        }
        username = profile.username; account = profile.accountId; sessionKey = crypto.randomBytes(4).readUInt32LE(0) || 1;
        sessions.set(sessionKey, { username, profileKey, account });
        send("AuthMessage.LoginOk", { m_sessionkey: sessionKey, m_expire_time: Math.floor(Date.now() / 1000) + 3600, m_has_char: 1, m_nAcctId: account });
        send("AuthMessage.RegionServerList", { m_regions: [{ region_id: 299001, region_name: "BangBang (local demo)", gate_realm: "127.0.0.1", gate_port: PORT, comm_realm: "127.0.0.1", comm_port: PORT, cur_load: 0, is_pvp: 0, open_time: 0 }] });
        break;
      }
      case "AuthMessage.RequestServerLogin": {
        const saved = sessions.get(Number(packet.fields.m_session));
        if (!saved || saved.account !== Number(packet.fields.m_nAcctId)) { send("AuthMessage.CloseSessionConfirm", { m_reason: 1 }); break; }
        username = saved.username; profileKey = saved.profileKey; account = saved.account; sessionKey = Number(packet.fields.m_session);
        const profile = profiles.get(profileKey);
        if (!profile) { send("AuthMessage.CloseSessionConfirm", { m_reason: 1 }); break; }
        const basic = defaultClass("sixcube.protocol.BulkDataType.CHAR_BASIC");
        basic.account_oid = account; basic.sexes = profile.character.sex; basic.level = profile.character.level; basic.exp = profile.character.exp;
        basic.thew = 100; basic.name = profile.character.name; basic.charUuid = profile.character.uuid;
        send("CharMessage.NotifyCharList", { m_list: [{ m_basic: basic, m_charUuid: profile.character.uuid }] });
        break;
      }
      case "WorldMessage.WorldEnterMessage": {
        const profile = profiles.get(profileKey);
        if (profile) {
          const loadoutChanged = ensureDemoLoadout(profile);
          profile.progress.worldEntries = Number(profile.progress?.worldEntries || 0) + 1;
          profile.progress.lastWorldAt = new Date().toISOString();
          saveProfile(profileKey, profile);
          if (loadoutChanged || profile.tanks?.length) {
            send("TankMessage.NotifyTankList", { m_tankVec: (profile.tanks || []).map(tankPacket), m_notifyType: 1, m_contType: 0 });
          }
        }
        send("WorldMessage.WorldEnterConfirm", { m_account_oid: account, m_game_token: sessionKey });
        break;
      }
      case "ItemMessage.RequestContainerItemMessage": {
        const profile = profiles.get(profileKey);
        const container = Number(packet.fields.m_contType || 0);
        if (profile && container === 5) {
          const changed = ensureDemoLoadout(profile);
          if (changed) saveProfile(profileKey, profile);
          send("ItemMessage.NotifyItemList", {
            m_contType: 5,
            m_itemVec: (profile.items || []).filter(item => Number(item.container) === 5).map(itemPacket),
            m_notifyType: 1,
          });
        }
        break;
      }
      case "SystemMessage.RequestPing":
        send("SystemMessage.NotifyPingGateSvr", { m_recvTime: { lowpart: Date.now() >>> 0, hipart: Math.floor(Date.now() / 0x100000000) }, m_time: Math.floor(Date.now() / 1000) >>> 0 });
        break;
      default:
        // Other requests are intentionally ignored in this first lobby-only mock.
        break;
    }
  }

  function consume(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const first = buffer[0], second = buffer[1]; const opcode = first & 0x0f; const masked = (second & 0x80) !== 0;
      let length = second & 0x7f; let offset = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (buffer.length < 10) return; const wide = buffer.readBigUInt64BE(2); if (wide > 1048576n) return socket.destroy(); length = Number(wide); offset = 10; }
      if (!masked) return socket.destroy();
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4); offset += 4;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buffer = buffer.subarray(offset + length);
      if (opcode === 8) { sendWsFrame(socket, 8, payload); socket.end(); return; }
      if (opcode === 9) { sendWsFrame(socket, 10, payload); continue; }
      if (opcode === 2) handlePacket(payload);
      else if (opcode === 1) return socket.destroy();
    }
  }
  socket.on("data", consume);
  socket.on("error", () => {});
  socket.on("close", () => {});
  // The client FrameStream expects a two-byte zero greeting before protocol frames.
  sendWsFrame(socket, 2, Buffer.from([0, 0]));
  if (head.length) consume(head);
}

server.on("upgrade", websocket);
server.listen(PORT, HOST, () => {
  console.log(`BangBang local demo listening on http://${HOST}:${PORT}`);
  console.log("Local registration is enabled. Passwords are stored only as salted scrypt hashes; demo CAPTCHA answer: 1234.");
  console.log("Demo accounts/progress persist in server/data/profiles.json. Combat is not implemented.");
});

server.on("error", error => { console.error(`Server failed: ${error.message}`); process.exitCode = 1; });
