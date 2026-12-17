let nextModalId = 0;

export function createModal({ title, description, content, actions = [], size = "regular", onCancel }) {
  const dialog = document.createElement("dialog");
  dialog.className = "keyline-modal";
  dialog.dataset.size = size;

  const id = `keyline-modal-${++nextModalId}`;
  const heading = document.createElement("header");
  heading.className = "keyline-modal-heading";
  const titleNode = document.createElement("h2");
  titleNode.className = "keyline-modal-title";
  titleNode.id = `${id}-title`;
  titleNode.textContent = title;
  heading.append(titleNode);
  dialog.setAttribute("aria-labelledby", titleNode.id);
  if (description) {
    const descriptionNode = document.createElement("p");
    descriptionNode.className = "keyline-modal-description";
    descriptionNode.id = `${id}-description`;
    descriptionNode.textContent = description;
    heading.append(descriptionNode);
    dialog.setAttribute("aria-describedby", descriptionNode.id);
  }
  dialog.append(heading);

  if (content) {
    const body = document.createElement("div");
    body.className = "keyline-modal-body";
    body.append(...(Array.isArray(content) ? content : [content]));
    dialog.append(body);
  }
  if (actions.length) {
    const footer = document.createElement("footer");
    footer.className = "keyline-modal-actions";
    footer.append(...actions);
    dialog.append(footer);
  }

  function requestCancel(event) {
    event.preventDefault();
    if (onCancel) onCancel();
    else dialog.close();
  }
  dialog.addEventListener("cancel", requestCancel);
  dialog.addEventListener("keydown", (event) => {
    // Consume Escape before the extension bridge handles navigation.
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
    requestCancel(event);
  });
  return dialog;
}

function createAction(label, variant) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "keyline-button";
  button.dataset.variant = variant;
  button.textContent = label;
  return button;
}

export function createConfirmModal({
  title, description, content, confirmLabel, cancelLabel, onConfirm, onCancel,
}) {
  const resolvedCancelLabel = cancelLabel ?? (
    typeof document !== "undefined" && document.documentElement?.lang?.toLowerCase().startsWith("en")
      ? "Cancel"
      : "取消"
  );
  const cancelButton = createAction(resolvedCancelLabel, "text");
  const confirmButton = createAction(confirmLabel, "filled");
  cancelButton.autofocus = true;

  function requestCancel() {
    if (cancelButton.disabled) return;
    if (onCancel) onCancel();
    else dialog.close();
  }

  const dialog = createModal({
    title, description, content, size: "compact",
    actions: [cancelButton, confirmButton],
    onCancel: requestCancel,
  });
  cancelButton.addEventListener("click", requestCancel);
  confirmButton.addEventListener("click", onConfirm);
  return { dialog, cancelButton, confirmButton };
}
