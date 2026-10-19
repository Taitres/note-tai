class ApiError extends Error {
  constructor(message, status, payload) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = payload?.code || "";
    this.payload = payload;
  }
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(path, {
    ...options,
    headers
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(payload.error || "请求失败", response.status, payload);
  }
  return payload;
}

const toastRegion = document.querySelector("#toastRegion");

function notify(message, mode = "info") {
  const toast = document.createElement("div");
  toast.className = `toast ${mode}`;
  toast.textContent = message;
  toastRegion.append(toast);
  window.setTimeout(() => toast.classList.add("show"), 20);
  window.setTimeout(() => {
    toast.classList.remove("show");
    toast.addEventListener("transitionend", () => toast.remove(), { once: true });
  }, 2800);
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
    try {
      ok = document.execCommand("copy");
    } catch {}
    ta.remove();
    return ok;
  }
}

function getElement(id) {
  const element = document.getElementById(id);
  if (!element) throw new Error(`页面缺少元素 #${id}`);
  return element;
}

class StashView {
  constructor(options) {
    this.apiBase = options.apiBase;
    this.isPrivate = Boolean(options.isPrivate);
    this.onLocked = options.onLocked || (() => {});
    this.state = {
      items: [],
      uploading: false,
      query: "",
      activeTag: "",
      editingId: null,
      editingDraft: "",
      editingTagsDraft: "",
      focusEditor: false
    };
    this.els = {
      status: getElement(options.ids.status),
      textForm: getElement(options.ids.textForm),
      textInput: getElement(options.ids.textInput),
      tagsInput: getElement(options.ids.tagsInput),
      fileInput: getElement(options.ids.fileInput),
      dropZone: getElement(options.ids.dropZone),
      dropTitle: getElement(options.ids.dropTitle),
      dropCopy: getElement(options.ids.dropCopy),
      uploadProgress: getElement(options.ids.uploadProgress),
      uploadProgressFill: getElement(options.ids.uploadProgressFill),
      refreshButton: getElement(options.ids.refreshButton),
      searchInput: getElement(options.ids.searchInput),
      tagFilter: getElement(options.ids.tagFilter),
      items: getElement(options.ids.items),
      countLabel: getElement(options.ids.countLabel),
      lastSync: getElement(options.ids.lastSync),
      emptyTemplate: getElement(options.ids.emptyTemplate)
    };
    this.bindEvents();
  }

  setStatus(text, mode = "") {
    this.els.status.textContent = text;
    this.els.status.className = `status ${mode}`.trim();
  }

  setUploadProgress(percent, label) {
    const value = Math.max(0, Math.min(100, percent));
    this.els.uploadProgress.hidden = false;
    this.els.uploadProgressFill.style.width = `${value}%`;
    this.els.dropTitle.textContent = label;
    this.els.dropCopy.textContent = `上传进度 ${Math.round(value)}%`;
  }

  resetUploadProgress() {
    this.els.uploadProgress.hidden = true;
    this.els.uploadProgressFill.style.width = "0%";
    this.els.dropTitle.textContent = this.isPrivate ? "选择或拖入私密文件" : "选择或拖入文件";
    this.els.dropCopy.textContent = this.isPrivate
      ? "上方标签会一并保存，仅解锁后的当前浏览器可以查看"
      : "上方标签会一并保存，其他设备刷新页面后即可下载";
  }

  clear() {
    this.state.items = [];
    this.state.query = "";
    this.state.activeTag = "";
    this.state.editingId = null;
    this.state.editingDraft = "";
    this.state.editingTagsDraft = "";
    this.els.searchInput.value = "";
    this.render();
    this.els.countLabel.textContent = this.isPrivate ? "0 条私密暂存" : "0 条暂存";
    this.els.lastSync.textContent = "尚未同步";
  }

  async loadItems() {
    try {
      const payload = await api(`${this.apiBase}/items`);
      this.state.items = payload.items || [];
      this.render();
      this.setStatus(this.isPrivate ? "已解锁" : "已连接", "online");
      this.els.lastSync.textContent = `同步于 ${new Date().toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      })}`;
    } catch (error) {
      if (this.isPrivate && error.status === 401) {
        this.onLocked(error);
        return;
      }
      this.setStatus(this.isPrivate ? "读取失败" : "离线", "error");
      this.els.lastSync.textContent = error.message;
    }
  }

  autosize(el) {
    el.style.height = "auto";
    el.style.height = `${Math.max(el.scrollHeight, 120)}px`;
  }

  splitTags(value) {
    const tags = [];
    const seen = new Set();
    for (const entry of String(value || "").split(/[,，]/)) {
      const tag = entry.trim().replace(/^#+/, "").replace(/\s+/g, " ").slice(0, 16);
      const key = tag.toLocaleLowerCase();
      if (!tag || seen.has(key)) continue;
      seen.add(key);
      tags.push(tag);
      if (tags.length >= 8) break;
    }
    return tags;
  }

  createTagsEditor(item) {
    const label = document.createElement("label");
    label.className = "edit-tags-field";
    const text = document.createElement("span");
    text.textContent = "标签";
    const input = document.createElement("input");
    input.className = "edit-tags-input";
    input.type = "text";
    input.maxLength = 160;
    input.placeholder = "标签，可选，用逗号分隔，最多 8 个";
    input.value = this.state.editingTagsDraft;
    input.addEventListener("input", () => {
      this.state.editingTagsDraft = input.value;
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        this.cancelEdit();
      } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        this.saveEdit(item);
      }
    });
    label.append(text, input);
    return label;
  }

  isEditDirty(item) {
    if (!item) return false;
    const currentTags = this.splitTags(this.state.editingTagsDraft);
    const originalTags = item.tags || [];
    const tagsChanged =
      currentTags.length !== originalTags.length ||
      currentTags.some((tag, index) => tag !== originalTags[index]);
    if (item.kind !== "text") return tagsChanged;
    return tagsChanged || String(this.state.editingDraft || "") !== String(item.text || "");
  }

  beginEdit(item) {
    this.state.editingId = item.id;
    this.state.editingDraft = item.kind === "text" ? item.text : "";
    this.state.editingTagsDraft = (item.tags || []).join(", ");
    this.state.focusEditor = true;
    this.render();
  }

  cancelEdit() {
    this.state.editingId = null;
    this.state.editingDraft = "";
    this.state.editingTagsDraft = "";
    this.render();
  }

  setActiveTag(tag) {
    this.state.activeTag = this.state.activeTag === tag ? "" : tag;
    this.render();
  }

  async saveEdit(item) {
    const payload = {
      tags: this.splitTags(this.state.editingTagsDraft)
    };
    if (item.kind === "text") {
      const text = String(this.state.editingDraft || "").trim();
      if (!text) {
        notify("文本不能为空", "error");
        return;
      }
      payload.text = text;
    }

    try {
      await api(`${this.apiBase}/items/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        body: JSON.stringify(payload)
      });
      this.state.editingId = null;
      this.state.editingDraft = "";
      this.state.editingTagsDraft = "";
      notify(item.kind === "text" ? "内容和标签已更新" : "标签已更新", "success");
      await this.loadItems();
    } catch (error) {
      this.handleActionError(error);
    }
  }

  handleActionError(error) {
    if (this.isPrivate && error.status === 401) {
      this.onLocked(error);
      return;
    }
    notify(error.message, "error");
  }

  renderTagFilter() {
    const tagCounts = new Map();
    for (const item of this.state.items) {
      for (const tag of item.tags || []) {
        const key = tag.toLocaleLowerCase();
        const current = tagCounts.get(key);
        if (current) current.count += 1;
        else tagCounts.set(key, { label: tag, count: 1 });
      }
    }

    this.els.tagFilter.replaceChildren();
    if (!tagCounts.size) {
      this.state.activeTag = "";
      this.els.tagFilter.hidden = true;
      return;
    }

    if (
      this.state.activeTag &&
      !tagCounts.has(this.state.activeTag.toLocaleLowerCase())
    ) {
      this.state.activeTag = "";
    }
    this.els.tagFilter.hidden = false;

    const allButton = document.createElement("button");
    allButton.type = "button";
    allButton.className = `tag-filter-chip${this.state.activeTag ? "" : " is-active"}`;
    allButton.textContent = `全部 ${this.state.items.length}`;
    allButton.setAttribute("aria-pressed", String(!this.state.activeTag));
    allButton.addEventListener("click", () => {
      this.state.activeTag = "";
      this.render();
    });
    this.els.tagFilter.append(allButton);

    const sorted = [...tagCounts.values()].sort((left, right) =>
      left.label.localeCompare(right.label, "zh-CN")
    );
    for (const tag of sorted) {
      const button = document.createElement("button");
      button.type = "button";
      const active = this.state.activeTag.toLocaleLowerCase() === tag.label.toLocaleLowerCase();
      button.className = `tag-filter-chip${active ? " is-active" : ""}`;
      button.textContent = `#${tag.label} ${tag.count}`;
      button.setAttribute("aria-pressed", String(active));
      button.addEventListener("click", () => this.setActiveTag(tag.label));
      this.els.tagFilter.append(button);
    }
  }

  render() {
    if (this.state.editingId && !this.state.items.some((item) => item.id === this.state.editingId)) {
      this.state.editingId = null;
      this.state.editingDraft = "";
      this.state.editingTagsDraft = "";
    }

    this.renderTagFilter();
    const q = this.state.query.toLowerCase().trim();
    const activeTag = this.state.activeTag.toLocaleLowerCase();
    const tagFiltered = activeTag
      ? this.state.items.filter((item) =>
          (item.tags || []).some((tag) => tag.toLocaleLowerCase() === activeTag)
        )
      : this.state.items;
    const filtered = q
      ? tagFiltered.filter((item) => {
          if (item.id === this.state.editingId) return true;
          const tagText = (item.tags || []).join(" ").toLocaleLowerCase();
          if (item.kind === "file") {
            return item.name.toLowerCase().includes(q) || tagText.includes(q);
          }
          return (
            (item.text || "").toLowerCase().includes(q) ||
            (item.title || "").toLowerCase().includes(q) ||
            tagText.includes(q)
          );
        })
      : tagFiltered;

    const unit = this.isPrivate ? "条私密暂存" : "条暂存";
    this.els.countLabel.textContent = q || this.state.activeTag
      ? `${filtered.length} / ${this.state.items.length} ${unit}`
      : `${this.state.items.length} ${unit}`;
    this.els.items.replaceChildren();

    if (!filtered.length) {
      this.els.items.append(this.els.emptyTemplate.content.cloneNode(true));
      return;
    }

    for (const item of filtered) {
      this.els.items.append(item.kind === "file" ? this.renderFile(item) : this.renderText(item));
    }

    const editor = this.els.items.querySelector(".item-editor");
    if (editor) {
      this.autosize(editor);
    }
    if (this.state.focusEditor) {
      (editor || this.els.items.querySelector(".edit-tags-input"))?.focus();
      this.state.focusEditor = false;
    }
  }

  itemShell(item, kindLabel) {
    const article = document.createElement("article");
    article.className = `item${this.isPrivate ? " private-item" : ""}`;
    article.dataset.id = item.id;

    const head = document.createElement("div");
    head.className = "item-head";

    const title = document.createElement("div");
    title.className = "item-title";
    title.innerHTML = `
      <span class="kind">${kindLabel}</span>
      <strong></strong>
      <span class="meta"></span>
    `;
    title.querySelector("strong").textContent =
      item.kind === "file" ? item.name : item.title || "文本暂存";
    title.querySelector(".meta").textContent = formatTime(item.updatedAt || item.createdAt);

    const actions = document.createElement("div");
    actions.className = "item-actions";

    const moveButton = document.createElement("button");
    moveButton.className = "secondary";
    moveButton.type = "button";
    moveButton.textContent = this.isPrivate ? "移回公开" : "移入私密";
    moveButton.addEventListener("click", () => this.moveItem(item.id));

    const deleteButton = document.createElement("button");
    deleteButton.className = "danger";
    deleteButton.type = "button";
    deleteButton.textContent = "删除";
    deleteButton.addEventListener("click", () => this.deleteItem(item.id));
    actions.append(moveButton, deleteButton);

    head.append(title, actions);
    article.append(head);

    if (item.tags?.length) {
      const tags = document.createElement("div");
      tags.className = "item-tags";
      for (const tag of item.tags) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "item-tag";
        chip.textContent = `#${tag}`;
        chip.title = `筛选标签：${tag}`;
        chip.addEventListener("click", () => this.setActiveTag(tag));
        tags.append(chip);
      }
      article.append(tags);
    }

    return { article, actions };
  }

  renderText(item) {
    const { article, actions } = this.itemShell(item, this.isPrivate ? "PRIVATE TEXT" : "TEXT");
    const editing = this.state.editingId === item.id;

    if (editing) {
      article.classList.add("editing");

      const editor = document.createElement("textarea");
      editor.className = "item-editor";
      editor.value = this.state.editingDraft;
      editor.setAttribute("aria-label", "编辑文本");
      editor.addEventListener("input", () => {
        this.state.editingDraft = editor.value;
        this.autosize(editor);
      });
      editor.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          this.cancelEdit();
        } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          this.saveEdit(item);
        }
      });

      const hint = document.createElement("p");
      hint.className = "edit-hint";
      hint.textContent = "可直接选中单行复制 · Ctrl+Enter 保存 · Esc 取消";

      const saveButton = document.createElement("button");
      saveButton.type = "button";
      saveButton.textContent = "保存";
      saveButton.addEventListener("click", () => this.saveEdit(item));

      const cancelButton = document.createElement("button");
      cancelButton.className = "secondary";
      cancelButton.type = "button";
      cancelButton.textContent = "取消";
      cancelButton.addEventListener("click", () => this.cancelEdit());

      actions.prepend(saveButton, cancelButton);
      article.append(editor, this.createTagsEditor(item), hint);
      return article;
    }

    const content = document.createElement("p");
    content.className = "text-content";
    content.textContent = item.text;
    content.title = "双击编辑，方便修改或复制单行";

    article.addEventListener("dblclick", (event) => {
      if (event.target.closest("button, a, input, textarea, form")) return;
      event.preventDefault();
      this.beginEdit(item);
    });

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

    const editButton = document.createElement("button");
    editButton.className = "secondary";
    editButton.type = "button";
    editButton.textContent = "编辑";
    editButton.addEventListener("click", () => this.beginEdit(item));

    actions.prepend(editButton, copyButton);
    article.append(content);
    return article;
  }

  renderFile(item) {
    const { article, actions } = this.itemShell(item, this.isPrivate ? "PRIVATE FILE" : "FILE");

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

    if (this.state.editingId === item.id) {
      article.classList.add("editing");

      const saveButton = document.createElement("button");
      saveButton.type = "button";
      saveButton.textContent = "保存";
      saveButton.addEventListener("click", () => this.saveEdit(item));

      const cancelButton = document.createElement("button");
      cancelButton.className = "secondary";
      cancelButton.type = "button";
      cancelButton.textContent = "取消";
      cancelButton.addEventListener("click", () => this.cancelEdit());

      actions.prepend(saveButton, cancelButton);
      article.append(row, this.createTagsEditor(item));
      return article;
    }

    const editButton = document.createElement("button");
    editButton.className = "secondary";
    editButton.type = "button";
    editButton.textContent = "编辑";
    editButton.addEventListener("click", () => this.beginEdit(item));

    actions.prepend(link, editButton);
    article.append(row);
    return article;
  }

  async deleteItem(id) {
    try {
      await api(`${this.apiBase}/items/${encodeURIComponent(id)}`, { method: "DELETE" });
      notify("暂存已删除", "success");
      await this.loadItems();
    } catch (error) {
      this.handleActionError(error);
    }
  }

  async moveItem(id) {
    const path = this.isPrivate
      ? `${this.apiBase}/items/${encodeURIComponent(id)}/move-to-public`
      : `${this.apiBase}/items/${encodeURIComponent(id)}/move-to-private`;
    try {
      await api(path, { method: "POST" });
      notify(this.isPrivate ? "已移回公开暂存" : "已移入私密存储", "success");
      await this.loadItems();
    } catch (error) {
      this.handleActionError(error);
    }
  }

  fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
      reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
      reader.onprogress = (event) => {
        if (event.lengthComputable) {
          this.setUploadProgress((event.loaded / event.total) * 60, `正在读取：${file.name}`);
        }
      };
      reader.readAsDataURL(file);
    });
  }

  async uploadFiles(files) {
    const list = [...files];
    if (!list.length) return;

    this.state.uploading = true;
    const uploadTags = this.splitTags(this.els.tagsInput.value);
    this.setStatus("上传中", "online");
    notify(`开始上传 ${list.length} 个文件`, "info");

    try {
      for (let index = 0; index < list.length; index += 1) {
        const file = list[index];
        const prefix = list.length > 1 ? `${index + 1}/${list.length} ` : "";
        this.setUploadProgress(5, `${prefix}准备上传：${file.name}`);
        const data = await this.fileToBase64(file);
        this.setUploadProgress(75, `${prefix}正在保存：${file.name}`);
        await api(`${this.apiBase}/file`, {
          method: "POST",
          body: JSON.stringify({
            name: file.name,
            type: file.type || "application/octet-stream",
            data,
            tags: uploadTags
          })
        });
        this.setUploadProgress(100, `${prefix}上传完成：${file.name}`);
      }
      notify("文件上传完成", "success");
      this.els.tagsInput.value = "";
      await this.loadItems();
    } catch (error) {
      this.setStatus("上传失败", "error");
      this.handleActionError(error);
    } finally {
      this.state.uploading = false;
      this.els.fileInput.value = "";
      window.setTimeout(() => this.resetUploadProgress(), 700);
    }
  }

  bindEvents() {
    this.els.textForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const text = this.els.textInput.value.trim();
      if (!text) return;

      try {
        await api(`${this.apiBase}/text`, {
          method: "POST",
          body: JSON.stringify({
            tags: this.splitTags(this.els.tagsInput.value),
            text
          })
        });
        this.els.textInput.value = "";
        this.els.tagsInput.value = "";
        notify("文本已暂存", "success");
        await this.loadItems();
      } catch (error) {
        this.handleActionError(error);
      }
    });

    this.els.fileInput.addEventListener("change", () => this.uploadFiles(this.els.fileInput.files));
    this.els.searchInput.addEventListener("input", () => {
      this.state.query = this.els.searchInput.value;
      this.render();
    });
    this.els.refreshButton.addEventListener("click", () => {
      if (this.state.editingId) {
        notify("请先保存或取消当前编辑", "info");
        return;
      }
      this.loadItems();
      notify("正在刷新列表", "info");
    });

    document.addEventListener("pointerdown", (event) => {
      if (!this.state.editingId) return;
      const article = this.els.items.querySelector(`article[data-id="${this.state.editingId}"]`);
      if (article && article.contains(event.target)) return;
      const original = this.state.items.find((item) => item.id === this.state.editingId);
      if (original && !this.isEditDirty(original)) {
        this.cancelEdit();
      }
    });

    for (const eventName of ["dragenter", "dragover"]) {
      this.els.dropZone.addEventListener(eventName, (event) => {
        event.preventDefault();
        this.els.dropZone.classList.add("dragging");
      });
    }

    for (const eventName of ["dragleave", "drop"]) {
      this.els.dropZone.addEventListener(eventName, (event) => {
        event.preventDefault();
        this.els.dropZone.classList.remove("dragging");
      });
    }

    this.els.dropZone.addEventListener("drop", (event) => {
      this.uploadFiles(event.dataTransfer.files);
    });
  }
}

const publicViewElement = getElement("publicView");
const privateViewElement = getElement("privateView");
const privateGate = getElement("privateGate");
const privateWorkspace = getElement("privateWorkspace");
const privateGateMessage = getElement("privateGateMessage");
const privateUnlockForm = getElement("privateUnlockForm");
const privatePassword = getElement("privatePassword");
const privatePasswordForm = getElement("privatePasswordForm");
const currentPassword = getElement("currentPassword");
const newPassword = getElement("newPassword");
const privateLockButton = getElement("privateLockButton");
const tabs = [...document.querySelectorAll(".storage-tab")];

const publicStash = new StashView({
  apiBase: "/api",
  isPrivate: false,
  ids: {
    status: "status",
    textForm: "textForm",
    textInput: "textInput",
    tagsInput: "tagsInput",
    fileInput: "fileInput",
    dropZone: "dropZone",
    dropTitle: "dropTitle",
    dropCopy: "dropCopy",
    uploadProgress: "uploadProgress",
    uploadProgressFill: "uploadProgressFill",
    refreshButton: "refreshButton",
    searchInput: "searchInput",
    tagFilter: "tagFilter",
    items: "items",
    countLabel: "countLabel",
    lastSync: "lastSync",
    emptyTemplate: "emptyTemplate"
  }
});

let privateStash;
privateStash = new StashView({
  apiBase: "/api/private",
  isPrivate: true,
  onLocked: () => privateController.showLocked("私密会话已失效，请重新输入密码。"),
  ids: {
    status: "privateStatus",
    textForm: "privateTextForm",
    textInput: "privateTextInput",
    tagsInput: "privateTagsInput",
    fileInput: "privateFileInput",
    dropZone: "privateDropZone",
    dropTitle: "privateDropTitle",
    dropCopy: "privateDropCopy",
    uploadProgress: "privateUploadProgress",
    uploadProgressFill: "privateUploadProgressFill",
    refreshButton: "privateRefreshButton",
    searchInput: "privateSearchInput",
    tagFilter: "privateTagFilter",
    items: "privateItems",
    countLabel: "privateCountLabel",
    lastSync: "privateLastSync",
    emptyTemplate: "privateEmptyTemplate"
  }
});

const privateController = {
  unlocked: false,

  showLocked(message = "", mode = "") {
    this.unlocked = false;
    privateGate.hidden = false;
    privateWorkspace.hidden = true;
    privateGateMessage.textContent = message;
    privateGateMessage.className = `gate-message ${mode}`.trim();
    privatePassword.value = "";
    privateStash.clear();
    privatePassword.focus();
  },

  showUnlocked() {
    this.unlocked = true;
    privateGate.hidden = true;
    privateWorkspace.hidden = false;
    privateGateMessage.textContent = "";
    privateGateMessage.className = "gate-message";
  },

  async checkSession() {
    try {
      const payload = await api("/api/private/session");
      if (payload.unlocked) {
        this.showUnlocked();
        await privateStash.loadItems();
      } else {
        this.showLocked();
      }
    } catch (error) {
      if (error.code === "IP_BANNED") {
        this.showLocked(error.message, "error");
      } else {
        this.showLocked(error.message, "error");
      }
    }
  },

  async unlock(password) {
    try {
      await api("/api/private/unlock", {
        method: "POST",
        body: JSON.stringify({ password })
      });
      this.showUnlocked();
      privatePassword.value = "";
      notify("私密存储已解锁", "success");
      await privateStash.loadItems();
    } catch (error) {
      const remaining = error.payload?.remainingAttempts;
      const message =
        error.code === "PRIVATE_PASSWORD_INVALID" && Number.isInteger(remaining)
          ? `密码错误，还可以尝试 ${remaining} 次。`
          : error.message;
      this.showLocked(message, "error");
    }
  },

  async lock() {
    try {
      await api("/api/private/lock", { method: "POST" });
    } catch {}
    this.showLocked("私密存储已锁定。");
    notify("私密存储已锁定", "info");
  }
};

privateUnlockForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = privatePassword.value;
  if (!/^\d{4}$/.test(password)) {
    privateGateMessage.textContent = "请输入 4 位数字密码。";
    privateGateMessage.className = "gate-message error";
    privatePassword.focus();
    return;
  }
  const button = privateUnlockForm.querySelector("button");
  button.disabled = true;
  button.textContent = "验证中";
  try {
    await privateController.unlock(password);
  } finally {
    button.disabled = false;
    button.textContent = "解锁";
  }
});

privatePasswordForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const current = currentPassword.value;
  const next = newPassword.value;
  if (!/^\d{4}$/.test(current) || !/^\d{4}$/.test(next)) {
    notify("当前密码和新密码都必须是 4 位数字", "error");
    return;
  }

  const button = privatePasswordForm.querySelector("button");
  button.disabled = true;
  button.textContent = "更新中";
  try {
    await api("/api/private/password", {
      method: "POST",
      body: JSON.stringify({ currentPassword: current, newPassword: next })
    });
    currentPassword.value = "";
    newPassword.value = "";
    privatePasswordForm.closest("details").open = false;
    notify("私密密码已更新", "success");
  } catch (error) {
    notify(error.message, "error");
  } finally {
    button.disabled = false;
    button.textContent = "更新密码";
  }
});

privateLockButton.addEventListener("click", () => privateController.lock());

function switchView(name) {
  const isPrivate = name === "private";
  publicViewElement.hidden = isPrivate;
  privateViewElement.hidden = !isPrivate;
  for (const tab of tabs) {
    const active = tab.dataset.view === name;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
  }
  if (isPrivate) {
    privateController.checkSession();
  } else if (!publicStash.state.uploading) {
    publicStash.loadItems();
  }
}

for (const tab of tabs) {
  tab.addEventListener("click", () => switchView(tab.dataset.view));
}

publicStash.loadItems();
privateStash.render();

setInterval(() => {
  if (publicViewElement.hidden) return;
  if (!publicStash.state.uploading && !publicStash.state.editingId) {
    publicStash.loadItems();
  }
}, 5000);

setInterval(() => {
  if (privateViewElement.hidden || !privateController.unlocked) return;
  if (!privateStash.state.uploading && !privateStash.state.editingId) {
    privateStash.loadItems();
  }
}, 5000);
