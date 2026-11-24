export interface ModalOptions {
  title: string;
  description?: string;
  content?: Node | Node[];
  actions?: Node[];
  size?: "regular" | "compact";
  onCancel?: () => void;
}

export interface ConfirmModalOptions extends Pick<ModalOptions, "title" | "description" | "content" | "onCancel"> {
  cancelLabel?: string;
  confirmLabel: string;
  onConfirm: () => void;
}

export function createModal(options: ModalOptions): HTMLDialogElement;
export function createConfirmModal(options: ConfirmModalOptions): {
  dialog: HTMLDialogElement;
  cancelButton: HTMLButtonElement;
  confirmButton: HTMLButtonElement;
};
