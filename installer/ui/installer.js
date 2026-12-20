(() => {
  const byId = id => document.getElementById(id);
  const mac = document.documentElement.dataset.platform === "mac";
  const send = (action, payload = {}) => {
    const message = { action, ...payload };
    if (mac) window.webkit.messageHandlers.keyline.postMessage(message);
    else window.ipc.postMessage(JSON.stringify(message));
  };
  const source = byId("source");
  const folder = byId("folder");
  const transfer = byId("transfer");
  const settings = byId("settings");
  const error = byId("error");
  const phase = byId("phase");
  const cancel = byId("cancel");
  const launch = byId("open");
  let options = { dir: "", shortcut: false };
  let state = "ready";
  let locked = false;
  let value = 0;
  let drag;

  function progress(next) {
    value = Math.min(100, Math.max(0, Math.floor(next)));
    if (value >= 50 && !phase.classList.contains("settle")) {
      phase.textContent = "收拾一下工位";
      phase.classList.add("settle");
    }
    byId("progress").setAttribute("aria-valuenow", String(value));
    byId("percent").textContent = value + "%";
    byId("fill").style.width = value + "%";
    byId("line").style.strokeDashoffset = String(100 - value);
  }

  function lock(active) {
    locked = active;
    byId("close").disabled = active;
    cancel.hidden = active;
    if (!active) cancel.disabled = false;
  }

  function show(next) {
    document.body.dataset.state = state = next;
    source.disabled = folder.disabled = state !== "ready";
    launch.disabled = false;
    lock(false);
    byId("word").textContent = state === "done" ? "开工吧，搭档" : "Keyline";
    byId("status").textContent = state === "done" ? "Keyline 已就位。开工吧，搭档" : "";
    if (state === "done") {
      launch.focus({ preventScroll: true });
    } else {
      phase.textContent = "我来报到啦";
      phase.classList.remove("settle");
      progress(0);
    }
  }

  window.keylineEvent = event => {
    switch (event.type) {
      case "config":
        if (!mac && state === "ready") {
          options.dir = event.dir;
          byId("install").disabled = byId("more").disabled = false;
        }
        break;
      case "directory":
        if (settings.open && event.dir) byId("dir").value = event.dir;
        break;
      case "locked":
      case "unlocked":
        if (state === "running") lock(event.type === "locked");
        break;
      case "progress":
        if (state === "running" && Number.isFinite(event.value)) progress(event.value);
        break;
      case "cancelled":
        if (state === "running") show("ready");
        break;
      case "done":
        if (state === "running") show("done");
        break;
      case "error":
        show(event.installed ? "done" : "ready");
        byId("errorTitle").textContent = event.installed ? "无法打开 Keyline" : "暂时无法继续";
        byId("message").textContent = event.message;
        if (!error.open) error.showModal();
        break;
    }
  };

  function install() {
    if (state !== "ready" || settings.open || error.open) return;
    show("running");
    send("install", mac ? {} : options);
  }
  function requestCancel() {
    if (state !== "running" || locked || cancel.disabled) return;
    cancel.disabled = true;
    send("cancel");
  }
  byId("ok").onclick = () => error.close();
  byId("install").onclick = install;
  cancel.onclick = requestCancel;
  launch.onclick = () => {
    launch.disabled = true;
    send("open");
  };
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || settings.open || error.open) return;
    if (drag) clearDrag();
    else if (state === "running") requestCancel();
    else send("close");
  });

  // Use only local pointer events. Dropping arbitrary files into the window is never an install.
  function clearDrag(dropped = false) {
    if (!drag) return;
    const { id, ghost } = drag;
    drag = undefined;
    if (source.hasPointerCapture(id)) source.releasePointerCapture(id);
    transfer.classList.remove("dragging", "over");
    if (!ghost) return;
    if (dropped) {
      ghost.classList.add("drop");
      ghost.addEventListener("transitionend", () => ghost.remove(), { once: true });
      setTimeout(() => ghost.remove(), 260);
    } else ghost.remove();
  }
  if (mac) {
    source.onpointerdown = event => {
      if (!event.isPrimary || event.button !== 0 || state !== "ready") return;
      const icon = source.querySelector(".icon").getBoundingClientRect();
      drag = {
        id: event.pointerId, startX: event.clientX, startY: event.clientY,
        x: icon.x + icon.width / 2, y: icon.y + icon.height / 2,
      };
      source.setPointerCapture(drag.id);
    };
    source.onpointermove = event => {
      if (drag?.id !== event.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.ghost) {
        if (Math.hypot(dx, dy) < 4) return;
        const ghost = source.querySelector(".icon").cloneNode(true);
        ghost.setAttribute("aria-hidden", "true");
        ghost.classList.add("fly");
        ghost.innerHTML = ghost.innerHTML.replaceAll("source-", "drag-");
        drag.ghost = ghost;
        document.body.append(ghost);
        transfer.classList.add("dragging");
      }
      const x = drag.x + dx, y = drag.y + dy;
      drag.ghost.style.left = x + "px";
      drag.ghost.style.top = y + "px";
      const bounds = folder.getBoundingClientRect();
      drag.over = x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
      transfer.classList.toggle("over", drag.over);
    };
    source.onpointerup = event => {
      if (drag?.id !== event.pointerId) return;
      const dropped = !drag.ghost || drag.over;
      clearDrag(dropped);
      if (dropped) install();
    };
    source.onpointercancel = source.onlostpointercapture = () => clearDrag();
    // Enter, Space and assistive technologies can perform the drag without a pointer.
    source.onclick = event => { if (event.detail === 0) install(); };
    folder.onclick = install;
  } else {
    byId("more").disabled = byId("install").disabled = true;
    byId("drag").onpointerdown = event => { if (event.button === 0) send("drag"); };
    byId("minimize").onclick = () => send("minimize");
    byId("close").onclick = () => send("close");
    byId("more").onclick = () => {
      byId("dir").value = options.dir;
      byId("shortcut").checked = options.shortcut;
      settings.showModal();
    };
    byId("browse").onclick = () => send("browse", { dir: byId("dir").value });
    byId("dismiss").onclick = () => settings.close();
    settings.querySelector("form").onsubmit = event => {
      event.preventDefault();
      const dir = byId("dir").value.trim();
      if (!dir) { byId("dir").focus(); return; }
      options = { dir, shortcut: byId("shortcut").checked };
      byId("install").title = "安装到 " + dir;
      settings.close();
    };
  }
  send("ready");
})();
