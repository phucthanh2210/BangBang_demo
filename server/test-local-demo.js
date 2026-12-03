"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { test } = require("node:test");

const PROJECT = path.resolve(__dirname, "..");
const SERVER = path.join(__dirname, "server.js");
const serverSource = fs.readFileSync(SERVER, "utf8");
const battleStateSource = fs.readFileSync(path.join(PROJECT, "client_godot/battle/battle_state.gd"), "utf8");
const ASSET_ROOT = path.join(__dirname, "public/godot/a");
const assetIndex = JSON.parse(fs.readFileSync(path.join(ASSET_ROOT, "index.json"), "utf8"));
const SCHEMA_FILE = path.join(PROJECT, "client_godot/net/battle_protocol/protocol_schema.gd");
const IDS_FILE = path.join(PROJECT, "client_godot/net/battle_protocol/message_ids.gd");
const schemaSource = fs.readFileSync(SCHEMA_FILE, "utf8");
const schemaMarker = "const CLASSES: Dictionary =";
const schemaStart = schemaSource.indexOf("{", schemaSource.indexOf(schemaMarker));
const schemaEnd = schemaSource.lastIndexOf("\n}");
const schema = JSON.parse(schemaSource.slice(schemaStart, schemaEnd + 2).replace(/,\s*([}\]])/g, "$1"));
const byId = new Map();
const byClass = new Map();
for (const match of fs.readFileSync(IDS_FILE, "utf8").matchAll(/^\s*(\d+):\s*"([^"]+)"/gm)) {
  byId.set(Number(match[1]), match[2]);
  byClass.set(match[2], Number(match[1]));
}

let child;
let childOutput = "";
let dataDir;
let baseUrl;
let serverPort;

function request(url, options = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: target.hostname, port: Number(target.port), path: `${target.pathname}${target.search}`,
      method: options.method || "GET", headers: options.headers || {} }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        resolve({ status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300,
          headers: { get: name => response.headers[String(name).toLowerCase()] || null },
          text: async () => body, json: async () => JSON.parse(body) });
      });
    });
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function encodeScalar(type, value) {
  if (type === "utf8") {
    const bytes = Buffer.from(String(value ?? ""), "utf8");
    const size = Buffer.alloc(2); size.writeUInt16LE(bytes.length);
    return Buffer.concat([size, bytes]);
  }
  if (type === "u64_words" || type === "i64_words") {
    const bytes = Buffer.alloc(8);
    bytes.writeUInt32LE(Number(value?.lowpart || 0), 0);
    type === "i64_words" ? bytes.writeInt32LE(Number(value?.hipart || 0), 4) : bytes.writeUInt32LE(Number(value?.hipart || 0), 4);
    return bytes;
  }
  const size = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, f32: 4 }[type];
  assert.ok(size, `unsupported scalar ${type}`);
  const bytes = Buffer.alloc(size); const number = Number(value || 0);
  const writer = { u8: "writeUInt8", i8: "writeInt8", u16: "writeUInt16LE", i16: "writeInt16LE", u32: "writeUInt32LE", i32: "writeInt32LE", f32: "writeFloatLE" }[type];
  bytes[writer](number, 0);
  return bytes;
}

function defaultValue(field) {
  if (field.kind === "array") return [];
  if (field.kind === "struct") return defaultClass(field.class);
  if (field.type === "utf8") return "";
  if (field.type.endsWith("_words")) return { lowpart: 0, hipart: 0 };
  return 0;
}

function defaultClass(name) {
  const fields = schema[name]?.fields;
  assert.ok(fields, `missing protocol class ${name}`);
  return Object.fromEntries(fields.map(field => [field.name, defaultValue(field)]));
}

function encodeValue(field, value) {
  if (field.kind === "scalar") return encodeScalar(field.type, value);
  if (field.kind === "struct") return encodeClass(field.class, value || {});
  if (field.kind === "array") {
    const rows = Array.isArray(value) ? value : [];
    return Buffer.concat([encodeScalar(field.length_type, rows.length), ...rows.map(row => encodeValue(field.element, row))]);
  }
  throw new Error(`unsupported protocol field kind ${field.kind}`);
}

function encodeClass(name, value = {}) {
  const definition = schema[name];
  assert.ok(definition, `missing protocol class ${name}`);
  return Buffer.concat(definition.fields.map(field => encodeValue(field, value[field.name])));
}

function encodeMessage(shortName, fields = {}) {
  const fullName = `sixcube.protocol.${shortName}`;
  const id = byClass.get(fullName);
  assert.ok(id !== undefined, `missing message ID for ${fullName}`);
  const body = encodeClass(fullName, fields);
  const frame = Buffer.alloc(8 + body.length);
  frame.writeUInt16LE(frame.length, 0); frame.writeUInt16LE(id, 2); frame.writeUInt32LE(0, 4); body.copy(frame, 8);
  return frame;
}

function readScalar(type, bytes, cursor) {
  if (type === "utf8") {
    const length = bytes.readUInt16LE(cursor.offset); cursor.offset += 2;
    const value = bytes.toString("utf8", cursor.offset, cursor.offset + length); cursor.offset += length;
    return value;
  }
  if (type === "u64_words" || type === "i64_words") {
    const value = { lowpart: bytes.readUInt32LE(cursor.offset), hipart: type === "i64_words" ? bytes.readInt32LE(cursor.offset + 4) : bytes.readUInt32LE(cursor.offset + 4) };
    cursor.offset += 8; return value;
  }
  const size = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, f32: 4 }[type];
  assert.ok(size && cursor.offset + size <= bytes.length, `truncated ${type}`);
  const reader = { u8: "readUInt8", i8: "readInt8", u16: "readUInt16LE", i16: "readInt16LE", u32: "readUInt32LE", i32: "readInt32LE", f32: "readFloatLE" }[type];
  const value = bytes[reader](cursor.offset); cursor.offset += size; return value;
}

function decodeClass(name, bytes, cursor) {
  const definition = schema[name];
  assert.ok(definition, `unknown response class ${name}`);
  const value = {};
  for (const field of definition.fields) {
    if (field.kind === "scalar") value[field.name] = readScalar(field.type, bytes, cursor);
    else if (field.kind === "struct") value[field.name] = decodeClass(field.class, bytes, cursor);
    else if (field.kind === "array") {
      const count = readScalar(field.length_type, bytes, cursor);
      assert.ok(count <= 4096, "response array exceeds smoke-test cap");
      value[field.name] = Array.from({ length: count }, () => field.element.kind === "struct"
        ? decodeClass(field.element.class, bytes, cursor)
        : readScalar(field.element.type, bytes, cursor));
    }
  }
  return value;
}

class WebSocketProbe {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.handshakeDone = false;
    this.messages = [];
    this.waiters = [];
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    socket.on("data", data => this.#receive(data));
    socket.on("error", error => {
      if (!this.handshakeDone) this.rejectReady(error);
      for (const waiter of this.waiters.splice(0)) { clearTimeout(waiter.timer); waiter.reject(error); }
    });
    socket.on("close", () => {
      for (const waiter of this.waiters.splice(0)) { clearTimeout(waiter.timer); waiter.reject(new Error("WebSocket closed before expected packet")); }
    });
  }

  static async connect(port, role, origin = `http://127.0.0.1:${port}`) {
    const socket = net.connect(port, "127.0.0.1");
    const probe = new WebSocketProbe(socket);
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    const key = crypto.randomBytes(16).toString("base64");
    socket.write([
      `GET /ws/${role} HTTP/1.1`, `Host: 127.0.0.1:${port}`, "Upgrade: websocket", "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`, "Sec-WebSocket-Version: 13", `Origin: ${origin}`, "", "",
    ].join("\r\n"));
    await probe.ready;
    return probe;
  }

  #receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (!this.handshakeDone) {
      const end = this.buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const headers = this.buffer.toString("ascii", 0, end);
      if (!/^HTTP\/1\.1 101\b/.test(headers)) { this.rejectReady(new Error(`WebSocket handshake failed: ${headers}`)); this.socket.destroy(); return; }
      this.buffer = this.buffer.subarray(end + 4); this.handshakeDone = true; this.resolveReady();
    }
    while (this.buffer.length >= 2) {
      const opcode = this.buffer[0] & 0x0f;
      let length = this.buffer[1] & 0x7f; let offset = 2;
      if (length === 126) { if (this.buffer.length < 4) return; length = this.buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (this.buffer.length < 10) return; const wide = this.buffer.readBigUInt64BE(2); assert.ok(wide <= 1048576n); length = Number(wide); offset = 10; }
      const masked = (this.buffer[1] & 0x80) !== 0;
      if (this.buffer.length < offset + (masked ? 4 : 0) + length) return;
      let payload;
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4); offset += 4;
        payload = Buffer.from(this.buffer.subarray(offset, offset + length));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      } else payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(offset + length);
      if (opcode !== 2 || payload.length < 8 || payload.readUInt16LE(0) !== payload.length) continue;
      const id = payload.readUInt16LE(2);
      this.messages.push({ id, className: byId.get(id) || "", payload });
      this.#flushWaiters();
    }
  }

  #flushWaiters() {
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const waiter = this.waiters[i];
      const at = this.messages.findIndex(message => waiter.matches(message));
      if (at < 0) continue;
      const [message] = this.messages.splice(at, 1); this.waiters.splice(i, 1); clearTimeout(waiter.timer); waiter.resolve(message);
    }
  }

  send(payload) {
    let header;
    const mask = crypto.randomBytes(4);
    if (payload.length < 126) header = Buffer.from([0x82, 0x80 | payload.length]);
    else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x82; header[1] = 0xfe; header.writeUInt16BE(payload.length, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x82; header[1] = 0xff; header.writeBigUInt64BE(BigInt(payload.length), 2); }
    const encoded = Buffer.from(payload); for (let i = 0; i < encoded.length; i++) encoded[i] ^= mask[i & 3];
    this.socket.write(Buffer.concat([header, mask, encoded]));
  }

  sendProtocol(name, fields) { this.send(encodeMessage(name, fields)); }

  waitFor(predicate, label, timeoutMs = 5000) {
    const index = this.messages.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { matches: predicate, resolve, reject, timer: setTimeout(() => {
        this.waiters = this.waiters.filter(item => item !== waiter);
        reject(new Error(`Timed out waiting for ${label}`));
      }, timeoutMs) };
      this.waiters.push(waiter);
    });
  }

  waitForClass(name, timeoutMs) {
    const fullName = `sixcube.protocol.${name}`;
    return this.waitFor(message => message.className === fullName, name, timeoutMs);
  }

  waitForId(id, timeoutMs) { return this.waitFor(message => message.id === id, `raw message ${id}`, timeoutMs); }

  fields(message) {
    if (!message.className) return {};
    return decodeClass(message.className, message.payload, { offset: 8 });
  }

  close() { this.socket.destroy(); }
}

function sendRawProtocol(probe, id, body) {
  const frame = Buffer.alloc(8 + body.length); frame.writeUInt16LE(frame.length, 0); frame.writeUInt16LE(id, 2); body.copy(frame, 8); probe.send(frame);
}

async function freePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function startServer() {
  serverPort = await freePort();
  baseUrl = `http://127.0.0.1:${serverPort}`;
  child = spawn(process.execPath, [SERVER], { cwd: __dirname, env: { ...process.env, BANGBANG_PORT: String(serverPort), BANGBANG_DATA_DIR: dataDir, BANGBANG_PVE_CLEAR_MS: "60000" }, windowsHide: true });
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", data => { childOutput += data; });
  child.stderr.on("data", data => { childOutput += data; });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`Server exited during startup.\n${childOutput}`);
    try { if ((await request(`${baseUrl}/health`)).ok) return; } catch (_error) { /* wait for listen */ }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Server did not start.\n${childOutput}`);
}

async function stopServer() {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([new Promise(resolve => child.once("exit", resolve)), new Promise(resolve => setTimeout(resolve, 3000))]);
  if (child.exitCode === null) child.kill("SIGKILL");
  child = undefined;
}

async function postJson(url, value) {
  return request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
}

function decodeProtocolFields(message) {
  return decodeClass(message.className, message.payload, { offset: 8 });
}

function objectEnd(source, open) {
  let depth = 0; let quote = ""; let escaped = false;
  for (let i = open; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (["\"", "'", "`"].includes(char)) { quote = char; continue; }
    if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return i;
  }
  return -1;
}

function assertProtocolFieldNames() {
  const errors = [];
  for (const [id, name] of byId) if (!schema[name]) errors.push(`ID ${id} references missing schema class ${name}`);
  for (const match of serverSource.matchAll(/case\s+"([\w.]+)"\s*:/g)) {
    const start = match.index + match[0].length; const next = serverSource.indexOf("case ", start);
    const block = serverSource.slice(start, next < 0 ? serverSource.length : next);
    const className = `sixcube.protocol.${match[1]}`;
    const allowed = new Set((schema[className]?.fields || []).map(field => field.name));
    for (const field of block.matchAll(/packet\.fields\.([A-Za-z_]\w*)/g)) {
      if (!allowed.has(field[1])) errors.push(`inbound ${match[1]}.${field[1]} is absent from schema`);
    }
  }
  for (const match of serverSource.matchAll(/send\("([\w.]+)"\s*,\s*\{/g)) {
    const open = match.index + match[0].lastIndexOf("{"); const end = objectEnd(serverSource, open);
    if (end < 0) { errors.push(`cannot parse send() object for ${match[1]}`); continue; }
    const body = serverSource.slice(open + 1, end); let depth = 0; let quote = ""; let escaped = false; let part = "";
    const keys = [];
    for (const char of `${body},`) {
      if (quote) {
        part += char;
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === quote) quote = "";
        continue;
      }
      if (["\"", "'", "`"].includes(char)) { quote = char; part += char; continue; }
      if (["{", "[", "("].includes(char)) depth++;
      else if (["}", "]", ")"].includes(char)) depth--;
      if (char === "," && depth === 0) {
        const key = part.match(/^\s*([A-Za-z_]\w*)\s*:/);
        if (key) keys.push(key[1]);
        part = "";
      } else part += char;
    }
    const className = `sixcube.protocol.${match[1]}`;
    const allowed = new Set((schema[className]?.fields || []).map(field => field.name));
    for (const key of keys) if (!allowed.has(key)) errors.push(`outbound ${match[1]}.${key} is absent from schema`);
  }
  assert.deepEqual(errors, []);
}

function waitForProtocolFields(probe, name, predicate, label = name) {
  const fullName = `sixcube.protocol.${name}`;
  return probe.waitFor(message => message.className === fullName && predicate(decodeProtocolFields(message)), label)
    .then(decodeProtocolFields);
}

test("all server protocol IDs and literal field names match the generated schema", () => {
  assertProtocolFieldNames();
});

test("battle sight assigns turf before filtering demo1's class-4 tank ID", () => {
  const demo1Id = crypto.createHash("sha256").update("demo1").digest().readUInt32LE(0);
  assert.equal(demo1Id, 324135521);
  assert.equal(demo1Id >>> 26, 4);

  const sightStart = battleStateSource.indexOf("func _sight() -> void :");
  const fallbackStart = battleStateSource.indexOf("func _sight_pe0() -> void :", sightStart);
  const nextFunction = battleStateSource.indexOf("\nfunc now_ms()", fallbackStart);
  assert.ok(sightStart >= 0 && fallbackStart > sightStart && nextFunction > fallbackStart, "sight functions should remain present");

  const sight = battleStateSource.slice(sightStart, fallbackStart);
  const fallback = battleStateSource.slice(fallbackStart, nextFunction);
  assert.ok(sight.indexOf('obj["turf"] =') >= 0 && sight.indexOf('obj["turf"] =') < sight.indexOf("if id >> 26 == 4:"),
    "primary sight must initialize turf before skipping class-4 IDs");
  assert.ok(fallback.indexOf('obj["turf"] =') >= 0 && fallback.indexOf('obj["turf"] =') < fallback.indexOf("if int(obj.id) >> 26 == 4:"),
    "fallback sight must initialize turf before skipping class-4 IDs");
  assert.doesNotMatch(sight + fallback, /obj\.turf|probe\.turf/, "visibility checks must tolerate missing terrain metadata");
});

test("indexed maps, tank faces, component sheets, and effect index exist", () => {
  const missing = { maps: [], mapImages: [], tankFaces: [], components: [], componentPages: [] };
  for (const [id, relative] of Object.entries(assetIndex.maps || {})) {
    const directory = path.join(ASSET_ROOT, relative);
    const mapFile = path.join(directory, "map.json");
    if (!fs.existsSync(mapFile)) { missing.maps.push(id); continue; }
    const map = JSON.parse(fs.readFileSync(mapFile, "utf8"));
    for (const [name, image] of Object.entries(map.visual?.images || {})) {
      if (image?.file && !fs.existsSync(path.join(directory, image.file))) missing.mapImages.push(`${id}:${name}:${image.file}`);
    }
  }
  const componentIds = new Set();
  for (const parts of Object.values(assetIndex.externals || {})) {
    for (const component of Object.values(parts || {})) componentIds.add(Number(component));
  }
  for (const [tank, external] of Object.entries(assetIndex.tanks || {})) {
    if (!assetIndex.externals?.[String(external)]?.body) missing.tankFaces.push(`${tank}:${external}`);
  }
  for (const component of componentIds) {
    const file = path.join(ASSET_ROOT, "c", `${component}.json`);
    if (!fs.existsSync(file)) { missing.components.push(component); continue; }
    const sheet = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const page of sheet.pages || []) if (!fs.existsSync(path.join(ASSET_ROOT, "c", page.file))) missing.componentPages.push(`${component}:${page.file}`);
  }
  assert.ok(fs.existsSync(path.join(ASSET_ROOT, assetIndex.fx || "e/index.json")), "effect index is missing");
  assert.deepEqual(missing, { maps: [], mapImages: [], tankFaces: [], components: [], componentPages: [] });
});

test("damaged profile data stops startup without overwriting saved data", async () => {
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), "bangbang-profile-guard-"));
  const profilePath = path.join(brokenDir, "profiles.json");
  const original = "{ this is intentionally not json\n";
  fs.writeFileSync(profilePath, original);
  let processRef;
  let output = "";
  let startupTimer;
  try {
    const port = await freePort();
    processRef = spawn(process.execPath, [SERVER], { cwd: __dirname, env: { ...process.env, BANGBANG_PORT: String(port), BANGBANG_DATA_DIR: brokenDir }, windowsHide: true });
    processRef.stdout.setEncoding("utf8"); processRef.stderr.setEncoding("utf8");
    processRef.stdout.on("data", data => { output += data; }); processRef.stderr.on("data", data => { output += data; });
    const code = await Promise.race([
      new Promise(resolve => processRef.once("exit", resolve)),
      new Promise((_, reject) => { startupTimer = setTimeout(() => reject(new Error("server did not reject corrupt profile data")), 3000); }),
    ]);
    clearTimeout(startupTimer);
    assert.notEqual(code, 0);
    assert.match(output, /Demo profile data is not valid JSON/);
    assert.equal(fs.readFileSync(profilePath, "utf8"), original);
  } finally {
    clearTimeout(startupTimer);
    if (processRef && processRef.exitCode === null) processRef.kill();
    fs.rmSync(brokenDir, { recursive: true, force: true });
  }
});

test("local demo HTTP, account, protocol, battle, and persistence smoke test", async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bangbang-demo-qa-"));
  const probes = [];
  try {
    await startServer();

    const root = await request(baseUrl); assert.equal(root.status, 200); assert.equal((await root.json()).health, "/health");
    assert.equal((await request(`${baseUrl}/health`)).status, 200);
    assert.equal((await request(`${baseUrl}/godot/a/index.json`)).status, 200);
    assert.equal((await request(`${baseUrl}/goodsshopquery.php?gt=1`)).status, 200);
    assert.match(await (await request(`${baseUrl}/goodsshopquery.php?gt=1`)).text(), /<row goods_id=/);
    assert.match(await (await request(`${baseUrl}/goodsshopquery.php?gt=2`)).text(), /goods_type="2"/);
    assert.match(await (await request(`${baseUrl}/xml/ActivityTemplate_table.xml`)).text(), /Kẻ hủy diệt/);
    const convertXml = await (await request(`${baseUrl}/xml/ItemConvertTemplate_table.xml`)).text();
    assert.match(convertXml, /nConvertMax="10"/);
    assert.match(await (await request(`${baseUrl}/awardquery.php`)).text(), /BANGBANG/);
    assert.deepEqual(await (await request(`${baseUrl}/cMysticBallRank.php`)).json(), { datas: [] });
    assert.equal((await request(`${baseUrl}/cLeagueList.php`)).status, 200);
    assert.equal((await request(`${baseUrl}/cLeagueInfo.php`)).status, 200);
    assert.equal((await request(`${baseUrl}/cLeagueCheckEnroll.php?type=1`)).status, 200);
    assert.equal((await request(`${baseUrl}/cLeagueAwardForPlayer.php`)).status, 200);
    assert.equal((await request(`${baseUrl}/getuseraward.php?account_id=0`)).status, 200);

    const localOrigin = await request(`${baseUrl}/health`, { headers: { Origin: baseUrl } });
    assert.equal(localOrigin.status, 200); assert.equal(localOrigin.headers.get("access-control-allow-origin"), baseUrl);
    const hostileOrigin = await request(`${baseUrl}/health`, { headers: { Origin: "https://attacker.example" } });
    assert.equal(hostileOrigin.status, 403); assert.equal(hostileOrigin.headers.get("access-control-allow-origin"), null);
    await assert.rejects(WebSocketProbe.connect(serverPort, "login", "https://attacker.example"), /WebSocket handshake failed/);
    const malformedPath = await request(`${baseUrl}/%ZZ`);
    assert.equal(malformedPath.status, 400);

    const captcha = await (await request(`${baseUrl}/api/register/captcha`)).json();
    assert.equal(Buffer.from(captcha.png, "base64").subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal((await postJson(`${baseUrl}/api/register`, { username: "bad name", password: "Passw0rd!", captchaId: captcha.id, captcha: "1234" })).status, 400);
    assert.equal((await postJson(`${baseUrl}/api/register`, { username: "demo1", password: "DemoPass!23" })).status, 400);
    const created = await postJson(`${baseUrl}/api/register`, { username: "demo1", password: "DemoPass!23", captchaId: captcha.id, captcha: "1234" });
    assert.equal(created.status, 200);
    const duplicateCaptcha = await (await request(`${baseUrl}/api/register/captcha`)).json();
    assert.equal((await postJson(`${baseUrl}/api/register`, { username: "demo1", password: "AnotherPass!2", captchaId: duplicateCaptcha.id, captcha: "1234" })).status, 409);
    assert.equal((await postJson(`${baseUrl}/api/auth`, { username: "demo1", password: "wrong" })).status, 401);
    const login = await (await postJson(`${baseUrl}/api/auth`, { username: "demo1", password: "DemoPass!23" })).json();
    assert.equal(login.ok, true); assert.ok(login.authToken);

    const loginSocket = await WebSocketProbe.connect(serverPort, "login"); probes.push(loginSocket);
    loginSocket.sendProtocol("AuthMessage.RequestProtocolVersion", { m_client_ver: "local-qa" });
    assert.equal((await loginSocket.waitForId(903)).payload.readUInt16LE(0), 20);
    loginSocket.sendProtocol("AuthMessage.RequestAuthLogin", { m_name: "demo1", m_passwd: login.authToken });
    const loginOk = decodeProtocolFields(await loginSocket.waitForClass("AuthMessage.LoginOk"));
    const regionList = decodeProtocolFields(await loginSocket.waitForClass("AuthMessage.RegionServerList"));
    assert.ok(loginOk.m_sessionkey > 0); assert.ok(loginOk.m_nAcctId > 0); assert.equal(regionList.m_regions.length, 1);
    assert.equal(regionList.m_regions[0].gate_port, serverPort);

    const replaySocket = await WebSocketProbe.connect(serverPort, "login"); probes.push(replaySocket);
    replaySocket.sendProtocol("AuthMessage.RequestAuthLogin", { m_name: "demo1", m_passwd: login.authToken });
    await replaySocket.waitForClass("AuthMessage.LoginFail");

    const gate = await WebSocketProbe.connect(serverPort, "gate"); probes.push(gate);
    gate.sendProtocol("AuthMessage.RequestServerLogin", { m_session: loginOk.m_sessionkey, m_nAcctId: loginOk.m_nAcctId });
    await gate.waitForClass("CharMessage.NotifyCharList");
    gate.sendProtocol("WorldMessage.WorldEnterMessage", { m_char_uuid: `local-${loginOk.m_nAcctId}` });
    await gate.waitForClass("WorldMessage.WorldEnterConfirm");
    const initialTanks = decodeProtocolFields(await gate.waitForClass("TankMessage.NotifyTankList")).m_tankVec;
    assert.ok(initialTanks.length > 1, "demo1 should receive the catalog tank roster");
    assert.equal(initialTanks[0].m_level, 6);
    await gate.waitForClass("CharMessage.NotifyCharData");
    const quests = decodeProtocolFields(await gate.waitForClass("QuestMessage.NotifyQuestList"));
    assert.ok(quests.m_questVec.length > 0);

    gate.sendProtocol("CharMessage.RequestSignIn", {});
    const firstSign = await gate.waitForId(1400);
    assert.equal(firstSign.payload.readUInt16LE(0), firstSign.payload.length);
    await gate.waitForClass("CurrencyMessage.CharCurrencyAction");
    const profilePath = path.join(dataDir, "profiles.json");
    let profileFile = JSON.parse(fs.readFileSync(profilePath, "utf8"));
    let savedProfile = profileFile.profiles.demo1;
    const silverAfterSign = savedProfile.game.currency.silver;
    assert.equal(savedProfile.game.events.signIn.count, 1);
    gate.sendProtocol("CharMessage.RequestSignIn", {});
    await gate.waitForId(1400); await gate.waitForClass("CurrencyMessage.CharCurrencyAction");
    profileFile = JSON.parse(fs.readFileSync(profilePath, "utf8"));
    assert.equal(profileFile.profiles.demo1.game.currency.silver, silverAfterSign, "daily sign-in must not award twice");

    gate.sendProtocol("ItemMessage.RequestConvertItem", { m_convertVec: [{ m_nConvertId: 8100, m_nConvertCnt: 3 }] });
    const converted = await waitForProtocolFields(gate, "ItemMessage.NotifyItemList", fields => fields.m_contType === 2 && fields.m_itemVec.length === 3, "converted inventory");
    assert.equal(converted.m_itemVec.length, 3);

    gate.sendProtocol("TradeMessage.BuyGoodsMessage", { m_type: 1, m_info: { m_goodsId: 701001, m_coinType: 3, m_count: 1 } });
    await gate.waitForId(1041);
    const bought = await waitForProtocolFields(gate, "ItemMessage.NotifyItemList", fields => fields.m_contType === 2 && fields.m_itemVec.length === 4, "shop purchase inventory");
    assert.equal(bought.m_itemVec.length, 4);

    gate.sendProtocol("AwardMessage.RequestDrawAward", { m_awardId: 900001, m_validate: "BANGBANG" });
    const redeem = decodeProtocolFields(await gate.waitForClass("AwardMessage.DrawAwardResult"));
    assert.equal(redeem.m_isOk, 0, "valid demo code is accepted by the client protocol convention");
    await waitForProtocolFields(gate, "ItemMessage.NotifyItemList", fields => fields.m_contType === 2 && fields.m_itemVec.length === 5, "redeem inventory");
    gate.sendProtocol("AwardMessage.RequestDrawAward", { m_awardId: 900001, m_validate: "DEMO2026" });
    const duplicateRedeem = decodeProtocolFields(await gate.waitForClass("AwardMessage.DrawAwardResult"));
    assert.equal(duplicateRedeem.m_isOk, 1, "redeem code can only be claimed once per account");

    gate.sendProtocol("ChapterMessage.RequestSoloPveInfoMessage", {});
    assert.ok(decodeProtocolFields(await gate.waitForClass("ChapterMessage.NotifyCityInfoInit")).m_infoVec.length > 0);
    gate.sendProtocol("ChapterMessage.RequestSweepSoloMap", { m_nCityId: 201, m_nCount: 6 });
    const sweep = await gate.waitForId(1305);
    assert.equal(sweep.payload.readUInt16LE(8), 6);
    assert.equal(sweep.payload.length, 8 + 2 + 6 * 26);
    const sweepQuests = decodeProtocolFields(await gate.waitForClass("QuestMessage.NotifyQuestList"));
    const completedProgress = sweepQuests.m_questVec.find(row => row.m_nId === 1013);
    assert.equal(completedProgress.m_nCheckCount, 6);
    assert.equal(completedProgress.m_nState, 3);
    gate.sendProtocol("QuestMessage.RequestCompleteQuest", { m_nQuestId: 1013 });
    assert.equal(decodeProtocolFields(await gate.waitForClass("QuestMessage.NotifyCompleteQuest")).m_questId, 1013);
    assert.equal(decodeProtocolFields(await gate.waitForClass("QuestMessage.NotifyQuestInfo")).m_questInfo.m_nState, 4);
    gate.sendProtocol("CharMessage.RequestPveRecord", { m_nMapId: 201 });
    const pveRecord = await gate.waitForId(1516);
    assert.equal(pveRecord.payload.readUInt32LE(8), 201);
    assert.ok(pveRecord.payload.readUInt32LE(12) > 0);

    gate.sendProtocol("ActivityMessage.OpenBossActUI", {});
    const boss = decodeProtocolFields(await gate.waitForClass("ActivityMessage.ActivityNotifyBossData"));
    assert.ok(boss.m_iBossHp > 0 && boss.m_iBossMaxHp >= boss.m_iBossHp);

    gate.sendProtocol("ActivityMessage.ActivityEnterBoss", {});
    const bossEntry = decodeProtocolFields(await gate.waitForClass("ActivityMessage.ActivityNotifyBossData"));
    const bossPicking = decodeProtocolFields(await gate.waitForClass("RoomMessage.NotifyPairSceneStart"));
    const bossPickBody = Buffer.alloc(13);
    bossPickBody.writeUInt32LE(bossPicking.m_nSceneId, 0); bossPickBody.writeUInt32LE(initialTanks[0].m_tpltId, 4);
    bossPickBody.writeUInt32LE(initialTanks[0].m_contType, 8); bossPickBody[12] = 4;
    sendRawProtocol(gate, 215, bossPickBody);
    await gate.waitForClass("SceneMessage.NotifyTankSelected");
    await gate.waitForClass("TankMessage.NotifyTankList");
    const bossLock = Buffer.alloc(4); bossLock.writeUInt32LE(bossPicking.m_nSceneId, 0); sendRawProtocol(gate, 614, bossLock);
    await gate.waitForClass("SceneMessage.NotifyTankLocked");
    const bossStart = decodeProtocolFields(await gate.waitForClass("RoomMessage.NotifyStartGame"));
    assert.equal(bossStart.m_nMapId, 40002);
    await gate.waitForClass("TankMessage.NotifySelfData");
    for (let i = 0; i < 12; i++) gate.sendProtocol("TankMessage.RequestUseSkill", {});
    for (let i = 0; i < 12; i++) await gate.waitForClass("SceneMessage.SyncSceneData");
    const bossAfter = decodeProtocolFields(await gate.waitForClass("ActivityMessage.ActivityNotifyBossData"));
    assert.ok(bossAfter.m_iBossHp < bossEntry.m_iBossHp);
    await gate.waitForClass("SceneMessage.NotifyExitBattle");

    gate.sendProtocol("TankMessage.RequestUseTankHalo", { m_sTankUUID: initialTanks[0].m_tankUuid, m_nHaloId: 7003002 });
    const halo = decodeProtocolFields(await gate.waitForClass("TankMessage.NotifyUseTankHaloResult"));
    assert.equal(halo.m_bSuccess, 1);

    gate.sendProtocol("ChapterMessage.RequestSelectTutorMap", { m_nMapId: 201 });
    const picking = decodeProtocolFields(await gate.waitForClass("RoomMessage.NotifyPairSceneStart"));
    const chosenTank = initialTanks[1];
    const pickBody = Buffer.alloc(13);
    pickBody.writeUInt32LE(picking.m_nSceneId, 0); pickBody.writeUInt32LE(chosenTank.m_tpltId, 4); pickBody.writeUInt32LE(chosenTank.m_contType, 8); pickBody[12] = 4;
    sendRawProtocol(gate, 215, pickBody);
    const picked = decodeProtocolFields(await gate.waitForClass("SceneMessage.NotifyTankSelected"));
    assert.equal(picked.m_nTankId, chosenTank.m_tpltId);
    const rosterAfterPick = decodeProtocolFields(await gate.waitForClass("TankMessage.NotifyTankList")).m_tankVec;
    assert.equal(rosterAfterPick.find(row => row.m_tankUuid === chosenTank.m_tankUuid).m_extFlag & 2, 2);
    const lockBody = Buffer.alloc(4); lockBody.writeUInt32LE(picking.m_nSceneId, 0); sendRawProtocol(gate, 614, lockBody);
    await gate.waitForClass("SceneMessage.NotifyTankLocked");
    const start = decodeProtocolFields(await gate.waitForClass("RoomMessage.NotifyStartGame"));
    assert.equal(start.m_nMapId, 201);
    const self = decodeProtocolFields(await gate.waitForClass("TankMessage.NotifySelfData"));
    assert.equal(self.m_selfData.m_acctOid, loginOk.m_nAcctId);
    assert.equal(self.m_selfData.m_tankLevel, 6);
    assert.ok(self.m_skillVec.length > 0, "selected demo tank should include battle skill slots");

    gate.sendProtocol("SkillMessage.RequestAutoBullet", { m_sceneId: start.m_nSceneId, m_startX: self.m_selfData.m_x, m_startY: self.m_selfData.m_y, m_destX: self.m_selfData.m_x + 200, m_destY: self.m_selfData.m_y });
    const fire = decodeProtocolFields(await gate.waitForClass("SceneMessage.SyncSceneData"));
    assert.equal(fire.m_fireVec.length, 1);
    for (let i = 0; i < 11; i++) gate.sendProtocol("TankMessage.RequestUseSkill", {});
    await gate.waitForClass("SceneMessage.NotifyBattleEnd", 7000);

    for (const mode of [2, 4, 100]) {
      gate.sendProtocol("RoomMessage.RequestJoinRoom", { m_nRoomId: 0, m_bType: mode, m_bMode: 0, m_mapId: 0 });
      const modePick = decodeProtocolFields(await gate.waitForClass("RoomMessage.NotifyPairSceneStart"));
      assert.equal(modePick.m_type, mode);
      gate.sendProtocol("RoomMessage.RequestStopMatch", {});
      await gate.waitForClass("RoomMessage.NotifyStopMatch");
    }
    gate.sendProtocol("RoomMessage.RequestStartMatch", { m_bType: 9 });
    const ladderPick = decodeProtocolFields(await gate.waitForClass("RoomMessage.NotifyPairSceneStart"));
    assert.equal(ladderPick.m_type, 9);
    gate.sendProtocol("RoomMessage.RequestStopMatch", {});
    await gate.waitForClass("RoomMessage.NotifyStopMatch");

    gate.sendProtocol("RoomMessage.RequestCreateRoom", { m_bType: 4, m_mapId: 201 });
    const room = decodeProtocolFields(await gate.waitForClass("RoomMessage.EnterRoomOk"));
    assert.ok(room.m_nRoomId > 0);
    gate.sendProtocol("RoomMessage.RequestRoomOp", { m_roomOp: 2 });
    assert.equal(decodeProtocolFields(await gate.waitForClass("RoomMessage.NotifyRoomOp")).m_roomOp, 2);
    gate.sendProtocol("RoomMessage.RequestRoomOp", { m_roomOp: 24 });
    const roomBattlePick = decodeProtocolFields(await gate.waitForClass("RoomMessage.NotifyPairSceneStart"));
    assert.equal(roomBattlePick.m_nMapId, 201);
    gate.sendProtocol("RoomMessage.RequestStopMatch", {});
    await gate.waitForClass("RoomMessage.NotifyStopMatch");

    profileFile = JSON.parse(fs.readFileSync(profilePath, "utf8"));
    savedProfile = profileFile.profiles.demo1;
    assert.ok(savedProfile.game.pveRecords["201"].pass > 0);
    assert.equal(savedProfile.tanks.filter(tank => (tank.extFlag & 2) !== 0)[0].uuid, chosenTank.m_tankUuid);
    assert.ok(savedProfile.game.currency.silver >= silverAfterSign);

    for (const probe of probes) probe.close(); probes.length = 0;
    await stopServer();
    savedProfile.game.events.signIn.days = [1, 2, 3, 4, 5];
    savedProfile.game.events.signIn.count = 5;
    savedProfile.game.events.signIn.stage = 0;
    savedProfile.game.events.signIn.claimed = true;
    fs.writeFileSync(profilePath, `${JSON.stringify(profileFile, null, 2)}\n`);

    await startServer();
    const persistedLogin = await (await postJson(`${baseUrl}/api/auth`, { username: "demo1", password: "DemoPass!23" })).json();
    assert.equal(persistedLogin.ok, true, "account should survive server restart");
    const loginAgain = await WebSocketProbe.connect(serverPort, "login"); probes.push(loginAgain);
    loginAgain.sendProtocol("AuthMessage.RequestAuthLogin", { m_name: "demo1", m_passwd: persistedLogin.authToken });
    const reauth = decodeProtocolFields(await loginAgain.waitForClass("AuthMessage.LoginOk"));
    const gateAgain = await WebSocketProbe.connect(serverPort, "gate"); probes.push(gateAgain);
    gateAgain.sendProtocol("AuthMessage.RequestServerLogin", { m_session: reauth.m_sessionkey, m_nAcctId: reauth.m_nAcctId });
    await gateAgain.waitForClass("CharMessage.NotifyCharList");
    gateAgain.sendProtocol("WorldMessage.WorldEnterMessage", { m_char_uuid: `local-${reauth.m_nAcctId}` });
    await gateAgain.waitForClass("WorldMessage.WorldEnterConfirm");
    gateAgain.sendProtocol("CharMessage.RequestSignInStageAward", { m_nStage: 5 });
    const stageCurrency = decodeProtocolFields(await gateAgain.waitForClass("CurrencyMessage.CharCurrencyAction"));
    assert.ok(stageCurrency.m_currency.m_iSilver >= savedProfile.game.currency.silver + 10000, "five-day milestone should grant its configured silver reward");
    const stageFile = JSON.parse(fs.readFileSync(profilePath, "utf8"));
    assert.equal(stageFile.profiles.demo1.game.events.signIn.stage, 5);
  } finally {
    for (const probe of probes) probe.close();
    await stopServer();
    if (dataDir && fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
