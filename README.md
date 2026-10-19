# 一打木Note

一个局域网内可用的轻量文本和文件暂存 Web 应用。文本和上传文件都会保存在本目录下的 `data` 文件夹里。

同一 Wi-Fi 或局域网里的手机、平板、另一台电脑，打开局域网地址即可互通。

## 功能

- **文本暂存** — 粘贴一段文本、链接、验证码、待办，其他设备刷新即可取走
- **双击编辑** — 双击文本卡片进入编辑框，可修改内容，也可直接选中单行复制
- **文件上传** — 支持拖拽或选择上传，最大 150 MB
- **搜索过滤** — 实时搜索文本内容、标题、文件名
- **一键复制** — 桌面和移动端均可正常复制文本到剪贴板
- **自动刷新** — 每 5 秒自动同步，跨设备实时可见
- **私密存储** — 与公开暂存完全隔离，使用 4 位密码解锁，数据单独保存
- **错误封禁** — 私密密码连续输错 3 次后封禁来源 IP，需在服务器手动解封
- **移入私密** — 公开暂存里的文本或文件可一键迁移到私密存储，也可从私密移回公开
- **标签与筛选** — 新建文本或上传文件时直接填写标签，编辑内容时也可修改，点击标签快速筛选列表

## 快速启动

需要 Node.js >= 18。

```bash
npm start
```

或者直接运行：

```bash
node server.js
```

服务默认监听 `0.0.0.0:3037`。启动后终端会显示：

- 本机地址：`http://localhost:3037`
- 局域网地址：类似 `http://192.168.x.x:3037`

如果端口被占用，可以换端口：

```bash
node server.js --port 8080
```

## 部署

### 方式一：直接运行（推荐局域网使用）

```bash
# 克隆或复制项目到目标机器
cd note

# 启动
npm start

# 后台运行（Linux/macOS）
nohup npm start > note.log 2>&1 &

# 后台运行（Windows PowerShell）
Start-Process -FilePath "node" -ArgumentList "server.js" -WindowStyle Hidden
```

### 方式二：systemd 守护进程（Linux）

创建 `/etc/systemd/system/yidamu-note.service`：

```ini
[Unit]
Description=一打木Note
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/yidamu-note
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=5
Environment=PORT=3037
Environment=MAX_BODY_BYTES=157286400

[Install]
WantedBy=multi-user.target
```

然后：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now yidamu-note
sudo systemctl status yidamu-note
```

### 方式三：PM2 守护进程

```bash
# 安装 PM2
npm install -g pm2

# 启动
pm2 start server.js --name yidamu-note

# 设置开机自启
pm2 startup
pm2 save
```

### 方式四：Docker

```dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY public/ public/
COPY server.js .
EXPOSE 3037
CMD ["node", "server.js"]
```

```bash
docker build -t yidamu-note .
docker run -d --name yidamu-note \
  -p 3037:3037 \
  -v $(pwd)/data:/app/data \
  yidamu-note
```

### 方式五：反向代理（公网访问）

如果需要通过域名或 HTTPS 访问，可搭配 Nginx 反向代理：

```nginx
server {
    listen 443 ssl;
    server_name note.example.com;

    ssl_certificate     /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    client_max_body_size 150m;

    location / {
        proxy_pass http://127.0.0.1:3037;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 300s;
    }
}
```

> 使用 HTTPS 后，浏览器 `navigator.clipboard` API 可正常工作，复制体验更佳。

## 可选配置

通过环境变量配置：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3037` | 服务监听端口 |
| `HOST` | `0.0.0.0` | 服务监听地址 |
| `MAX_BODY_BYTES` | `157286400`（150 MB） | 单次请求大小上限 |
| `PRIVATE_INITIAL_PASSWORD` | `1120` | 首次初始化私密存储时使用的 4 位密码 |
| `PRIVATE_SESSION_TTL_MS` | `43200000`（12 小时） | 私密存储解锁状态有效时长 |

示例：

```bash
# Linux/macOS
PORT=8080 MAX_BODY_BYTES=209715200 npm start

# Windows PowerShell
$env:PORT=8080; $env:MAX_BODY_BYTES=209715200; npm start
```

## 注意

- 公开暂存没有密码；私密存储首次密码为 `1120`，解锁后应尽快修改
- 私密密码连续输错 3 次会封禁来源 IP。通过 Nginx 反代时会优先读取 `X-Real-IP`
- 私密存储的密码只保存 scrypt 哈希，解锁状态使用仅服务端可读的 HttpOnly Cookie
- 浏览器上传文件会转成 Base64，实际传输大小约为原文件的 1.37 倍，建议单个文件控制在 100 MB 以内
- 公开数据保存在 `data/files/` 和 `data/items.json`，私密数据保存在 `data/private-files/` 和 `data/private-items.json`，备份时复制整个 `data` 文件夹

## 私密存储管理

查看所有已封禁 IP：

```bash
cd /root/note
node server.js --list-bans
```

解封指定 IP：

```bash
cd /root/note
node server.js --unban-ip 203.0.113.10
```

解封命令会更新 `data/security.json`，运行中的服务会在 1 秒内自动读取，不需要重启。

忘记密码时重置为新的 4 位密码：

```bash
cd /root/note
node server.js --reset-private-password 2468
```

使用 PM2 部署时，修改代码后重启：

```bash
pm2 restart yidamu-note
```
