import type { Plugin } from "vite";

export interface FontScaleTransformOptions {
  preserveMobile16pxFloor?: boolean;
}

export function transformCssForFontScale(
  css: string,
  options?: FontScaleTransformOptions,
): string;

export function shouldTransformCssFile(id: string): boolean;

export function createFontScalePostcssPlugin(): {
  postcssPlugin: string;
  Declaration(decl: unknown): void;
};

export function keylineFontScalePlugin(): Plugin;
