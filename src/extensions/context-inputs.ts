import type { ContextField, DesktopContext } from "../../packages/sdk/index.js";

// Construct a fresh object so extra host fields can never ride along in matcher or view input.
export function extensionContext(context: DesktopContext, fields: readonly ContextField[] = []): DesktopContext {
  const has = (field: ContextField) => fields.includes(field);
  const missing = context.missingPermissions?.filter(has);
  return {
    ...(missing?.length && { missingPermissions: missing }),
    appId: has("application") ? context.appId : "",
    appName: has("application") ? context.appName : "",
    role: has("location") ? context.role : "",
    region: has("location") ? context.region : "",
    ...(has("target") && { target: context.target }),
    ...(has("page") && { page: context.page }),
    ...(has("selectedText") && { selectedText: context.selectedText }),
    ...(has("selectedImage") && { selectedImage: context.selectedImage }),
    ...(has("selectedFiles") && { selectedFiles: context.selectedFiles }),
    ...(has("pointerColor") && { pointerColor: context.pointerColor }),
    ...(context.window && (has("window") || has("windowElements")) && { window: {
      id: has("window") ? context.window.id : null,
      title: has("window") ? context.window.title : null,
      elements: has("windowElements") ? context.window.elements : [],
    } }),
  };
}
