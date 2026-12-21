import type {
  AnchorHTMLAttributes, ButtonHTMLAttributes, DialogHTMLAttributes, ForwardRefExoticComponent, HTMLAttributes,
  InputHTMLAttributes, KeyboardEventHandler, MouseEventHandler, ReactElement, ReactNode, Ref, RefAttributes, RefObject, SelectHTMLAttributes,
} from "react";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  as?: "button";
  variant?: "capsule" | "filled" | "glass" | "text";
  iconOnly?: boolean;
  size?: "small" | "regular" | "large";
}

type ButtonAnchorProps = AnchorHTMLAttributes<HTMLAnchorElement> & Pick<ButtonProps, "variant" | "iconOnly" | "size"> & {
  as: "a";
  href: string;
};

export interface ShortcutKeysProps extends HTMLAttributes<HTMLSpanElement> {
  keys: readonly string[];
}

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  layer?: "base" | "raised";
}

export type SwitchProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "role">;
export const Switch: ForwardRefExoticComponent<SwitchProps & RefAttributes<HTMLInputElement>>;
export const TextField: ForwardRefExoticComponent<InputHTMLAttributes<HTMLInputElement> & RefAttributes<HTMLInputElement>>;
export const Button: ForwardRefExoticComponent<ButtonAnchorProps & RefAttributes<HTMLAnchorElement>>
  & ForwardRefExoticComponent<ButtonProps & RefAttributes<HTMLButtonElement>>;

export interface ModalProps extends Omit<DialogHTMLAttributes<HTMLDialogElement>, "open" | "title" | "onCancel"> {
  open: boolean;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  size?: "regular" | "compact";
  onCancel: () => void;
}

export interface ConfirmModalProps extends Omit<ModalProps, "actions" | "size"> {
  confirmLabel: ReactNode;
  cancelLabel?: ReactNode;
  onConfirm: () => void;
  busy?: boolean;
  destructive?: boolean;
}

export const Modal: ForwardRefExoticComponent<ModalProps & RefAttributes<HTMLDialogElement>>;
export const ConfirmModal: ForwardRefExoticComponent<ConfirmModalProps & RefAttributes<HTMLDialogElement>>;
export const Toolbar: ForwardRefExoticComponent<HTMLAttributes<HTMLDivElement> & RefAttributes<HTMLDivElement>>;
export const Card: ForwardRefExoticComponent<CardProps & RefAttributes<HTMLDivElement>>;
export const ActionCapsule: ForwardRefExoticComponent<HTMLAttributes<HTMLDivElement> & RefAttributes<HTMLDivElement>>;
export const SegmentedCapsule: ForwardRefExoticComponent<HTMLAttributes<HTMLDivElement> & RefAttributes<HTMLDivElement>>;
export const SelectionList: ForwardRefExoticComponent<HTMLAttributes<HTMLDivElement> & RefAttributes<HTMLDivElement>>;
export const SelectionListGroup: ForwardRefExoticComponent<HTMLAttributes<HTMLDivElement> & RefAttributes<HTMLDivElement>>;
export const SelectionListItem: ForwardRefExoticComponent<ButtonHTMLAttributes<HTMLButtonElement> & RefAttributes<HTMLButtonElement>>;
export interface CapsuleSelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "multiple" | "size"> {
  selectedLabel: string;
  variant?: "default" | "compact";
}

export const CapsuleSelect: ForwardRefExoticComponent<CapsuleSelectProps & RefAttributes<HTMLSelectElement>>;
export function ShortcutKeys(props: ShortcutKeysProps): ReactElement;

export interface PopoverProps {
  open: boolean;
  anchor: ReactNode;
  children: ReactNode;
  onDismiss?: (reason: "outside" | "escape") => void;
  placement?: "up" | "down";
  align?: "start" | "end";
  className?: string;
  contentClassName?: string;
}

export interface MenuAction {
  title: string;
  onSelect: () => void;
  disabled?: boolean;
  destructive?: boolean;
  icon?: ReactNode;
  shortcut?: ReactNode;
  className?: string;
}

export interface MenuGroup {
  label?: string;
  actions: readonly MenuAction[];
}

export interface MenuTriggerProps {
  ref: Ref<HTMLButtonElement>;
  type: "button";
  disabled: boolean;
  "aria-haspopup": "menu";
  "aria-expanded": boolean;
  "aria-controls"?: string;
  onClick: MouseEventHandler<HTMLButtonElement>;
  onKeyDown: KeyboardEventHandler<HTMLButtonElement>;
}

export interface MenuProps extends Omit<PopoverProps, "anchor" | "children" | "onDismiss"> {
  onOpenChange: (open: boolean) => void;
  label: string;
  groups: readonly MenuGroup[];
  renderAnchor: (props: MenuTriggerProps) => ReactNode;
  disabled?: boolean;
  restoreFocus?: () => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}

export function Popover(props: PopoverProps): ReactElement;
export function Menu(props: MenuProps): ReactElement;

export type TooltipDelay = "instant" | "default" | "slow" | number;

export interface TooltipProps {
  content: ReactNode;
  renderAnchor: (props: { "aria-describedby"?: string }) => ReactNode;
  placement?: "up" | "down" | "right";
  delay?: TooltipDelay;
  className?: string;
}

export function Tooltip(props: TooltipProps): ReactElement;
