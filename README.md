# Sync Stash

一个局域网内可用的轻量文本和文件暂存 Web 应用。文本和上传文件都会保存在本目录下的 `data` 文件夹里。

## 启动

```powershell
npm start
```

也可以直接运行：

```powershell
node server.js
```

服务默认监听 `0.0.0.0:3000`。启动后终端会显示：

- 本机地址：`http://localhost:3000`
- 局域网地址：类似 `http://192.168.x.x:3000`

同一 Wi-Fi 或局域网里的手机、平板、另一台电脑，打开局域网地址即可互通。

如果 `3000` 被占用，可以换端口：

```powershell
node server.js --port 3037
```

## 可选配置

```powershell
$env:PORT=8080
$env:MAX_BODY_BYTES=209715200
npm start
```

`MAX_BODY_BYTES` 是单次请求大小上限，默认约 120 MB。浏览器上传文件会转成 Base64，请尽量把单个文件控制在几十 MB 以内。

## 注意

这个应用默认没有账号和密码，适合可信局域网临时中转。不要直接暴露到公网。
