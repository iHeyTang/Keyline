import { useSyncExternalStore } from "react";
import { characterPresets, createCharacterPetConfig } from "@mofli/grove";
import type { PetConfig } from "@mofli/core";
import { PartnerAvatar, type PartnerAvatarSize } from "../panels/PartnerAvatar";
import { getThemeRuntimeSnapshot, subscribeThemeRuntime } from "./theme-runtime";
import "./user-mofli-avatar.css";

const DEFAULT_USER_MOFLI_PRESET =
  characterPresets.find((preset) => preset.id === "cat-mochi") ?? characterPresets[0]!;

const DEFAULT_USER_MOFLI_LIGHT_CONFIG: PetConfig = createCharacterPetConfig(DEFAULT_USER_MOFLI_PRESET);

const DEFAULT_USER_MOFLI_DARK_CONFIG: PetConfig = createCharacterPetConfig({
  ...DEFAULT_USER_MOFLI_PRESET,
  colors: {
    ...DEFAULT_USER_MOFLI_PRESET.colors,
    body: "#f4f4f6",
    paper: "#1f2320",
  },
});

export interface UserMofliAvatarProps {
  userId?: string | null;
  displayName?: string | null;
  email?: string | null;
  size?: PartnerAvatarSize;
  appearance?: "light" | "dark";
  className?: string;
}

/**
 * Renders Keyline's canonical default Mofli ("cat-mochi" / 猫咪团子) as the user's
 * default avatar: white on dark backgrounds, black on light backgrounds.
 */
export function UserMofliAvatar({
  size = "sm",
  appearance,
  className,
}: UserMofliAvatarProps) {
  const themeSnapshot = useSyncExternalStore(
    subscribeThemeRuntime,
    getThemeRuntimeSnapshot,
    getThemeRuntimeSnapshot,
  );
  const resolvedAppearance = appearance ?? themeSnapshot.resolvedAppearance;
  const mofliConfig =
    resolvedAppearance === "dark"
      ? DEFAULT_USER_MOFLI_DARK_CONFIG
      : DEFAULT_USER_MOFLI_LIGHT_CONFIG;

  return (
    <PartnerAvatar
      mofliConfig={mofliConfig}
      size={size}
      animated={false}
      className={`user-mofli-avatar${className ? ` ${className}` : ""}`}
    />
  );
}
