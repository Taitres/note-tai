const state = {
  items: [],
  uploading: false,
  query: ""
};

const els = {
  status: document.querySelector("#status"),
  textForm: document.querySelector("#textForm"),
  textInput: document.querySelector("#textInput"),
  titleInput: document.querySelector("#titleInput"),
  fileInput: document.querySelector("#fileInput"),
  dropZone: document.querySelector("#dropZone"),
  dropTitle: document.querySelector("#dropTitle"),
  dropCopy: document.querySelector("#dropCopy"),
  uploadProgress: document.querySelector("#uploadProgress"),
  uploadProgressFill: document.querySelector("#uploadProgressFill"),
  refreshButton: document.querySelector("#refreshButton"),
  searchInput: document.querySelector("#searchInput"),
  items: document.querySelector("#items"),
  countLabel: document.querySelector("#countLabel"),
  lastSync: document.querySelector("#lastSync"),
  emptyTemplate: document.querySelector("#emptyTemplate"),
  toastRegion: document.querySelector("#toastRegion")
};

function setStatus(text, mode = "") {
  els.status.textContent = text;
  els.status.className = `status ${mode}`.trim();
}

function notify(message, mode = "info") {
  const toast = document.createElement("div");
  toast.className = `toast ${mode}`;
  toast.textContent = message;
  els.toastRegion.append(toast);
  window.setTimeout(() => toast.classList.add("show"), 20);
  window.setTimeout(() => {
    toast.classList.remove("show");
    toast.addEventListener("transitionend", () => toast.remove(), { once: true });
  }, 2800);
}

function setUploadProgress(percent, label) {
  const value = Math.max(0, Math.min(100, percent));
  els.uploadProgress.hidden = false;
  els.uploadProgressFill.style.width = `${value}%`;
  els.dropTitle.textContent = label;
  els.dropCopy.textContent = `上传进度 ${Math.round(value)}%`;
}

function resetUploadProgress() {
  els.uploadProgress.hidden = true;
  els.uploadProgressFill.style.width = "0%";
  els.dropTitle.textContent = "选择或拖入文件";
  els.dropCopy.textContent = "上传后，同一网络里的其他设备刷新页面即可下载";
}

function formatTime(value) {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(value));
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let size = bytes / 1024;
  let unit = units.shift();
  while (size >= 1024 && units.length) {
    size /= 1024;
    unit = units.shift();
  }
  return `${size.toFixed(size >= 10 ? 1 : 2)} ${unit}`;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    ...options
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || "请求失败");
  }
  return payload;
}

async function loadItems() {
  try {
    const payload = await api("/api/items");
    state.items = payload.items || [];
    render();
    setStatus("已连接", "online");
    els.lastSync.textContent = `同步于 ${new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
  } catch (error) {
    setStatus("离线", "error");
    els.lastSync.textContent = error.message;
  }
}

function render() {
  const q = state.query.toLowerCase().trim();
  const filtered = q
    ? state.items.filter((item) => {
        if (item.kind === "file") return item.name.toLowerCase().includes(q);
        return (item.text || "").toLowerCase().includes(q) || (item.title || "").toLowerCase().includes(q);
      })
    : state.items;

  els.countLabel.textContent = q
    ? `${filtered.length} / ${state.items.length} 条暂存`
    : `${state.items.length} 条暂存`;
  els.items.replaceChildren();

  if (!filtered.length) {
    els.items.append(els.emptyTemplate.content.cloneNode(true));
    return;
  }

  for (const item of filtered) {
    els.items.append(item.kind === "file" ? renderFile(item) : renderText(item));
  }
}

function itemShell(item, kindLabel) {
  const article = document.createElement("article");
  article.className = "item";
  article.dataset.id = item.id;

  const head = document.createElement("div");
  head.className = "item-head";

  const title = document.createElement("div");
  title.className = "item-title";
  title.innerHTML = `
    <span class="kind">${kindLabel}</span>
    <strong></strong>
    <span class="meta">${formatTime(item.createdAt)}</span>
  `;
  title.querySelector("strong").textContent = item.kind === "file" ? item.name : item.title || "文本暂存";

  const actions = document.createElement("div");
  actions.className = "item-actions";

  const deleteButton = document.createElement("button");
  deleteButton.className = "danger";
  deleteButton.type = "button";
  deleteButton.textContent = "删除";
  deleteButton.addEventListener("click", () => deleteItem(item.id));
  actions.append(deleteButton);

  head.append(title, actions);
  article.append(head);
  return { article, actions };
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0";
    document.body.append(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    let ok = false;
    try { ok = document.execCommand("copy"); } catch {}
    ta.remove();
    return ok;
  }
}

function renderText(item) {
  const { article, actions } = itemShell(item, "TEXT");

  const content = document.createElement("p");
  content.className = "text-content";
  content.textContent = item.text;

  const copyButton = document.createElement("button");
  copyButton.className = "secondary";
  copyButton.type = "button";
  copyButton.textContent = "复制";
  copyButton.addEventListener("click", async () => {
    const ok = await copyText(item.text);
    if (ok) {
      copyButton.textContent = "已复制";
      notify("文本已复制到剪贴板", "success");
    } else {
      copyButton.textContent = "复制失败";
      notify("复制失败，请手动复制", "error");
    }
    setTimeout(() => {
      copyButton.textContent = "复制";
    }, 1200);
  });

  actions.prepend(copyButton);
  article.append(content);
  return article;
}

function renderFile(item) {
  const { article, actions } = itemShell(item, "FILE");

  const row = document.createElement("div");
  row.className = "file-row";
  row.innerHTML = `
    <div class="file-icon">↓</div>
    <div>
      <strong></strong>
      <div class="meta"></div>
    </div>
  `;
  row.querySelector("strong").textContent = item.name;
  row.querySelector(".meta").textContent = `${formatSize(item.size)} · ${item.type || "未知类型"}`;

  const link = document.createElement("a");
  link.href = item.url;
  link.textContent = "下载";
  link.addEventListener("click", () => {
    notify(`已开始下载：${item.name}`, "success");
  });

  actions.prepend(link);
  article.append(row);
  return article;
}

async function deleteItem(id) {
  await api(`/api/items/${encodeURIComponent(id)}`, { method: "DELETE" });
  notify("暂存已删除", "success");
  await loadItems();
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
    reader.onprogress = (event) => {
      if (event.lengthComputable) {
        setUploadProgress((event.loaded / event.total) * 60, `正在读取：${file.name}`);
      }
    };
    reader.readAsDataURL(file);
  });
}

async function uploadFiles(files) {
  const list = [...files];
  if (!list.length) return;

  state.uploading = true;
  setStatus("上传中", "online");
  notify(`开始上传 ${list.length} 个文件`, "info");

  try {
    for (let index = 0; index < list.length; index += 1) {
      const file = list[index];
      const prefix = list.length > 1 ? `${index + 1}/${list.length} ` : "";
      setUploadProgress(5, `${prefix}准备上传：${file.name}`);
      const data = await fileToBase64(file);
      setUploadProgress(75, `${prefix}正在保存：${file.name}`);
      await api("/api/file", {
        method: "POST",
        body: JSON.stringify({
          name: file.name,
          type: file.type || "application/octet-stream",
          data
        })
      });
      setUploadProgress(100, `${prefix}上传完成：${file.name}`);
    }
    notify("文件上传完成", "success");
    await loadItems();
  } catch (error) {
    setStatus("上传失败", "error");
    notify(error.message, "error");
  } finally {
    state.uploading = false;
    els.fileInput.value = "";
    window.setTimeout(resetUploadProgress, 700);
  }
}

els.textForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = els.textInput.value.trim();
  if (!text) return;

  try {
    await api("/api/text", {
      method: "POST",
      body: JSON.stringify({
        title: els.titleInput.value,
        text
      })
    });
    els.textInput.value = "";
    els.titleInput.value = "";
    notify("文本已暂存", "success");
    await loadItems();
  } catch (error) {
    notify(error.message, "error");
  }
});

els.fileInput.addEventListener("change", () => uploadFiles(els.fileInput.files));
els.searchInput.addEventListener("input", () => {
  state.query = els.searchInput.value;
  render();
});
els.refreshButton.addEventListener("click", () => {
  loadItems();
  notify("正在刷新列表", "info");
});

for (const eventName of ["dragenter", "dragover"]) {
  els.dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    els.dropZone.classList.add("dragging");
  });
}

for (const eventName of ["dragleave", "drop"]) {
  els.dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    els.dropZone.classList.remove("dragging");
  });
}

els.dropZone.addEventListener("drop", (event) => {
  uploadFiles(event.dataTransfer.files);
});

loadItems();
setInterval(() => {
  if (!state.uploading) loadItems();
}, 5000);
