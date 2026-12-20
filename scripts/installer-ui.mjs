import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8").replaceAll("\r\n", "\n");

export function installerHtml(platform) {
  if (!["mac", "windows"].includes(platform)) throw new Error("Unknown installer platform");
  const script = read("installer/ui/installer.js");
  const digest = createHash("sha256").update(script).digest("base64");
  const icon = read("src-tauri/icons/source.svg")
    .replace(/^[\s\S]*?<svg /, '<svg aria-hidden="true" ')
    .replace(/<title>.*?<\/title>/, "")
    .replace('role="img" aria-labelledby="title"', "")
    .replace("<ellipse ", '<ellipse class="eye" ');
  // A separate namespace per inline SVG prevents references to a hidden gradient.
  const prefixes = ["source-", "brand-"];
  return read("installer/ui/installer.html")
    .replace("{{platform}}", platform)
    .replace("{{folder}}", platform === "mac" ? "KEYLINE_APPLICATIONS_ICON" : "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E")
    .replaceAll("{{icon}}", () => {
      const prefix = prefixes.shift();
      return icon.replaceAll(/(id="|url\(#)([^")]+)/g, "$1" + prefix + "$2");
    })
    .replace("{{css}}", () => read("installer/ui/installer.css"))
    .replace("{{digest}}", digest)
    .replace("{{script}}", () => script);
}
