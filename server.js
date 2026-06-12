const http = require("http");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

function argValue(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return "";
  return process.argv[index + 1] || "";
}

const PORT = Number(argValue("--port") || process.env.PORT || 3037);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 150 * 1024 * 1024);

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, "data");
const FILE_DIR = path.join(DATA_DIR, "files");
const DB_PATH = path.join(DATA_DIR, "items.json");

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

async function ensureStorage() {
  await fsp.mkdir(FILE_DIR, { recursive: true });
  try {
    await fsp.access(DB_PATH);
  } catch {
    await fsp.writeFile(DB_PATH, "[]\n", "utf8");
  }
}

async function readItems() {
  await ensureStorage();
  const raw = await fsp.readFile(DB_PATH, "utf8");
  try {
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

async function writeItems(items) {
  await ensureStorage();
  await fsp.writeFile(DB_PATH, JSON.stringify(items, null, 2) + "\n", "utf8");
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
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

function publicItem(item) {
  if (item.kind === "file") {
    return {
      ...item,
      url: `/files/${encodeURIComponent(item.id)}/${encodeURIComponent(item.name)}`
    };
  }
  return item;
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/items") {
    const items = await readItems();
    sendJson(res, 200, { items: items.map(publicItem) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/text") {
    const payload = await readJson(req);
    const text = String(payload.text || "").trim();
    if (!text) {
      sendError(res, 400, "文本不能为空");
      return;
    }

    const items = await readItems();
    const item = {
      id: crypto.randomUUID(),
      kind: "text",
      text,
      title: String(payload.title || "").trim(),
      createdAt: new Date().toISOString()
    };
    items.unshift(item);
    await writeItems(items);
    sendJson(res, 201, { item });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/file") {
    const payload = await readJson(req);
    const name = cleanFileName(payload.name);
    const data = String(payload.data || "");
    if (!data) {
      sendError(res, 400, "文件内容不能为空");
      return;
    }

    const buffer = Buffer.from(data, "base64");
    if (!buffer.length) {
      sendError(res, 400, "文件内容无效");
      return;
    }

    const id = crypto.randomUUID();
    const diskName = `${id}-${name}`;
    await ensureStorage();
    await fsp.writeFile(path.join(FILE_DIR, diskName), buffer);

    const items = await readItems();
    const item = {
      id,
      kind: "file",
      name,
      diskName,
      type: String(payload.type || "application/octet-stream"),
      size: buffer.length,
      createdAt: new Date().toISOString()
    };
    items.unshift(item);
    await writeItems(items);
    sendJson(res, 201, { item: publicItem(item) });
    return;
  }

  if (req.method === "DELETE" && url.pathname.startsWith("/api/items/")) {
    const id = decodeURIComponent(url.pathname.split("/").pop() || "");
    const items = await readItems();
    const target = items.find((item) => item.id === id);
    if (!target) {
      sendError(res, 404, "没有找到这条暂存");
      return;
    }

    const remaining = items.filter((item) => item.id !== id);
    await writeItems(remaining);
    if (target.kind === "file" && target.diskName) {
      await fsp.rm(path.join(FILE_DIR, target.diskName), { force: true });
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  sendError(res, 404, "接口不存在");
}

async function serveFile(req, res, url) {
  if (url.pathname.startsWith("/files/")) {
    const id = decodeURIComponent(url.pathname.split("/")[2] || "");
    const items = await readItems();
    const item = items.find((entry) => entry.id === id && entry.kind === "file");
    if (!item) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const filePath = path.join(FILE_DIR, item.diskName);
    const safeBase = path.resolve(FILE_DIR);
    const safePath = path.resolve(filePath);
    if (!safePath.startsWith(safeBase)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    res.writeHead(200, {
      "Content-Type": item.type || "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(item.name)}`,
      "Cache-Control": "no-store"
    });
    fs.createReadStream(safePath).pipe(res);
    return;
  }

  let pathname = decodeURIComponent(url.pathname);
  if (pathname === "/") pathname = "/index.html";
  const filePath = path.join(PUBLIC_DIR, pathname);
  const safeBase = path.resolve(PUBLIC_DIR);
  const safePath = path.resolve(filePath);

  if (!safePath.startsWith(safeBase)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const stat = await fsp.stat(safePath);
    if (!stat.isFile()) throw new Error("Not a file");
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[path.extname(safePath).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-store"
    });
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
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }
    await serveFile(req, res, url);
  } catch (error) {
    sendError(res, 500, error.message || "服务器错误");
  }
});

ensureStorage().then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`一打木Note is running:`);
    console.log(`  Local:   http://localhost:${PORT}`);
    for (const address of localAddresses()) {
      console.log(`  Network: http://${address}:${PORT}`);
    }
  });
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`端口 ${PORT} 已被占用。请改用：node server.js --port 其他端口`);
    process.exit(1);
  }
  throw error;
});
