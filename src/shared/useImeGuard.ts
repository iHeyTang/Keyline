import { useRef } from "react";
import { createImeCompositionGuard, type ImeCompositionGuard } from "./ime-guard";

export function useImeCompositionGuard(): ImeCompositionGuard {
  const ref = useRef<ImeCompositionGuard | null>(null);
  if (!ref.current) {
    ref.current = createImeCompositionGuard();
  }
  return ref.current;
}
