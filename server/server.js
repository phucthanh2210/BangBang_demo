"use strict";

// Local-only demo bridge for the decompiled BangBang client.
// It deliberately accepts throwaway credentials; progress is persisted locally,
// while short-lived auth tokens and sessions remain in memory.
// Do not expose this server to a network or use a real account password.

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const HOST = process.env.BANGBANG_HOST || "127.0.0.1";
const PORT = Number(process.env.BANGBANG_PORT || 8080);
const PVE_CLEAR_MS = Number.isFinite(Number(process.env.BANGBANG_PVE_CLEAR_MS))
  ? Math.max(1000, Math.min(600000, Number(process.env.BANGBANG_PVE_CLEAR_MS) || 90000)) : 90000;
const PUBLIC_ROOT = path.resolve(__dirname, "public");
const PROJECT_ROOT = path.resolve(__dirname, "../client_godot");
const DATA_DIR = path.resolve(process.env.BANGBANG_DATA_DIR || path.join(__dirname, "data"));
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

// Message IDs and classes must come from the same generated battle protocol set.
// It contains the complete common schema plus battle-only packet classes.
const schema = loadGdDictionary(path.join(PROJECT_ROOT, "net/battle_protocol/protocol_schema.gd"), "CLASSES");
const garageData = JSON.parse(fs.readFileSync(path.join(PUBLIC_ROOT, "godot/a/l/garage.json"), "utf8"));
const helperData = JSON.parse(fs.readFileSync(path.join(PUBLIC_ROOT, "godot/a/l/helper.json"), "utf8"));
const bagData = JSON.parse(fs.readFileSync(path.join(PUBLIC_ROOT, "godot/a/l/bag.json"), "utf8"));
const questData = JSON.parse(fs.readFileSync(path.join(PUBLIC_ROOT, "godot/a/l/quest.json"), "utf8"));
const pveAtlas = fs.readFileSync(path.join(PROJECT_ROOT, "ui/pve_hall_atlas.gd"), "utf8");
const pveCitiesMatch = pveAtlas.match(/^const CITIES\s*=\s*(\{.*\})\s*$/m);
if (!pveCitiesMatch) throw new Error("Cannot read PVE city catalog from pve_hall_atlas.gd");
const pveCities = JSON.parse(pveCitiesMatch[1].replace(/,\s*([}\]])/g, "$1"));
const pveMapsMatch = pveAtlas.match(/^const MAPS\s*=\s*(\{.*\})\s*$/m);
if (!pveMapsMatch) throw new Error("Cannot read PVE map catalog from pve_hall_atlas.gd");
const pveMaps = JSON.parse(pveMapsMatch[1].replace(/,\s*([}\]])/g, "$1"));
const mapInfo = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "assets/i18n/maps.json"), "utf8"));
const questCatalog = Object.entries(questData.quests || {}).filter(([, row]) => Array.isArray(row) && Number(row[15]) === 1);
const DEMO_HELPER_ID = Object.entries(helperData.tpl || {})
  .filter(([, row]) => Array.isArray(row) && Number.isInteger(Number(row[2])))
  .sort((a, b) => Number(b[1][2]) - Number(a[1][2]))[0];
if (!DEMO_HELPER_ID) throw new Error("No helper templates found in helper.json");
const DEMO_HELPER_LEVEL = Number(DEMO_HELPER_ID[1][2]);
const DEMO_TANK_IDS = Object.keys(garageData.tanks || {}).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
// The active battle client uses the battle_protocol ID/schema pair. Keep the
// local server on that same pair so battle-only classes are decoded as well.
const idsSource = fs.readFileSync(path.join(PROJECT_ROOT, "net/battle_protocol/message_ids.gd"), "utf8");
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
  if (!className) return { id, className: "", fields: {}, body: data.subarray(8) };
  const cursor = { offset: 8 };
  return { id, className: className.replace("sixcube.protocol.", ""), fields: decodeClass(className, data, cursor), body: data.subarray(8) };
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
  let source;
  try {
    source = fs.readFileSync(PROFILE_FILE, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return new Map();
    throw new Error(`Cannot safely read demo profiles at ${PROFILE_FILE}: ${error.message}`);
  }
  let parsed;
  try { parsed = JSON.parse(source); }
  catch (error) { throw new Error(`Demo profile data is not valid JSON at ${PROFILE_FILE}: ${error.message}`); }
  if (parsed?.version !== 1 || !parsed.profiles || typeof parsed.profiles !== "object" || Array.isArray(parsed.profiles)) {
    throw new Error(`Demo profile data has an unsupported format at ${PROFILE_FILE}; refusing to start to protect saved progress.`);
  }
  const rows = Object.entries(parsed.profiles);
  if (rows.some(([key, value]) => !/^[a-z0-9_.-]{1,48}$/.test(key) || !value || typeof value !== "object" || Array.isArray(value))) {
    throw new Error(`Demo profile data contains an invalid account record at ${PROFILE_FILE}; refusing to start to protect saved progress.`);
  }
  return new Map(rows);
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
  const hasFullRoster = Array.isArray(profile.tanks) && profile.tanks.length === DEMO_TANK_IDS.length
    && profile.tanks.every((tank, index) => Number(tank.templateId) === DEMO_TANK_IDS[index] && Number(tank.level) === 6);
  if (!hasFullRoster) {
    profile.tanks = DEMO_TANK_IDS.map((templateId, index) => ({
      uuid: `demo1-tank-${templateId}`, templateId, level: 6, exp: 0, container: 0, slot: index,
      extFlag: index === 0 ? 2 : 0,
    }));
    changed = true;
  } else {
    const mains = profile.tanks.filter(tank => (Number(tank.extFlag || 0) & 2) !== 0);
    if (mains.length !== 1) {
      for (let index = 0; index < profile.tanks.length; index++) profile.tanks[index].extFlag = index === 0 ? 2 : 0;
      changed = true;
    }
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

function ensureStarterTank(profile) {
  let changed = false;
  if (!Array.isArray(profile.tanks) || profile.tanks.length === 0) {
    profile.tanks = [{ uuid: `starter-${profile.accountId}`, templateId: 10000001, level: 1, exp: 0, container: 0, slot: 0, extFlag: 2 }];
    changed = true;
  }
  if (!Array.isArray(profile.items)) profile.items = [];
  if (!profile.items.some(item => Number(item.container) === 5)) {
    const helperId = Number(Object.keys(helperData.tpl || {})[0] || DEMO_HELPER_ID[0] || 0);
    if (helperId > 0) {
      profile.items.push({ uuid: `starter-helper-${profile.accountId}`, templateId: helperId, level: 1,
        upLevel: 0, exp: 0, rank: 0, upCost: 0, rankCost: 0, container: 5, slot: 0 });
      changed = true;
    }
  }
  return changed;
}

function tankPacket(tank) {
  return {
    m_tankUuid: tank.uuid, m_tpltId: tank.templateId, m_level: tank.level, m_nExp: tank.exp,
    m_contType: tank.container, m_extFlag: Number(tank.extFlag || 0), m_externalId: Number(tank.externalId || 0),
    m_haloId: Number(tank.haloId || 0), m_skinFrameType: Number(tank.skinFrameType || 0),
  };
}

function itemPacket(item) {
  return {
    m_itemUuid: item.uuid, m_templateId: item.templateId, m_count: Number(item.count || 1), m_level: item.level,
    m_upLevel: item.upLevel, m_exp: item.exp, m_rank: item.rank, m_upCost: item.upCost,
    m_rankCost: item.rankCost, m_slotNo: item.slot,
  };
}

function characterBrief(profile, account) {
  const tank = (profile.tanks || []).find(row => Number(row.extFlag || 0) === 2) || (profile.tanks || [])[0] || { templateId: 10000001, level: 1 };
  const helperUuid = String(profile.game?.battleHelperUuid || "");
  const helper = (profile.items || []).find(row => Number(row.container) === 5 && (!helperUuid || row.uuid === helperUuid))
    || (profile.items || []).find(row => Number(row.container) === 5) || {};
  const brief = defaultClass("sixcube.protocol.BulkDataType.CHAR_BRIEF");
  Object.assign(brief.charData, {
    nAcctId: account, szCharUuid: profile.character.uuid, szName: profile.character.name,
    bLevel: profile.character.level, bSex: profile.character.sex, nVipLevel: 0,
  });
  Object.assign(brief.otherData, {
    tankId: Number(tank.templateId), tankLevel: Number(tank.level || 1), btItemId: Number(helper.templateId || 0),
    btLevel: Number(helper.level || 0), btRank: Number(helper.rank || 0),
    tankExternal: Number(tank.externalId || 0), haloId: Number(tank.haloId || 0),
    skinFrameType: Number(tank.skinFrameType || 0),
    commandSkill: Number(garageData.tanks[String(tank.templateId)]?.skills?.[0] || 0),
  });
  brief.bCamp = 1;
  return brief;
}

function battleSpawnPoint(mapId) {
  const file = path.join(PUBLIC_ROOT, "godot", "a", "m", String(mapId), "map.json");
  try {
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    const points = (document.chunks || []).filter(chunk => Number(chunk.tag) === 3)
      .flatMap(chunk => chunk.data?.points || []).filter(point => Number(point.iCamp) === 1);
    if (points.length) {
      const point = points[0];
      return { x: Number(point.iCenterX) || 0, y: Number(point.iCenterY) || 0 };
    }
    return { x: Math.floor(Number(document.header?.mapWidth || 1200) / 2), y: Math.floor(Number(document.header?.mapHeight || 900) / 2) };
  } catch (_error) {
    return { x: 600, y: 450 };
  }
}

function battleTankInfo(profile, account, mapId) {
  const selected = (profile.tanks || []).find(row => Number(row.extFlag || 0) === 2)
    || (profile.tanks || [])[0] || { templateId: 10000001, level: 1 };
  const spawn = battleSpawnPoint(mapId);
  const tankInfo = defaultClass("sixcube.protocol.TankMessage.TankInfo");
  Object.assign(tankInfo, {
    m_objId: account, m_acctOid: account,
    m_x: Math.max(-32768, Math.min(32767, spawn.x)), m_y: Math.max(-32768, Math.min(32767, spawn.y)),
    m_hp: 10000, m_maxHp: 10000, m_iStar: 1, m_iCamp: 1,
    m_name: String(profile.character?.name || profile.username || "Người chơi"),
    m_buffVec: [], m_lifeCount: 0, m_curBattleExp: 0, m_battleLevel: 1,
    m_tankLevel: Math.max(1, Math.min(255, Number(selected.level || 1))),
    m_mp: 1000, m_maxMp: 1000, m_shield: 0,
  });
  const skillIds = garageData.tanks[String(selected.templateId)]?.skills || [];
  const skillSlots = skillIds[3] > 0
    ? [[1, skillIds[0]], [2, skillIds[1]], [10, skillIds[3]], [13, skillIds[2]]]
    : [[1, skillIds[0]], [2, skillIds[1]], [3, skillIds[2]]];
  const skills = skillSlots.filter(([, id]) => Number(id) > 0)
    .map(([slot, skillId]) => ({ nPropsId: Number(skillId), bSlotno: Number(slot), iCount: -1,
      nEndTime: { lowpart: 0, hipart: 0 }, nCountCoolTime: { lowpart: 0, hipart: 0 } }));
  return { tankInfo, skills };
}

function ensureGameData(profile) {
  let changed = false;
  const game = profile.game && typeof profile.game === "object" ? profile.game : {};
  if (!profile.game) { profile.game = game; changed = true; }
  if (!game.quests || typeof game.quests !== "object") {
    const now = Math.floor(Date.now() / 1000);
    game.quests = Object.fromEntries(questCatalog.map(([id]) => [id, { state: 1, count: 0, acceptTime: now, beginTime: now, endTime: 0, changeTime: now }]));
    changed = true;
  }
  if (!game.pveCities || typeof game.pveCities !== "object") {
    game.pveCities = Object.fromEntries(Object.keys(pveCities).map(id => [id, { value: 255, evalEasy: 1, evalDiff: 1, diffPass: 1, resetTime: 0 }]));
    changed = true;
  }
  if (!game.currency || typeof game.currency !== "object") {
    game.currency = { cash: 0, golden: 0, silver: 100000, honor: 0, crystal: 0, presentPoint: 0 };
    changed = true;
  }
  if (!Array.isArray(game.inventory)) { game.inventory = []; changed = true; }
  if (!game.events || typeof game.events !== "object") {
    const now = Math.floor(Date.now() / 1000);
    game.events = { signIn: { year: new Date().getFullYear(), month: new Date().getMonth() + 1, day: new Date().getDate(), count: 0, stage: 0, days: [], claimed: false }, boss: { hp: 1000000, maxHp: 1000000, harm: 0, rank: 0, enterCd: 0, startedAt: now } };
    changed = true;
  }
  const today = new Date();
  if (!game.events.signIn || typeof game.events.signIn !== "object") {
    game.events.signIn = { year: today.getFullYear(), month: today.getMonth() + 1, day: today.getDate(), count: 0, stage: 0, days: [], claimed: false };
    changed = true;
  }
  if (!game.events.boss || typeof game.events.boss !== "object") {
    game.events.boss = { hp: 1000000, maxHp: 1000000, harm: 0, rank: 0, enterCd: 0, startedAt: Math.floor(Date.now() / 1000) };
    changed = true;
  }
  if (!Array.isArray(game.events.signIn.days) || game.events.signIn.year !== today.getFullYear() || game.events.signIn.month !== today.getMonth() + 1 || game.events.signIn.day !== today.getDate()) {
    const sign = game.events.signIn;
    const monthChanged = sign.year !== today.getFullYear() || sign.month !== today.getMonth() + 1;
    if (!Array.isArray(sign.days)) sign.days = [];
    if (monthChanged) { sign.days = []; sign.count = 0; sign.stage = 0; }
    Object.assign(sign, { year: today.getFullYear(), month: today.getMonth() + 1, day: today.getDate(), claimed: false });
    changed = true;
  }
  if (!Number.isInteger(game.onlineSince)) { game.onlineSince = Math.floor(Date.now() / 1000); changed = true; }
  return changed;
}

function questPacket(id, info) {
  return { m_nId: Number(id), m_nState: Number(info.state || 0), m_nCheckCount: Number(info.count || 0),
    m_nAcceptTime: Number(info.acceptTime || 0), m_nBeginTime: Number(info.beginTime || 0),
    m_nEndTime: Number(info.endTime || 0), m_nChangeTime: Number(info.changeTime || 0) };
}

function sendQuestList(send, profile) {
  send("QuestMessage.NotifyQuestList", { m_questVec: Object.entries(profile.game.quests).map(([id, info]) => questPacket(id, info)), m_type: 1 });
}

function sendRawPacket(socket, id, body) {
  const frame = Buffer.alloc(8 + body.length);
  frame.writeUInt16LE(frame.length, 0); frame.writeUInt16LE(id, 2); frame.writeUInt32LE(0, 4); body.copy(frame, 8);
  sendWsFrame(socket, 2, frame);
}

function sendRawU32(socket, id, values) {
  const body = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => body.writeUInt32LE(Number(value) >>> 0, index * 4));
  sendRawPacket(socket, id, body);
}

function sendSignIn(socket, profile) {
  const info = profile.game.events.signIn;
  // The client's sign-in panel checks bit N for calendar day N (bit 0 unused).
  const flags = (info.days || []).reduce((bits, day) => bits | (1 << Number(day)), 0);
  sendRawU32(socket, 1400, [flags, 0, info.year, info.month, info.day, info.count, info.stage]);
}

function sendCurrency(send, profile) {
  const c = profile.game.currency;
  send("CurrencyMessage.CharCurrencyAction", { m_flow: 1, m_reason: 0, m_currency: {
    m_iCash: c.cash, m_iGolden: c.golden, m_iSilver: c.silver, m_iHonor: c.honor, m_icrystal: c.crystal, m_iPresentPoint: c.presentPoint,
  } });
}

function updateOnlineQuest(send, profileKey, profile) {
  const info = profile.game.quests["1001"];
  if (!info || Number(info.state) === 4) return;
  const now = Math.floor(Date.now() / 1000);
  const count = Math.min(20, Math.floor(Math.max(0, now - profile.game.onlineSince) / 60));
  if (count === Number(info.count || 0) && (count < 20 || Number(info.state) === 3)) return;
  info.count = count; info.state = count >= 20 ? 3 : 1; info.changeTime = now;
  saveProfile(profileKey, profile);
  send("QuestMessage.NotifyQuestInfo", { m_questInfo: questPacket(1001, info) });
}

function advanceQuestProgress(profile, checkType, amount) {
  let changed = false;
  const now = Math.floor(Date.now() / 1000);
  for (const [id, row] of questCatalog) {
    if (Number(row[12]) !== checkType) continue;
    const info = profile.game.quests[id];
    if (!info || Number(info.state) === 4) continue;
    const count = Math.min(Number(row[4] || 0), Number(info.count || 0) + amount);
    const state = count >= Number(row[4] || 0) ? 3 : 1;
    if (count !== Number(info.count || 0) || state !== Number(info.state || 0)) {
      info.count = count; info.state = state; info.changeTime = now; changed = true;
    }
  }
  return changed;
}

function tokenFor(profileKey) {
  const now = Date.now();
  for (const [token, item] of tokens) if (item.expiresAt <= now) tokens.delete(token);
  for (const [key, item] of sessions) if (item.expiresAt <= now) sessions.delete(key);
  const token = crypto.randomBytes(24).toString("base64url");
  tokens.set(token, { profileKey, expiresAt: now + 5 * 60 * 1000 });
  return token;
}

function json(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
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

function xmlEscape(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;").replace(/'/g, "&apos;");
}
function xml(res, value) {
  const body = Buffer.from(value, "utf8");
  res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
  res.end(body);
}
function activityXml() {
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const rows = [
    { nId: 8001, nType: 3, szName: "Kẻ hủy diệt", szDesc: "Boss demo: xem thông tin và tham gia thử nghiệm.", szTimeDesc: "Mở cả ngày", szStartTime: `${date} 00:00:00`, nLevel: 1, szDropItems: "2000001", isHide: 0 },
    { nId: 8002, nType: 28, szName: "Thử thách phụ bản", szDesc: "Nhiệm vụ phụ bản luyện tập.", szTimeDesc: "Mở cả ngày", szStartTime: `${date} 00:00:00`, nLevel: 1, szDropItems: "2000001", isHide: 0 },
    { nId: 8003, nType: 32, szName: "Sự kiện đăng nhập", szDesc: "Nhận bạc demo khi đăng nhập mỗi ngày.", szTimeDesc: "Mở cả ngày", szStartTime: `${date} 00:00:00`, nLevel: 1, szDropItems: "2000001", isHide: 0 },
  ];
  return `<?xml version="1.0" encoding="utf-8"?><table>${rows.map(row => `<entry ${Object.entries(row).map(([key, value]) => `${key}="${xmlEscape(value)}"`).join(" ")}/>`).join("")}</table>`;
}
function shopProducts(category) {
  const rows = [];
  if (category === 2) {
    for (const id of Object.keys(garageData.tanks || {}).slice(0, 24)) rows.push({ type: 2, templateId: Number(id) });
  } else {
    for (const [id, item] of Object.entries(bagData.items || {})) {
      if (rows.length >= 36) break;
      if (Number(item?.[5]) === 4 || Number(item?.[4]) === 46) continue;
      const type = category === 5 ? 5 : category === 7 ? 6 : category === 3 || category === 9 ? 3 : 4;
      rows.push({ type, templateId: Number(id) });
    }
  }
  return rows.length ? rows : [{ type: 4, templateId: 2000001 }];
}
function shopCatalogXml(category) {
  const rows = shopProducts(category).map((product, index) => {
    const id = 700000 + category * 1000 + index + 1;
    return `<row goods_id="${id}" goods_type="${product.type}" template_oid="${product.templateId}" limit_level="1" vip_level="0" count_1="1" count_2="1" count_3="1" coin_type="3" coin_type2="0" price1="500" price2="500" price3="500" price2_1="0" price2_2="0" price2_3="0" agio_price1="0" agio_price2="0" agio_price3="0" agio_price2_1="0" agio_price2_2="0" agio_price2_3="0" is_agio="0" is_hot="0" is_new="1" is_limit_count="0" is_limit_time="0" char_limit_count="0" can_use_gift="0"/>`;
  });
  return `<?xml version="1.0" encoding="utf-8"?><table>${rows.join("")}</table>`;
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

function isAllowedLocalOrigin(value) {
  if (!value) return true;
  try {
    const origin = new URL(value);
    const localHost = ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
    const actualPort = Number(origin.port || 80);
    return localHost && origin.protocol === "http:" && actualPort === PORT;
  } catch (_error) {
    return false;
  }
}

function captchaId() {
  const now = Date.now();
  for (const [id, item] of captchas) if (item.expiresAt <= now) captchas.delete(id);
  const id = crypto.randomBytes(16).toString("hex");
  captchas.set(id, { answer: "1234", expiresAt: now + 10 * 60 * 1000 });
  return id;
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (!isAllowedLocalOrigin(origin)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    return res.end("Forbidden origin");
  }
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
  if (req.method === "OPTIONS") { res.writeHead(204, { "Access-Control-Allow-Headers": "Content-Type, X-Client-Instance", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" }); return res.end(); }
  if (req.method === "GET" && url.pathname === "/") return json(res, 200, { ok: true, mode: "local-demo", message: "BangBang local demo server is running", health: "/health" });
  if (url.pathname === "/health") return json(res, 200, { ok: true, mode: "local-demo" });
  if (req.method === "GET" && url.pathname === "/goodsshopquery.php") return xml(res, shopCatalogXml(Math.max(1, Math.min(9, Number(url.searchParams.get("gt") || 1)))));
  if (req.method === "GET" && url.pathname === "/xml/ActivityTemplate_table.xml") return xml(res, activityXml());
  if (req.method === "GET" && url.pathname === "/xml/ItemConvertTemplate_table.xml") {
    const rows = [2000001, 2000002, 2000003, 2000004].map((itemId, index) => `<entry nId="${8100 + index}" nType="4" nNewItemId="${itemId}" nNewItemCount="1" nItemId1="0" iCount1="0" nItemId2="0" iCount2="0" nItemId3="0" iCount3="0" nItemId4="0" iCount4="0" nItemId5="0" iCount5="0" nCoinType="0" iPrice="0" nConvertMax="10" nHeft="${4 - index}" szBegin="" szEnd=""/>`);
    return xml(res, `<?xml version="1.0" encoding="utf-8"?><table>${rows.join("")}</table>`);
  }
  if (req.method === "GET" && url.pathname === "/awardquery.php") return xml(res, `<?xml version="1.0" encoding="utf-8"?><table><row op_act_id="900001" op_act_name="Mã quà tân thủ" op_act_desc="Mã dùng thử: BANGBANG hoặc DEMO2026. Mỗi tài khoản nhận một lần." op_act_type="2" op_act_time_end="0" op_act_plat=""/></table>`);
  if (req.method === "GET" && url.pathname === "/getuseraward.php") {
    const account = Number(url.searchParams.get("account_id") || 0);
    const profile = [...profiles.values()].find(item => Number(item.accountId) === account);
    const claimed = profile?.game?.redeemedCodes?.length ? "900001" : "";
    return json(res, 200, { ok: "", ok_code: claimed, complete: "", hide: "" });
  }
  if (req.method === "GET" && url.pathname === "/cMysticBallRank.php") return json(res, 200, { datas: [] });
  if (req.method === "GET" && url.pathname === "/cLeagueList.php") {
    const now = Math.floor(Date.now() / 1000);
    return json(res, 200, [{ nSessionId: 88001, nEnrollcoin: 0, nLevelmin: 1, nGlorymin: 0, nMembermin: 1, nCreatemin: 0, nPlacemin: 0, nEnrollstart: now - 3600, nEnrollclose: now + 86400, nLaunch: now + 90000, nCanenroll: 1, nNumber: 0, szMatchName: "Giải đấu luyện tập", nState: 1 }]);
  }
  if (req.method === "GET" && url.pathname === "/cLeagueInfo.php") return json(res, 200, { nCurRound: 0, nMatchVsNum: 1, szRule: "Giải đấu luyện tập trên máy chủ demo.", allPhases: [{ nPhaseId: 1, szPhaseName: "Vòng luyện tập", nZonesInitial: 1, allRounds: [{ nRoundId: 1, szRoundName: "Vòng duy nhất", nHeldTime: 0 }] }], allPrizes: [] });
  if (req.method === "GET" && url.pathname === "/cLeagueCheckEnroll.php") return json(res, 200, { type: Number(url.searchParams.get("type") || 0), tag: 0 });
  if (req.method === "GET" && url.pathname === "/cLeagueAwardForPlayer.php") return json(res, 200, []);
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
  let relative;
  try { relative = decodeURIComponent(url.pathname).replace(/^\/+/, ""); }
  catch (_error) { return json(res, 400, { ok: false, error: "Invalid asset path." }); }
  const target = path.resolve(PUBLIC_ROOT, relative || "index.html");
  if (!target.startsWith(PUBLIC_ROOT + path.sep)) return json(res, 403, { ok: false });
  fs.stat(target, (error, stat) => {
    if (error || !stat.isFile()) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": mimeType(target), "Content-Length": stat.size, "Cache-Control": "public, max-age=3600" });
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
  const route = new URL(req.url, "http://localhost").pathname;
  const validKey = typeof key === "string" && Buffer.from(key, "base64").length === 16;
  const validUpgrade = String(req.headers.upgrade || "").toLowerCase() === "websocket"
    && String(req.headers["sec-websocket-version"] || "") === "13"
    && String(req.headers.connection || "").toLowerCase().split(/\s*,\s*/).includes("upgrade");
  if (!validKey || !validUpgrade || !["/ws/login", "/ws/gate", "/ws/comm"].includes(route)) {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  if (!isAllowedLocalOrigin(req.headers.origin)) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
  const role = new URL(req.url, "http://localhost").pathname.split("/").pop();
  let buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
  let username = ""; let profileKey = ""; let sessionKey = 0; let account = 0;
  let currentRoom = null; let activeBattle = null; let pendingBattle = null;

  function send(shortName, fields) { sendWsFrame(socket, 2, encodeMessage(shortName, fields)); }
  function sendVersion() { sendWsFrame(socket, 2, encodeVersionReply()); }
  function enterPveRoom(mapId, roomType = 4) {
    const profile = profiles.get(profileKey);
    if (!profile || !pveMaps[String(mapId)]) return false;
    ensureGameData(profile);
    const brief = characterBrief(profile, account);
    currentRoom = { id: (crypto.randomBytes(4).readUInt32LE(0) & 0x7fffffff) || 1, mapId, roomType, brief };
    const roomConfig = defaultClass("sixcube.protocol.RoomMessage.ROOM_CONFIG");
    roomConfig.m_nMapId = mapId;
    send("RoomMessage.EnterRoomOk", {
      m_nRoomId: currentRoom.id, m_nCreateId: account, m_nMax: 6, m_nMin: 1, m_nObNum: 0,
      m_nPassword: 0, m_szName: "Phụ bản luyện tập", m_state: 1, m_bType: roomType, m_mode: 0,
      roomConfig, charVec: [{ bReady: 0, bBattle: 0, charBrief: brief }], observerVec: [],
    });
    return true;
  }
  function beginPve(mapId, roomType = 4) {
    const profile = profiles.get(profileKey);
    const map = pveMaps[String(mapId)];
    const worldBoss = mapId === 40002;
    const battleRoom = [1, 2, 3, 4, 6, 8, 9, 11, 12, 13, 100].includes(Number(roomType));
    if (!profile || (!map && !worldBoss && !(battleRoom && mapInfo[String(mapId)]))) return false;
    ensureGameData(profile);
    const sceneId = crypto.randomBytes(4).readUInt32LE(0) || 1;
    const brief = characterBrief(profile, account);
    activeBattle = { mapId, sceneId, roomType, startedAt: Date.now(), finished: false, actions: 0, worldBoss };
    send("RoomMessage.NotifyStartGame", { m_nSceneId: sceneId, m_nMapId: mapId, m_type: roomType, m_charData: [brief], m_backData: [], m_bEnterType: 0 });
    const spawn = battleTankInfo(profile, account, mapId);
    send("TankMessage.NotifySelfData", {
      m_selfData: spawn.tankInfo, m_fireRate: 600, m_speed: 220, m_skillVec: spawn.skills,
      m_itemVec: [], m_nKillCount: 0, m_nDeadCount: 0, m_nAssistCount: 0,
    });
    setTimeout(() => {
      if (activeBattle?.sceneId === sceneId && !activeBattle.finished) send("SceneMessage.NotifyBattleEnter", { m_nStartTime: Math.floor(Date.now() / 1000), m_bOverTime: 0 });
    }, 800);
    // A scripted local encounter ensures the client can reach its existing PvE result UI.
    setTimeout(() => finishPve(sceneId), PVE_CLEAR_MS);
    return true;
  }
  function startTankSelection(mapId, roomType = 4) {
    const profile = profiles.get(profileKey);
    if (!profile) return false;
    if (pendingBattle) return false;
    ensureGameData(profile);
    if (ensureStarterTank(profile)) saveProfile(profileKey, profile);
    const sceneId = crypto.randomBytes(4).readUInt32LE(0) || 1;
    pendingBattle = { mapId, roomType, sceneId };
    const brief = characterBrief(profile, account);
    send("RoomMessage.NotifyPairSceneStart", {
      m_nSceneId: sceneId, m_nMapId: mapId, m_type: roomType, m_charData: [brief],
      m_lockCharIdVec: [], m_nTime: Math.floor(Date.now() / 1000) + 45,
    });
    setTimeout(() => {
      if (pendingBattle?.sceneId === sceneId) {
        pendingBattle = null;
        send("RoomMessage.NotifyStopMatch", {});
      }
    }, 60000);
    return true;
  }
  function selectBattleTank(body) {
    if (!pendingBattle || body.length < 13 || body.readUInt32LE(0) !== pendingBattle.sceneId) return;
    const profile = profiles.get(profileKey);
    if (!profile) return;
    const templateId = body.readUInt32LE(4);
    const container = body.readUInt32LE(8);
    const tank = (profile.tanks || []).find(row => Number(row.templateId) === templateId && Number(row.container || 0) === container);
    if (!tank) return;
    for (const row of profile.tanks) row.extFlag = row === tank ? 2 : 0;
    saveProfile(profileKey, profile);
    const brief = characterBrief(profile, account);
    send("SceneMessage.NotifyTankSelected", {
      m_nCharOid: account, m_nTankId: templateId, m_nTankCont: container,
      m_nTankExt: Number(tank.externalId || 0), m_nSkinFrameType: 0,
      m_nCommandSkill: Number((garageData.tanks[String(templateId)]?.skills || [])[0] || 0),
    });
    send("TankMessage.NotifyTankList", { m_tankVec: (profile.tanks || []).map(tankPacket), m_notifyType: 1, m_contType: 0 });
    pendingBattle.tank = templateId;
    pendingBattle.container = container;
    pendingBattle.brief = brief;
  }
  function lockBattleTank(body) {
    if (!pendingBattle || body.length < 4 || body.readUInt32LE(0) !== pendingBattle.sceneId || !pendingBattle.tank) return;
    const chosen = pendingBattle;
    send("SceneMessage.NotifyTankLocked", { m_nCharOid: account, m_nTankId: chosen.tank, m_nTankCont: chosen.container });
    pendingBattle = null;
    beginPve(chosen.mapId, chosen.roomType);
  }
  function finishPve(sceneId) {
    const battle = activeBattle;
    const profile = profiles.get(profileKey);
    if (!battle || battle.sceneId !== sceneId || battle.finished || !profile) return;
    battle.finished = true;
    ensureGameData(profile);
    const now = Math.floor(Date.now() / 1000);
    if (battle.worldBoss) {
      const boss = profile.game.events.boss;
      const harm = Math.max(1000, battle.actions * 5000);
      boss.hp = Math.max(1, Number(boss.hp || boss.maxHp) - harm);
      boss.harm = Number(boss.harm || 0) + harm;
      boss.enterCd = now + 20;
      profile.game.currency.silver += 500;
      saveProfile(profileKey, profile);
      send("ActivityMessage.ActivityNotifyBossData", { m_nActId: 8, m_iBossHp: boss.hp, m_iBossMaxHp: boss.maxHp, m_iHarm: boss.harm, m_nRank: boss.rank, m_nEnterCD: boss.enterCd, m_rankVec: [] });
      sendCurrency(send, profile);
      send("SceneMessage.NotifyExitBattle", { m_nErrId: 0, m_nSceneId: battle.sceneId, m_nCharId: account, m_exitType: 0, m_isLook: 0 });
      activeBattle = null;
      return;
    }
    const cityEntry = Object.entries(pveCities).find(([, row]) => Number(row[1]) === battle.mapId || Number(row[2]) === battle.mapId);
    if (cityEntry) {
      const city = profile.game.pveCities[cityEntry[0]] ||= { value: 0, evalEasy: 0, evalDiff: 0, diffPass: 0, resetTime: 0 };
      city.value = Number(city.value || 0) | 1;
      city.evalEasy = 1;
      city.diffPass = Math.max(1, Number(city.diffPass || 0));
    }
    const catalog = pveMaps[String(battle.mapId)] || [];
    const rewardId = Array.isArray(catalog[7]) ? Number(catalog[7][0] || 0) : 0;
    const rewardItems = rewardId > 0 ? [{ uuid: `pve-${battle.sceneId}-${rewardId}`, templateId: rewardId, count: 1, container: 2, slot: profile.game.inventory.length }] : [];
    profile.game.inventory.push(...rewardItems);
    profile.game.currency.silver += 1000;
    profile.character.exp = Number(profile.character.exp || 0) + 100;
    profile.game.pveRecords ||= {};
    profile.game.pveRecords[String(battle.mapId)] = { pass: now, use: 1 };
    const questChanged = advanceQuestProgress(profile, 74, 1);
    saveProfile(profileKey, profile);
    const tank = (profile.tanks || []).find(row => Number(row.extFlag || 0) === 2) || (profile.tanks || [])[0] || { templateId: 10000001 };
    const settle = defaultClass("sixcube.protocol.BulkDataType.TankSettleInfo");
    settle.m_charOid = account; settle.m_tankTpltId = Number(tank.templateId); settle.m_iStatData = Array(11).fill(0);
    settle.m_iStatData[1] = 1; settle.m_iStatData[6] = 1000; settle.m_iStatData[10] = 100;
    settle.m_isWin = 1; settle.m_camp = 1;
    settle.m_expVec = [{ m_type: 0, m_value: 100 }];
    settle.m_coinVec = [{ m_type: 0, m_value: 1000 }];
    settle.m_evalPve = { m_iTotalEval: 3, m_iHarmEval: 3, m_iDeadEval: 3, m_iTimeEval: 3, m_iBoosterEval: 0 };
    send("ItemMessage.NotifySettleAward", { m_opType: 14, m_info: {
      m_cash: 0, m_gift: 0, m_golden: 1000, m_glory: 0,
      m_settleItemVec: rewardId > 0 ? [{ m_nType: 0, m_itemVec: [{ m_itemId: rewardId, m_count: 1 }] }] : [],
      m_tankVec: [], m_exp: 100, m_fizz: 0,
    }, m_isShow: 1, m_nExtInfo: 0 });
    send("SceneMessage.NotifyBattleEnd", {
      m_nSceneId: battle.sceneId, m_nMapId: battle.mapId, m_battleTime: Math.max(1, Math.floor((Date.now() - battle.startedAt) / 1000)),
      m_roomType: battle.roomType, m_winCamp: 1, m_winType: 1, m_rebLifeCount: 0, m_buleLifeCount: 0,
      m_tankVec: [settle], m_escapeVec: [], m_svrExpRate: 1, m_tokengoldRate: 1, m_bpvpActOpen: 0,
      m_nItemDropRate: 1, m_nKiller: account, m_nAssister: 0, m_nKDA: 0, m_nDestroyer: 0,
      m_nVictoryMvp: account, m_nDefeatMvp: 0, m_sceneUuid: `local-${battle.sceneId}`,
    });
    sendCurrency(send, profile);
    send("CharMessage.NotifyCharExp", { m_nExp: profile.character.exp, m_iAddExp: 100, m_type: 0 });
    send("ItemMessage.NotifyItemList", { m_contType: 2, m_itemVec: profile.game.inventory.map(itemPacket), m_notifyType: 1 });
    if (cityEntry) send("ChapterMessage.UpdateCityInfo", { m_infoVec: [{ m_cityId: Number(cityEntry[0]), m_value: profile.game.pveCities[cityEntry[0]].value, m_bEvalEasy: 1, m_bEvalDiff: 0, m_nDiffPass: 1, m_nResetTime: 0 }] });
    if (questChanged) sendQuestList(send, profile);
  }
  function recordBattleAction() {
    if (!activeBattle || activeBattle.finished) return;
    activeBattle.actions++;
    if (activeBattle.actions >= 12) finishPve(activeBattle.sceneId);
  }
  function handlePacket(payload) {
    let packet;
    try { packet = parseProtocolFrame(payload); } catch (error) { console.warn(`[ws:${role}] bad packet: ${error.message}`); return; }
    if (packet.id === 215) { selectBattleTank(packet.body); return; }
    if (packet.id === 614) { lockBattleTank(packet.body); return; }
    if (packet.id === 166) {
      const profile = profiles.get(profileKey);
      const body = packet.body;
      if (profile && body.length >= 2) {
        const length = body.readUInt16LE(0);
        const uuid = body.toString("utf8", 2, 2 + length);
        const helper = (profile.items || []).find(row => row.uuid === uuid && Number(row.container) === 5);
        if (helper) {
          ensureGameData(profile);
          profile.game.battleHelperUuid = uuid;
          saveProfile(profileKey, profile);
          sendRawPacket(socket, 1056, encodeScalar("utf8", uuid));
        }
      }
      return;
    }
    switch (packet.className) {
      case "AuthMessage.RequestProtocolVersion": sendVersion(); break;
      case "AuthMessage.RequestAuthLogin": {
        const token = String(packet.fields.m_passwd || "");
        const credential = tokens.get(token);
        tokens.delete(token);
        profileKey = credential?.expiresAt > Date.now() ? credential.profileKey : "";
        const profile = profiles.get(profileKey);
        if (!profile || profile.username.toLowerCase() !== String(packet.fields.m_name || "").toLowerCase()) {
          send("AuthMessage.LoginFail", { m_reason: 1, m_uOpenTime: 0, m_errMsg: "Phiên demo không hợp lệ. Hãy đăng nhập lại." }); break;
        }
        username = profile.username; account = profile.accountId;
        do { sessionKey = crypto.randomBytes(4).readUInt32LE(0) || 1; } while (sessions.has(sessionKey));
        const expiresAt = Date.now() + 3600 * 1000;
        sessions.set(sessionKey, { username, profileKey, account, expiresAt });
        send("AuthMessage.LoginOk", { m_sessionkey: sessionKey, m_expire_time: Math.floor(expiresAt / 1000), m_has_char: 1, m_nAcctId: account });
        send("AuthMessage.RegionServerList", { m_regions: [{ region_id: 299001, region_name: "BangBang (local demo)", gate_realm: "127.0.0.1", gate_port: PORT, comm_realm: "127.0.0.1", comm_port: PORT, cur_load: 0, is_pvp: 0, open_time: 0 }] });
        break;
      }
      case "AuthMessage.RequestServerLogin": {
        const saved = sessions.get(Number(packet.fields.m_session));
        if (!saved || saved.expiresAt <= Date.now() || saved.account !== Number(packet.fields.m_nAcctId)) {
          if (saved?.expiresAt <= Date.now()) sessions.delete(Number(packet.fields.m_session));
          send("AuthMessage.CloseSessionConfirm", { m_reason: 1 }); break;
        }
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
          ensureGameData(profile);
          let loadoutChanged = ensureDemoLoadout(profile) | ensureStarterTank(profile);
          if (!profile.game.battleHelperUuid) {
            profile.game.battleHelperUuid = (profile.items || []).find(item => Number(item.container) === 5)?.uuid || "";
            loadoutChanged = 1;
          }
          profile.progress.worldEntries = Number(profile.progress?.worldEntries || 0) + 1;
          profile.progress.lastWorldAt = new Date().toISOString();
          saveProfile(profileKey, profile);
          send("WorldMessage.WorldEnterConfirm", { m_account_oid: account, m_game_token: sessionKey });
          if (loadoutChanged || profile.tanks?.length) {
            send("TankMessage.NotifyTankList", { m_tankVec: (profile.tanks || []).map(tankPacket), m_notifyType: 1, m_contType: 0 });
          }
          const basic = defaultClass("sixcube.protocol.BulkDataType.CHAR_BASIC");
          basic.account_oid = account; basic.sexes = profile.character.sex; basic.level = profile.character.level;
          basic.exp = profile.character.exp; basic.thew = 100; basic.name = profile.character.name; basic.charUuid = profile.character.uuid;
          send("CharMessage.NotifyCharData", { m_charData: basic, m_currency: {
            m_iCash: profile.game.currency.cash, m_iGolden: profile.game.currency.golden, m_iSilver: profile.game.currency.silver,
            m_iHonor: profile.game.currency.honor, m_icrystal: profile.game.currency.crystal, m_iPresentPoint: profile.game.currency.presentPoint,
          }, m_queryUrl: "", m_technoVec: [] });
          sendQuestList(send, profile);
          send("ActivityMessage.NotifyActInfoList", { m_actList: [8, 8001, 8002, 8003].map(id => ({ m_nActId: id, m_nStartTime: profile.game.events.boss.startedAt, m_nDurationTime: 86400, m_state: 1 })) });
          sendSignIn(socket, profile);
          send("ItemMessage.NotifyItemList", { m_contType: 0, m_itemVec: [], m_notifyType: 1 });
          send("ItemMessage.NotifyItemList", { m_contType: 2, m_itemVec: profile.game.inventory.map(itemPacket), m_notifyType: 1 });
          send("ItemMessage.NotifyItemList", { m_contType: 3, m_itemVec: [], m_notifyType: 1 });
          send("ItemMessage.NotifyItemList", { m_contType: 5, m_itemVec: (profile.items || []).filter(item => Number(item.container) === 5).map(itemPacket), m_notifyType: 1 });
          const battleHelper = String(profile.game.battleHelperUuid || (profile.items || []).find(item => Number(item.container) === 5)?.uuid || "");
          if (battleHelper) sendRawPacket(socket, 1056, encodeScalar("utf8", battleHelper));
          return;
        }
        send("WorldMessage.WorldEnterConfirm", { m_account_oid: account, m_game_token: sessionKey });
        break;
      }
      case "ChapterMessage.RequestSelectTutorMap": {
        startTankSelection(Number(packet.fields.m_nMapId || 0), 4);
        break;
      }
      case "ChapterMessage.RequestSelectTankTrialMap": {
        startTankSelection(Number(packet.fields.m_nMapId || 0), 4);
        break;
      }
      case "RoomMessage.RequestCreateRoom": {
        enterPveRoom(Number(packet.fields.m_mapId || 0), Number(packet.fields.m_bType || 4));
        break;
      }
      case "RoomMessage.RequestJoinRoom": {
        const roomId = Number(packet.fields.m_nRoomId || 0);
        const roomType = Number(packet.fields.m_bType || 4);
        if (!roomId && [2, 3, 4, 6, 8, 9, 11, 12, 13, 100].includes(roomType)) {
          const mapId = Number(packet.fields.m_mapId || (roomType === 3 || roomType === 4 || roomType === 8 ? 201 : 35));
          startTankSelection(mapId, roomType);
        } else {
          const mapId = Number(packet.fields.m_mapId || currentRoom?.mapId || 0);
          enterPveRoom(mapId, roomType);
        }
        break;
      }
      case "RoomMessage.RequestSetMap": {
        const mapId = Number(packet.fields.m_nMapId || 0);
        if (currentRoom && pveMaps[String(mapId)]) {
          currentRoom.mapId = mapId;
          send("RoomMessage.NotifyRoomMap", { m_nMapId: mapId });
        }
        break;
      }
      case "RoomMessage.RequestRoomOp": {
        const op = Number(packet.fields.m_roomOp || 0);
        if (op === 24 && currentRoom) startTankSelection(currentRoom.mapId, currentRoom.roomType);
        else if ([2, 3].includes(op) && currentRoom) send("RoomMessage.NotifyRoomOp", { m_roomOp: op, m_nStartOid: account, m_nTarget: account });
        else if (op === 1 && currentRoom) {
          send("RoomMessage.NotifyRoomOp", { m_roomOp: 1, m_nStartOid: account, m_nTarget: account });
          currentRoom = null;
        }
        break;
      }
      case "RoomMessage.RequestStartMatch": {
        const roomType = Number(packet.fields.m_bType || currentRoom?.roomType || 2);
        if (currentRoom) startTankSelection(currentRoom.mapId, currentRoom.roomType);
        else if ([2, 9, 11, 13, 100].includes(roomType)) startTankSelection(35, roomType);
        break;
      }
      case "RoomMessage.RequestStopMatch": {
        if (pendingBattle) {
          pendingBattle = null;
          send("RoomMessage.NotifyStopMatch", {});
        }
        break;
      }
      case "RoomMessage.RequestExitBattleEnd": {
        if (pendingBattle) {
          pendingBattle = null;
          send("RoomMessage.NotifyStopMatch", {});
          break;
        }
        if (activeBattle) {
          if (activeBattle.worldBoss) finishPve(activeBattle.sceneId);
          else {
            send("SceneMessage.NotifyExitBattle", { m_nErrId: 0, m_nSceneId: activeBattle.sceneId, m_nCharId: account, m_exitType: 0, m_isLook: 0 });
            activeBattle = null;
          }
        }
        break;
      }
      case "QuestMessage.RequestOpenUI": {
        const profile = profiles.get(profileKey);
        if (profile) { ensureGameData(profile); sendQuestList(send, profile); }
        break;
      }
      case "QuestMessage.RequestCompleteQuest": {
        const profile = profiles.get(profileKey);
        if (!profile) break;
        ensureGameData(profile);
        const id = Number(packet.fields.m_nQuestId);
        const info = profile.game.quests[String(id)];
        const row = questData.quests[String(id)];
        if (!info || !row || Number(info.state) !== 3) {
          send("QuestMessage.NotifyCompleteQuestFail", { m_questId: id }); break;
        }
        info.state = 4; info.changeTime = Math.floor(Date.now() / 1000);
        profile.character.exp = Number(profile.character.exp || 0) + Number(row[6] || 0);
        profile.game.currency.silver += Number(row[7] || 0);
        profile.game.currency.golden += Number(row[8] || 0);
        profile.game.currency.presentPoint += Number(row[9] || 0);
        for (const [templateId, count] of (Array.isArray(row[10]) ? row[10] : [])) {
          if (Number(templateId) > 0 && Number(count) > 0) profile.game.inventory.push({
            uuid: `quest-${id}-${templateId}-${profile.game.inventory.length + 1}`, templateId: Number(templateId), count: Number(count),
            container: 2, slot: profile.game.inventory.length,
          });
        }
        saveProfile(profileKey, profile);
        send("QuestMessage.NotifyCompleteQuest", { m_questId: id });
        send("QuestMessage.NotifyQuestInfo", { m_questInfo: questPacket(id, info) });
        if (Number(row[6] || 0) > 0) send("CharMessage.NotifyCharExp", { m_nExp: profile.character.exp, m_iAddExp: Number(row[6]), m_type: 0 });
        sendCurrency(send, profile);
        send("ItemMessage.NotifyItemList", { m_contType: 2, m_itemVec: profile.game.inventory.map(itemPacket), m_notifyType: 1 });
        break;
      }
      case "ChapterMessage.RequestSoloPveInfoMessage": {
        const profile = profiles.get(profileKey);
        if (!profile) break;
        ensureGameData(profile);
        const infoVec = Object.entries(pveCities).map(([id]) => {
          const info = profile.game.pveCities[id] || { value: 255, evalEasy: 1, evalDiff: 1, diffPass: 1, resetTime: 0 };
          return { m_cityId: Number(id), m_value: info.value, m_bEvalEasy: info.evalEasy, m_bEvalDiff: info.evalDiff, m_nDiffPass: info.diffPass, m_nResetTime: info.resetTime };
        });
        send("ChapterMessage.NotifyCityInfoInit", { m_infoVec: infoVec });
        break;
      }
      case "ChapterMessage.RequestSweepSoloMap": {
        const profile = profiles.get(profileKey);
        if (!profile) break;
        ensureGameData(profile);
        const mapId = Number(packet.fields.m_nCityId || 0);
        const count = Math.max(1, Math.min(10, Number(packet.fields.m_nCount || 1)));
        const cityId = Number(Object.entries(pveCities).find(([, city]) => Number(city[1]) === mapId || Number(city[2]) === mapId)?.[0] || 0);
        if (!cityId) break;
        const body = Buffer.alloc(2 + count * 26); body.writeUInt16LE(count, 0);
        for (let i = 0; i < count; i++) {
          const at = 2 + i * 26;
          body.writeUInt16LE(0, at + 16); // reward item vectors
          body.writeUInt16LE(0, at + 18); // tank experience vectors
          body.writeInt32LE(100, at + 20); // demo EXP
          body.writeUInt16LE(1, at + 24); // stamina consumed
        }
        const city = profile.game.pveCities[String(cityId)] ||= { value: 255, evalEasy: 1, evalDiff: 1, diffPass: 1, resetTime: 0 };
        city.value = Number(city.value || 0) | 255; city.evalEasy = 1; city.evalDiff = 1; city.diffPass = 1;
        profile.character.exp = Number(profile.character.exp || 0) + 100 * count;
        const questProgressChanged = advanceQuestProgress(profile, 74, count);
        profile.game.pveRecords ||= {};
        profile.game.pveRecords[String(mapId)] = { pass: Math.floor(Date.now() / 1000), use: count };
        saveProfile(profileKey, profile);
        sendRawPacket(socket, 1305, body);
        send("ChapterMessage.UpdateCityInfo", { m_infoVec: [{ m_cityId: cityId, m_value: city.value, m_bEvalEasy: city.evalEasy, m_bEvalDiff: city.evalDiff, m_nDiffPass: city.diffPass, m_nResetTime: city.resetTime }] });
        send("CharMessage.NotifyCharExp", { m_nExp: profile.character.exp, m_iAddExp: 100 * count, m_type: 0 });
        if (questProgressChanged) sendQuestList(send, profile);
        break;
      }
      case "CharMessage.RequestPveRecord": {
        const profile = profiles.get(profileKey);
        const mapId = Number(packet.fields.m_nMapId || 0);
        const record = profile?.game?.pveRecords?.[String(mapId)] || {};
        const body = Buffer.alloc(14); body.writeUInt32LE(mapId, 0);
        body.writeUInt32LE(Number(record.pass || 0), 4); body.writeUInt32LE(Number(record.use || 0), 8);
        sendRawPacket(socket, 1516, body);
        break;
      }
      case "ActivityMessage.OpenBossActUI": {
        const profile = profiles.get(profileKey);
        if (!profile) break;
        ensureGameData(profile);
        const boss = profile.game.events.boss;
        send("ActivityMessage.ActivityNotifyBossData", { m_nActId: 8, m_iBossHp: boss.hp, m_iBossMaxHp: boss.maxHp, m_iHarm: boss.harm, m_nRank: boss.rank, m_nEnterCD: boss.enterCd, m_rankVec: [] });
        break;
      }
      case "ActivityMessage.ActivityEnterBoss": {
        const profile = profiles.get(profileKey);
        if (profile) {
          ensureGameData(profile);
          const boss = profile.game.events.boss;
          send("ActivityMessage.ActivityNotifyBossData", { m_nActId: 8, m_iBossHp: boss.hp, m_iBossMaxHp: boss.maxHp, m_iHarm: boss.harm, m_nRank: boss.rank, m_nEnterCD: Number(boss.enterCd || 0), m_rankVec: [] });
          if (Number(boss.hp) > 0 && Number(boss.enterCd || 0) <= Math.floor(Date.now() / 1000)) startTankSelection(40002, 4);
        }
        break;
      }
      case "AwardMessage.RequestDrawAward": {
        const profile = profiles.get(profileKey);
        if (!profile) break;
        ensureGameData(profile);
        const awardId = Number(packet.fields.m_awardId || 0);
        const code = String(packet.fields.m_validate || "").trim().toUpperCase();
        profile.game.redeemedCodes ||= [];
        const valid = awardId === 900001 && ["BANGBANG", "DEMO2026"].includes(code) && profile.game.redeemedCodes.length === 0;
        if (valid) {
          profile.game.redeemedCodes.push(code);
          profile.game.currency.silver += 10000;
          profile.game.inventory.push({ uuid: `redeem-${Date.now()}`, templateId: 2000001, count: 1, container: 2, slot: profile.game.inventory.length });
          saveProfile(profileKey, profile);
        }
        send("AwardMessage.DrawAwardResult", { m_awardId: awardId, m_isOk: valid ? 0 : 1, m_sysTip: valid ? 0 : 1 });
        if (valid) {
          sendCurrency(send, profile);
          send("ItemMessage.NotifyItemList", { m_contType: 2, m_itemVec: profile.game.inventory.map(itemPacket), m_notifyType: 1 });
        }
        break;
      }
      case "ItemMessage.RequestConvertItem": {
        const profile = profiles.get(profileKey);
        if (!profile) break;
        ensureGameData(profile);
        const allowed = new Set([2000001, 2000002, 2000003, 2000004]);
        let granted = false;
        for (const conversion of packet.fields.m_convertVec || []) {
          const conversionId = Number(conversion.m_nConvertId || 0);
          const templateId = 2000001 + (conversionId - 8100);
          const count = Math.max(1, Math.min(10, Number(conversion.m_nConvertCnt || 1)));
          if (conversionId < 8100 || conversionId > 8103 || !allowed.has(templateId)) continue;
          for (let i = 0; i < count; i++) profile.game.inventory.push({ uuid: `convert-${Date.now()}-${i}`, templateId, count: 1, container: 2, slot: profile.game.inventory.length });
          granted = true;
        }
        if (granted) {
          saveProfile(profileKey, profile);
          send("ItemMessage.NotifyItemList", { m_contType: 2, m_itemVec: profile.game.inventory.map(itemPacket), m_notifyType: 1 });
        }
        break;
      }
      case "TradeMessage.BuyGoodsMessage": {
        const profile = profiles.get(profileKey);
        if (!profile) break;
        ensureGameData(profile);
        const info = packet.fields.m_info || {};
        const goodsId = Number(info.m_goodsId || 0);
        const category = Math.floor(goodsId / 1000) - 700;
        const index = goodsId % 1000 - 1;
        const product = shopProducts(category)[index];
        const quantity = Math.max(1, Math.min(20, Number(info.m_count || 1)));
        const price = 500 * quantity;
        const alreadyOwnsTank = product?.type === 2 && (profile.tanks || []).some(tank => Number(tank.templateId) === product.templateId && Number(tank.container) === 0);
        const success = Boolean(product && Number(info.m_coinType) === 3 && !alreadyOwnsTank && profile.game.currency.silver >= price);
        if (success) {
          profile.game.currency.silver -= price;
          if (product.type === 2) {
            profile.tanks ||= [];
            profile.tanks.push({ uuid: `shop-tank-${Date.now()}`, templateId: product.templateId, level: 1, exp: 0, container: 0, slot: profile.tanks.length, extFlag: 0 });
          } else {
            profile.game.inventory.push({ uuid: `shop-item-${Date.now()}`, templateId: product.templateId, count: quantity, container: 2, slot: profile.game.inventory.length });
          }
          saveProfile(profileKey, profile);
          sendRawPacket(socket, 1041, Buffer.concat([encodeScalar("i32", Number(packet.fields.m_type || 0)), encodeScalar("u32", goodsId)]));
          sendCurrency(send, profile);
          if (product.type === 2) send("TankMessage.NotifyTankList", { m_tankVec: (profile.tanks || []).map(tankPacket), m_notifyType: 1, m_contType: 0 });
          else send("ItemMessage.NotifyItemList", { m_contType: 2, m_itemVec: profile.game.inventory.map(itemPacket), m_notifyType: 1 });
        } else {
          sendRawPacket(socket, 1042, Buffer.alloc(0));
        }
        break;
      }
      case "CharMessage.RequestSignIn": {
        const profile = profiles.get(profileKey);
        if (!profile) break;
        ensureGameData(profile);
        if (!profile.game.events.signIn.claimed) {
          const sign = profile.game.events.signIn;
          sign.claimed = true;
          if (!sign.days.includes(sign.day)) sign.days.push(sign.day);
          sign.count = sign.days.length;
          profile.game.currency.silver += 5000;
          saveProfile(profileKey, profile);
        }
        sendSignIn(socket, profile);
        sendCurrency(send, profile);
        break;
      }
      case "CharMessage.RequestSignInStageAward": {
        const profile = profiles.get(profileKey);
        if (!profile) break;
        ensureGameData(profile);
        const mark = Number(packet.fields.m_nStage || 0);
        if ([5, 12, 21].includes(mark) && profile.game.events.signIn.count >= mark && profile.game.events.signIn.stage < mark) {
          profile.game.events.signIn.stage = mark;
          profile.game.currency.silver += mark * 2000;
          saveProfile(profileKey, profile);
          sendCurrency(send, profile);
        }
        sendSignIn(socket, profile);
        break;
      }
      case "CharMessage.RequestGetVipDoubleAward": {
        const profile = profiles.get(profileKey);
        if (profile) { ensureGameData(profile); sendSignIn(socket, profile); }
        break;
      }
      case "ItemMessage.RequestContainerItemMessage": {
        const profile = profiles.get(profileKey);
        const container = Number(packet.fields.m_contType || 0);
        if (profile) {
          ensureGameData(profile);
          const changed = ensureDemoLoadout(profile);
          if (changed) saveProfile(profileKey, profile);
          const items = container === 5 ? (profile.items || []).filter(item => Number(item.container) === 5).map(itemPacket)
            : container === 2 ? profile.game.inventory.map(itemPacket) : [];
          send("ItemMessage.NotifyItemList", {
            m_contType: container,
            m_itemVec: items,
            m_notifyType: 1,
          });
        }
        break;
      }
      case "SystemMessage.RequestPing": {
        const profile = profiles.get(profileKey);
        if (profile) { ensureGameData(profile); updateOnlineQuest(send, profileKey, profile); }
        send("SystemMessage.NotifyPingGateSvr", { m_recvTime: { lowpart: Date.now() >>> 0, hipart: Math.floor(Date.now() / 0x100000000) }, m_time: Math.floor(Date.now() / 1000) >>> 0 });
        break;
      }
      case "TankMessage.RequestUseSkill":
        if (activeBattle && !activeBattle.finished) {
          const skill = { ...packet.fields, m_nCasterId: account };
          send("SceneMessage.SyncSceneData", { m_moveVec: [], m_fireVec: [], m_skillVec: [skill], m_hpVec: [], m_deadVec: [], m_mpVec: [], m_blowUpVec: [], m_delVec: [], m_overVec: [], m_shieldVec: [] });
        }
        recordBattleAction();
        break;
      case "SkillMessage.RequestAutoBullet":
        if (activeBattle && !activeBattle.finished) {
          const profile = profiles.get(profileKey);
          const selected = (profile?.tanks || []).find(row => Number(row.extFlag || 0) === 2) || (profile?.tanks || [])[0] || {};
          const cls = Math.max(1, Number(garageData.tanks[String(selected.templateId)]?.cls || 1));
          const bullet = Number(garageData.normal_bullets?.[cls - 1] || 301100);
          send("SceneMessage.SyncSceneData", { m_moveVec: [], m_fireVec: [{
            m_bullteId: crypto.randomBytes(4).readUInt32LE(0) || 1, m_objId: account,
            m_startX: Number(packet.fields.m_startX), m_startY: Number(packet.fields.m_startY),
            m_destX: Number(packet.fields.m_destX), m_destY: Number(packet.fields.m_destY),
            m_iSpeed: 800, m_nTemplate: bullet,
          }], m_skillVec: [], m_hpVec: [], m_deadVec: [], m_mpVec: [], m_blowUpVec: [], m_delVec: [], m_overVec: [], m_shieldVec: [] });
        }
        recordBattleAction();
        break;
      case "TankMessage.ChangeBattleTank": {
        const profile = profiles.get(profileKey);
        const tank = (profile?.tanks || []).find(row => row.uuid === String(packet.fields.m_tankUuid || ""));
        if (profile && tank) {
          for (const row of profile.tanks) row.extFlag = row === tank ? 2 : 0;
          saveProfile(profileKey, profile);
          send("TankMessage.NotifyTankList", { m_tankVec: profile.tanks.map(tankPacket), m_notifyType: 1, m_contType: 0 });
        }
        break;
      }
      case "TankMessage.RequestUseTankHalo": {
        const profile = profiles.get(profileKey);
        const uuid = String(packet.fields.m_sTankUUID || "");
        const requested = Number(packet.fields.m_nHaloId || 0);
        const allowed = new Set([5500002, 5500004, 5500005, 5500006, 5500007, 5500008]);
        const tank = (profile?.tanks || []).find(row => row.uuid === uuid);
        const ownsHalo = [...(profile?.items || []), ...(profile?.game?.inventory || [])]
          .some(item => Number(item.container || item.m_contType || 0) === 9
            && Number(item.templateId || item.m_templateId || 0) === requested
            && (!(Number(item.extFlag || item.m_extFlag || 0) & 4) || Number(item.lifeTime || item.m_lifeTime || 0) > Math.floor(Date.now() / 1000)));
        const success = Boolean(tank && (requested === 0
          || (requested === 7003002 && Number(tank.level || 1) >= 6)
          || (allowed.has(requested) && ownsHalo)));
        if (success) {
          tank.haloId = requested;
          saveProfile(profileKey, profile);
        }
        send("TankMessage.NotifyUseTankHaloResult", {
          m_bSuccess: success ? 1 : 0, m_sTankUUID: uuid,
          m_nHaloId: success ? requested : Number(tank?.haloId || 0),
        });
        break;
      }
      default:
        // Features outside the local demo protocols remain unsupported.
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
  socket.on("close", () => { activeBattle = null; currentRoom = null; });
  // The client FrameStream expects a two-byte zero greeting before protocol frames.
  sendWsFrame(socket, 2, Buffer.from([0, 0]));
  if (head.length) consume(head);
}

server.on("upgrade", websocket);
server.listen(PORT, HOST, () => {
  console.log(`BangBang local demo listening on http://${HOST}:${PORT}`);
  console.log("Local registration is enabled. Passwords are stored only as salted scrypt hashes; demo CAPTCHA answer: 1234.");
  console.log(`Demo accounts/progress persist in ${PROFILE_FILE}. PvE and boss battles use scripted demo outcomes; real-time combat/AI is not implemented.`);
});

server.on("error", error => { console.error(`Server failed: ${error.message}`); process.exitCode = 1; });
