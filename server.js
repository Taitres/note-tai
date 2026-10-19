const http = require("http");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const net = require("net");
const crypto = require("crypto");

function argValue(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return "";
  return process.argv[index + 1] || "";
}

const PORT = Number(argValue("--port") || process.env.PORT || 3037);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 150 * 1024 * 1024);
const INITIAL_PRIVATE_PASSWORD = String(process.env.PRIVATE_INITIAL_PASSWORD || "1120");
const PRIVATE_SESSION_TTL_MS = Number(process.env.PRIVATE_SESSION_TTL_MS || 12 * 60 * 60 * 1000);
const PRIVATE_COOKIE_NAME = "note_private_session";
const MAX_PRIVATE_FAILURES = 3;

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, "data");
const FILE_DIR = path.join(DATA_DIR, "files");
const PRIVATE_FILE_DIR = path.join(DATA_DIR, "private-files");
const DB_PATH = path.join(DATA_DIR, "items.json");
const PRIVATE_DB_PATH = path.join(DATA_DIR, "private-items.json");
const PRIVATE_AUTH_PATH = path.join(DATA_DIR, "private-auth.json");
const SECURITY_PATH = path.join(DATA_DIR, "security.json");

const STORES = {
  public: {
    key: "public",
    dataPath: DB_PATH,
    fileDir: FILE_DIR,
    apiBase: "/api",
    downloadBase: "/files"
  },
  private: {
    key: "private",
    dataPath: PRIVATE_DB_PATH,
    fileDir: PRIVATE_FILE_DIR,
    apiBase: "/api/private",
    downloadBase: "/api/private/files"
  }
};

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

const privateSessions = new Map();
let securityState = {
  bannedIps: {},
  failedAttempts: {}
};
let securityWriteQueue = Promise.resolve();
let securityStateMtimeMs = 0;
let securityStateCheckedAt = 0;
let privateAuthMtimeMs = 0;

function isFourDigitPassword(value) {
  return /^\d{4}$/.test(String(value || ""));
}

function hashPassword(password, saltHex) {
  return crypto.scryptSync(String(password), Buffer.from(saltHex, "hex"), 64).toString("hex");
}

function safeEqualHex(leftHex, rightHex) {
  const left = Buffer.from(String(leftHex || ""), "hex");
  const right = Buffer.from(String(rightHex || ""), "hex");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function createPasswordRecord(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return {
    version: 1,
    salt,
    hash: hashPassword(password, salt),
    updatedAt: new Date().toISOString()
  };
}

async function writeJsonAtomic(filePath, value, mode) {
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(tempPath, JSON.stringify(value, null, 2) + "\n", {
    encoding: "utf8",
    mode: mode || 0o600
  });
  await fsp.rename(tempPath, filePath);
}

async function ensureJsonFile(filePath, fallback) {
  try {
    await fsp.access(filePath);
  } catch {
    await writeJsonAtomic(filePath, fallback);
  }
}

async function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(await fsp.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function ensurePrivateAuth() {
  let auth = null;
  try {
    auth = await readJsonFile(PRIVATE_AUTH_PATH, null);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (auth?.salt && auth?.hash) return auth;
  if (auth) throw new Error("私密密码文件格式不正确");
  if (!isFourDigitPassword(INITIAL_PRIVATE_PASSWORD)) {
    throw new Error("PRIVATE_INITIAL_PASSWORD 必须是 4 位数字");
  }
  auth = createPasswordRecord(INITIAL_PRIVATE_PASSWORD);
  await writeJsonAtomic(PRIVATE_AUTH_PATH, auth);
  return auth;
}

function normalizeSecurityState(value) {
  return {
    bannedIps: value?.bannedIps && typeof value.bannedIps === "object" ? value.bannedIps : {},
    failedAttempts:
      value?.failedAttempts && typeof value.failedAttempts === "object" ? value.failedAttempts : {}
  };
}

async function ensureStorage() {
  await fsp.mkdir(FILE_DIR, { recursive: true });
  await fsp.mkdir(PRIVATE_FILE_DIR, { recursive: true, mode: 0o700 });
  await fsp.chmod(PRIVATE_FILE_DIR, 0o700);
  await ensureJsonFile(DB_PATH, []);
  await ensureJsonFile(PRIVATE_DB_PATH, []);
  await ensureJsonFile(SECURITY_PATH, { bannedIps: {}, failedAttempts: {} });
  await ensurePrivateAuth();
  securityState = normalizeSecurityState(await readJsonFile(SECURITY_PATH, {}));
  securityStateMtimeMs = (await fsp.stat(SECURITY_PATH)).mtimeMs;
  privateAuthMtimeMs = (await fsp.stat(PRIVATE_AUTH_PATH)).mtimeMs;
  securityStateCheckedAt = Date.now();
}

async function readItems(store) {
  const value = await readJsonFile(store.dataPath, []);
  return Array.isArray(value) ? value : [];
}

async function writeItems(store, items) {
  await writeJsonAtomic(store.dataPath, items);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

function sendError(res, status, message, extra) {
  sendJson(res, status, { error: message, ...(extra || {}) });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("请求内容太大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const body = await readBody(req);
  if (!body.length) return {};
  return JSON.parse(body.toString("utf8"));
}

function cleanFileName(name) {
  const cleaned = String(name || "file")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "file";
}

function normalizeTags(value) {
  const raw = Array.isArray(value) ? value : String(value || "").split(/[,，]/);
  const tags = [];
  const seen = new Set();
  for (const entry of raw) {
    const tag = String(entry || "")
      .trim()
      .replace(/^#+/, "")
      .replace(/\s+/g, " ")
      .slice(0, 16);
    const key = tag.toLocaleLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= 8) break;
  }
  return tags;
}

function publicItem(store, item) {
  const normalized = {
    ...item,
    tags: normalizeTags(item.tags)
  };
  if (item.kind === "file") {
    return {
      ...normalized,
      url: `${store.downloadBase}/${encodeURIComponent(item.id)}/${encodeURIComponent(item.name)}`
    };
  }
  return normalized;
}

function normalizeIp(value) {
  const ip = String(value || "").replace(/^::ffff:/i, "");
  return ip === "::1" ? "127.0.0.1" : ip;
}

function isLoopback(ip) {
  return ip === "127.0.0.1" || ip === "::1";
}

function clientIp(req) {
  const remoteIp = normalizeIp(req.socket.remoteAddress);
  if (isLoopback(remoteIp)) {
    const realIp = normalizeIp(String(req.headers["x-real-ip"] || "").trim());
    if (net.isIP(realIp)) return realIp;
  }
  return remoteIp || "unknown";
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(value);
      } catch {
        cookies[key] = value;
      }
    }
  }
  return cookies;
}

function sessionCookie(token) {
  const maxAge = Math.max(0, Math.floor(PRIVATE_SESSION_TTL_MS / 1000));
  return `${PRIVATE_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

function clearSessionCookie() {
  return `${PRIVATE_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

function cleanupPrivateSessions() {
  const now = Date.now();
  for (const [token, session] of privateSessions) {
    if (session.expiresAt <= now) privateSessions.delete(token);
  }
}

function getPrivateSession(req, ip) {
  cleanupPrivateSessions();
  const token = parseCookies(req.headers.cookie)[PRIVATE_COOKIE_NAME];
  if (!token) return null;
  const session = privateSessions.get(token);
  if (!session || session.expiresAt <= Date.now() || session.ip !== ip) {
    privateSessions.delete(token);
    return null;
  }
  return { token, ...session };
}

function createPrivateSession(req, res, ip) {
  cleanupPrivateSessions();
  const token = crypto.randomBytes(32).toString("base64url");
  privateSessions.set(token, {
    ip,
    expiresAt: Date.now() + PRIVATE_SESSION_TTL_MS
  });
  res.setHeader("Set-Cookie", sessionCookie(token));
  return token;
}

function updateSecurity(mutator) {
  const run = async () => {
    const next = JSON.parse(JSON.stringify(securityState));
    const result = mutator(next);
    securityState = normalizeSecurityState(next);
    await writeJsonAtomic(SECURITY_PATH, securityState);
    securityStateMtimeMs = (await fsp.stat(SECURITY_PATH)).mtimeMs;
    securityStateCheckedAt = Date.now();
    return result;
  };
  securityWriteQueue = securityWriteQueue.then(run, run);
  return securityWriteQueue;
}

async function refreshSecurityState() {
  if (Date.now() - securityStateCheckedAt < 1000) return securityState;
  const [securityStat, authStat] = await Promise.all([
    fsp.stat(SECURITY_PATH),
    fsp.stat(PRIVATE_AUTH_PATH)
  ]);
  if (securityStat.mtimeMs !== securityStateMtimeMs) {
    securityState = normalizeSecurityState(await readJsonFile(SECURITY_PATH, {}));
    securityStateMtimeMs = securityStat.mtimeMs;
  }
  if (authStat.mtimeMs !== privateAuthMtimeMs) {
    privateAuthMtimeMs = authStat.mtimeMs;
    privateSessions.clear();
  }
  securityStateCheckedAt = Date.now();
  return securityState;
}

async function recordPrivateFailure(ip) {
  return updateSecurity((next) => {
    const count = Number(next.failedAttempts[ip]?.count || 0) + 1;
    if (count >= MAX_PRIVATE_FAILURES) {
      delete next.failedAttempts[ip];
      next.bannedIps[ip] = {
        bannedAt: new Date().toISOString(),
        reason: "连续 3 次私密存储密码错误"
      };
      return { count, banned: true };
    }
    next.failedAttempts[ip] = {
      count,
      lastFailedAt: new Date().toISOString()
    };
    return { count, banned: false };
  });
}

async function clearPrivateFailures(ip) {
  if (!securityState.failedAttempts[ip]) return;
  await updateSecurity((next) => {
    delete next.failedAttempts[ip];
  });
}

function sendBannedResponse(req, res, url, ip, ban) {
  const message = `当前 IP ${ip} 已封禁`;
  if (url.pathname.startsWith("/api/")) {
    sendJson(res, 403, {
      error: message,
      code: "IP_BANNED",
      bannedAt: ban?.bannedAt || null
    });
    return;
  }
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>访问已封禁</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f4;color:#1c2624;font-family:system-ui,sans-serif}
    main{max-width:520px;margin:24px;padding:32px;background:#fff;border:1px solid #d9dfda;border-radius:12px;box-shadow:0 18px 60px rgba(24,38,34,.12)}
    h1{margin:0 0 12px;font-size:28px}p{margin:0;color:#65716d;line-height:1.7}
  </style>
</head>
<body><main><h1>访问已封禁</h1><p>当前 IP ${ip} 因连续 3 次私密存储密码错误已被封禁。请在服务器上运行 <code>node server.js --unban-ip ${ip}</code> 解封。</p></main></body>
</html>`;
  res.writeHead(403, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(html);
}

async function handleDownload(req, res, url, store) {
  const prefix = `${store.downloadBase}/`;
  if (req.method !== "GET" || !url.pathname.startsWith(prefix)) return false;

  const segments = url.pathname.slice(prefix.length).split("/");
  const id = decodeURIComponent(segments[0] || "");
  const items = await readItems(store);
  const item = items.find((entry) => entry.id === id && entry.kind === "file");
  if (!item) {
    res.writeHead(404);
    res.end("Not found");
    return true;
  }

  const filePath = path.join(store.fileDir, item.diskName);
  const safeBase = path.resolve(store.fileDir);
  const safePath = path.resolve(filePath);
  if (!safePath.startsWith(safeBase + path.sep)) {
    res.writeHead(403);
    res.end("Forbidden");
    return true;
  }

  try {
    const stat = await fsp.stat(safePath);
    if (!stat.isFile()) throw new Error("Not a file");
    res.writeHead(200, {
      "Content-Type": item.type || "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(item.name)}`,
      "Content-Length": stat.size,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    fs.createReadStream(safePath).pipe(res);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
  return true;
}

async function handleStoreApi(req, res, url, store) {
  const base = store.apiBase;

  if (req.method === "GET" && url.pathname === `${base}/items`) {
    const items = await readItems(store);
    sendJson(res, 200, { items: items.map((item) => publicItem(store, item)) });
    return true;
  }

  if (req.method === "POST" && url.pathname === `${base}/text`) {
    const payload = await readJson(req);
    const text = String(payload.text || "").trim();
    if (!text) {
      sendError(res, 400, "文本不能为空");
      return true;
    }

    const items = await readItems(store);
    const item = {
      id: crypto.randomUUID(),
      kind: "text",
      text,
      title: String(payload.title || "").trim(),
      tags: normalizeTags(payload.tags),
      createdAt: new Date().toISOString()
    };
    items.unshift(item);
    await writeItems(store, items);
    sendJson(res, 201, { item });
    return true;
  }

  if (req.method === "POST" && url.pathname === `${base}/file`) {
    const payload = await readJson(req);
    const name = cleanFileName(payload.name);
    const data = String(payload.data || "");
    if (!data) {
      sendError(res, 400, "文件内容不能为空");
      return true;
    }

    const buffer = Buffer.from(data, "base64");
    if (!buffer.length) {
      sendError(res, 400, "文件内容无效");
      return true;
    }

    const id = crypto.randomUUID();
    const diskName = `${id}-${name}`;
    await fsp.mkdir(store.fileDir, {
      recursive: true,
      mode: store.key === "private" ? 0o700 : 0o755
    });
    await fsp.writeFile(path.join(store.fileDir, diskName), buffer, {
      mode: store.key === "private" ? 0o600 : 0o666
    });

    const items = await readItems(store);
    const item = {
      id,
      kind: "file",
      name,
      diskName,
      type: String(payload.type || "application/octet-stream"),
      size: buffer.length,
      tags: normalizeTags(payload.tags),
      createdAt: new Date().toISOString()
    };
    items.unshift(item);
    await writeItems(store, items);
    sendJson(res, 201, { item: publicItem(store, item) });
    return true;
  }

  if (
    (req.method === "PATCH" || req.method === "PUT") &&
    url.pathname.startsWith(`${base}/items/`)
  ) {
    const id = decodeURIComponent(url.pathname.split("/").pop() || "");
    const payload = await readJson(req);
    const items = await readItems(store);
    const index = items.findIndex((item) => item.id === id);
    if (index === -1) {
      sendError(res, 404, "没有找到这条暂存");
      return true;
    }

    const item = items[index];
    const updatesText = payload.text !== undefined || payload.title !== undefined;
    if (updatesText && item.kind !== "text") {
      sendError(res, 400, "只能修改文本暂存");
      return true;
    }

    if (payload.text !== undefined) {
      const text = String(payload.text || "").trim();
      if (!text) {
        sendError(res, 400, "文本不能为空");
        return true;
      }
      item.text = text;
    }

    if (payload.title !== undefined) {
      item.title = String(payload.title || "").trim();
    }

    if (payload.tags !== undefined) {
      item.tags = normalizeTags(payload.tags);
    }

    if (payload.text === undefined && payload.title === undefined && payload.tags === undefined) {
      sendError(res, 400, "没有可修改的内容");
      return true;
    }

    item.updatedAt = new Date().toISOString();
    items[index] = item;
    await writeItems(store, items);
    sendJson(res, 200, { item: publicItem(store, item) });
    return true;
  }

  if (req.method === "DELETE" && url.pathname.startsWith(`${base}/items/`)) {
    const id = decodeURIComponent(url.pathname.split("/").pop() || "");
    const items = await readItems(store);
    const target = items.find((item) => item.id === id);
    if (!target) {
      sendError(res, 404, "没有找到这条暂存");
      return true;
    }

    const remaining = items.filter((item) => item.id !== id);
    await writeItems(store, remaining);
    if (target.kind === "file" && target.diskName) {
      await fsp.rm(path.join(store.fileDir, target.diskName), { force: true });
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}

async function moveItemBetweenStores(fromStore, toStore, id) {
  const sourceItems = await readItems(fromStore);
  const sourceIndex = sourceItems.findIndex((item) => item.id === id);
  if (sourceIndex === -1) {
    return { status: 404, error: "没有找到这条暂存" };
  }

  const targetItems = await readItems(toStore);
  if (targetItems.some((item) => item.id === id)) {
    return { status: 409, error: "目标存储中已存在相同记录" };
  }

  const sourceItem = sourceItems[sourceIndex];
  const movedItem = {
    ...sourceItem,
    tags: normalizeTags(sourceItem.tags),
    movedAt: new Date().toISOString()
  };

  await fsp.mkdir(toStore.fileDir, {
    recursive: true,
    mode: toStore.key === "private" ? 0o700 : 0o755
  });

  let copiedFilePath = "";
  if (movedItem.kind === "file") {
    if (!movedItem.diskName || path.basename(movedItem.diskName) !== movedItem.diskName) {
      return { status: 400, error: "文件记录无效" };
    }
    const sourcePath = path.join(fromStore.fileDir, movedItem.diskName);
    copiedFilePath = path.join(toStore.fileDir, movedItem.diskName);
    await fsp.copyFile(sourcePath, copiedFilePath);
    await fsp.chmod(copiedFilePath, toStore.key === "private" ? 0o600 : 0o644);
  }

  const originalTargetItems = targetItems.slice();
  targetItems.unshift(movedItem);
  try {
    await writeItems(toStore, targetItems);
    sourceItems.splice(sourceIndex, 1);
    await writeItems(fromStore, sourceItems);
  } catch (error) {
    await writeItems(toStore, originalTargetItems).catch(() => {});
    if (copiedFilePath) await fsp.rm(copiedFilePath, { force: true }).catch(() => {});
    throw error;
  }

  if (copiedFilePath) {
    const originalFilePath = path.join(fromStore.fileDir, movedItem.diskName);
    await fsp.rm(originalFilePath, { force: true });
  }

  return { status: 200, item: publicItem(toStore, movedItem) };
}

async function handlePrivateApi(req, res, url, ip) {
  if (req.method === "GET" && url.pathname === "/api/private/session") {
    const session = getPrivateSession(req, ip);
    sendJson(res, 200, {
      unlocked: Boolean(session),
      expiresAt: session ? new Date(session.expiresAt).toISOString() : null
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/private/unlock") {
    let payload;
    try {
      payload = await readJson(req);
    } catch {
      sendError(res, 400, "请求格式不正确");
      return;
    }

    const auth = await ensurePrivateAuth();
    const password = String(payload.password || "");
    const passwordMatches =
      isFourDigitPassword(password) && safeEqualHex(hashPassword(password, auth.salt), auth.hash);

    if (!passwordMatches) {
      const result = await recordPrivateFailure(ip);
      if (result.banned) {
        sendJson(res, 403, {
          error: `密码连续错误 ${MAX_PRIVATE_FAILURES} 次，当前 IP ${ip} 已被封禁`,
          code: "IP_BANNED"
        });
        return;
      }
      sendJson(res, 401, {
        error: "密码错误",
        code: "PRIVATE_PASSWORD_INVALID",
        remainingAttempts: MAX_PRIVATE_FAILURES - result.count
      });
      return;
    }

    await clearPrivateFailures(ip);
    createPrivateSession(req, res, ip);
    sendJson(res, 200, { unlocked: true });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/private/lock") {
    const token = parseCookies(req.headers.cookie)[PRIVATE_COOKIE_NAME];
    if (token) privateSessions.delete(token);
    res.setHeader("Set-Cookie", clearSessionCookie());
    sendJson(res, 200, { unlocked: false });
    return;
  }

  const session = getPrivateSession(req, ip);
  if (!session) {
    res.setHeader("Set-Cookie", clearSessionCookie());
    sendError(res, 401, "请先解锁私密存储", { code: "PRIVATE_LOCKED" });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/private/password") {
    let payload;
    try {
      payload = await readJson(req);
    } catch {
      sendError(res, 400, "请求格式不正确");
      return;
    }

    const currentPassword = String(payload.currentPassword || "");
    const newPassword = String(payload.newPassword || "");
    if (!isFourDigitPassword(newPassword)) {
      sendError(res, 400, "新密码必须是 4 位数字");
      return;
    }

    const auth = await ensurePrivateAuth();
    const currentMatches =
      isFourDigitPassword(currentPassword) &&
      safeEqualHex(hashPassword(currentPassword, auth.salt), auth.hash);
    if (!currentMatches) {
      sendError(res, 401, "当前密码错误", { code: "PRIVATE_PASSWORD_INVALID" });
      return;
    }
    if (currentPassword === newPassword) {
      sendError(res, 400, "新密码不能与当前密码相同");
      return;
    }

    await writeJsonAtomic(PRIVATE_AUTH_PATH, createPasswordRecord(newPassword));
    privateAuthMtimeMs = (await fsp.stat(PRIVATE_AUTH_PATH)).mtimeMs;
    privateSessions.clear();
    createPrivateSession(req, res, ip);
    sendJson(res, 200, { ok: true });
    return;
  }

  const moveToPublicMatch = url.pathname.match(/^\/api\/private\/items\/([^/]+)\/move-to-public$/);
  if (req.method === "POST" && moveToPublicMatch) {
    const id = decodeURIComponent(moveToPublicMatch[1]);
    const result = await moveItemBetweenStores(STORES.private, STORES.public, id);
    if (result.error) {
      sendError(res, result.status, result.error);
      return;
    }
    sendJson(res, 200, { item: result.item });
    return;
  }

  if (await handleDownload(req, res, url, STORES.private)) return;
  if (await handleStoreApi(req, res, url, STORES.private)) return;
  sendError(res, 404, "接口不存在");
}

async function handleApi(req, res, url, ip) {
  if (url.pathname.startsWith("/api/private/")) {
    await handlePrivateApi(req, res, url, ip);
    return;
  }

  const moveToPrivateMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/move-to-private$/);
  if (req.method === "POST" && moveToPrivateMatch) {
    const id = decodeURIComponent(moveToPrivateMatch[1]);
    const result = await moveItemBetweenStores(STORES.public, STORES.private, id);
    if (result.error) {
      sendError(res, result.status, result.error);
      return;
    }
    sendJson(res, 200, { item: result.item });
    return;
  }

  if (await handleStoreApi(req, res, url, STORES.public)) return;
  sendError(res, 404, "接口不存在");
}

async function serveFile(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405);
    res.end("Method not allowed");
    return;
  }

  let pathname = decodeURIComponent(url.pathname);
  if (pathname === "/") pathname = "/index.html";
  const filePath = path.join(PUBLIC_DIR, pathname);
  const safeBase = path.resolve(PUBLIC_DIR);
  const safePath = path.resolve(filePath);

  if (!safePath.startsWith(safeBase + path.sep)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const stat = await fsp.stat(safePath);
    if (!stat.isFile()) throw new Error("Not a file");
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[path.extname(safePath).toLowerCase()] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer"
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(safePath).pipe(res);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}

function localAddresses() {
  const addresses = [];
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const info of infos || []) {
      if (info.family === "IPv4" && !info.internal) {
        addresses.push(info.address);
      }
    }
  }
  return addresses;
}

const server = http.createServer(async (req, res) => {
  try {
    const ip = clientIp(req);
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const currentSecurity = await refreshSecurityState();
    const ban = currentSecurity.bannedIps[ip];
    if (ban) {
      sendBannedResponse(req, res, url, ip, ban);
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url, ip);
      return;
    }
    if (url.pathname.startsWith("/files/")) {
      if (await handleDownload(req, res, url, STORES.public)) return;
    }
    await serveFile(req, res, url);
  } catch (error) {
    if (!res.headersSent) {
      sendError(res, 500, error.message || "服务器错误");
    } else {
      res.end();
    }
  }
});

async function handleCliCommand() {
  const unbanIp = argValue("--unban-ip");
  const resetPassword = argValue("--reset-private-password");
  const listBans = process.argv.includes("--list-bans");

  if (unbanIp) {
    const ip = normalizeIp(unbanIp);
    if (!net.isIP(ip)) {
      throw new Error("请输入有效的 IP 地址");
    }
    await updateSecurity((next) => {
      delete next.bannedIps[ip];
      delete next.failedAttempts[ip];
    });
    console.log(`已解封 ${ip}`);
    return true;
  }

  if (resetPassword) {
    if (!isFourDigitPassword(resetPassword)) {
      throw new Error("私密存储密码必须是 4 位数字");
    }
    await writeJsonAtomic(PRIVATE_AUTH_PATH, createPasswordRecord(resetPassword));
    console.log("私密存储密码已重置，所有已解锁会话已失效");
    return true;
  }

  if (listBans) {
    console.log(JSON.stringify(securityState.bannedIps, null, 2));
    return true;
  }

  return false;
}

async function main() {
  await ensureStorage();
  if (await handleCliCommand()) {
    privateSessions.clear();
    return;
  }

  server.listen(PORT, HOST, () => {
    console.log("一打木Note is running:");
    console.log(`  Local:   http://localhost:${PORT}`);
    for (const address of localAddresses()) {
      console.log(`  Network: http://${address}:${PORT}`);
    }
    console.log(`  Private: 4 位密码保护，连续错误 ${MAX_PRIVATE_FAILURES} 次封禁来源 IP`);
  });
}

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`端口 ${PORT} 已被占用。请改用：node server.js --port 其他端口`);
    process.exit(1);
  }
  throw error;
});

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
