import { Children, isValidElement, type ComponentProps, type ReactNode, type ReactElement } from "react";
import { CapsuleSelect } from "../../packages/ui/index.js";

// All revision pickers have plain text options. Use the same composed label
// for the native menu and the visible, ellipsized Keyline control.
type TextOption = { value: string | number; children: ReactNode };

export function RevisionSelect({ children, ...props }: Omit<ComponentProps<typeof CapsuleSelect>, "selectedLabel">) {
  const options = Children.toArray(children).filter((node): node is ReactElement<TextOption> =>
    isValidElement<TextOption>(node) && node.type === "option");
  const chosen = options.find(option => String(option.props.value) === String(props.value)) ?? options[0];
  const text = Children.toArray(chosen?.props.children).join("");
  return (
    <CapsuleSelect {...props} variant="compact" className="pp-onboard-select" selectedLabel={text} title={text}>
      {children}
    </CapsuleSelect>
  );
}
