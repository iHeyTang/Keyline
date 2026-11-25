import type { DesktopContext, SearchContext } from "../../packages/sdk/index.js";
import type { PackageViewTarget } from "./commands";
import type { OpenView } from "./raycast/types";

export const PINNED_EXTENSION_PREFIX = "pinned-extension-";

type WindowImage = { name: string; type: string; base64: string };

export interface PinnedRegisteredLaunch {
  kind: "registered";
  command: PackageViewTarget;
  context?: Omit<DesktopContext, "selectedImage"> & { selectedImage?: WindowImage };
  searchContext?: Omit<SearchContext, "image"> & { image?: WindowImage };
}

export type PinnedExtensionLaunch = PinnedRegisteredLaunch | {
  kind: "raycast";
  command: OpenView["command"];
  arguments: OpenView["arguments"];
  sourceSession: string;
  result: OpenView["result"];
};

async function encodeImage(image?: File): Promise<WindowImage | undefined> {
  if (!image) return;
  if (image.size > 16 * 1024 * 1024) throw new Error("图片太大，无法移到独立窗口。");
  const base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("无法读取图片。"));
        return;
      }
      resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    };
    reader.onerror = reader.onabort = () => reject(new Error("无法读取图片。"));
    reader.readAsDataURL(image);
  });
  return { name: image.name, type: image.type, base64 };
}

function decodeImage(image?: WindowImage): File | undefined {
  if (!image) return;
  const bytes = Uint8Array.from(atob(image.base64), (character) => character.charCodeAt(0));
  return new File([bytes], image.name, { type: image.type });
}

export async function encodePinnedLaunch(
  command: PackageViewTarget, context?: DesktopContext, searchContext?: SearchContext,
): Promise<PinnedRegisteredLaunch> {
  return {
    kind: "registered",
    command,
    context: context && { ...context, selectedImage: await encodeImage(context.selectedImage) },
    searchContext: searchContext && { ...searchContext, image: await encodeImage(searchContext.image) },
  };
}

export function decodePinnedInput({ context, searchContext }: PinnedRegisteredLaunch) {
  if (context) return { kind: "context" as const, input: { ...context, selectedImage: decodeImage(context.selectedImage) } };
  if (searchContext) return { kind: "search" as const, input: { ...searchContext, image: decodeImage(searchContext.image) } };
}
