import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { unzipSync } from "fflate";

// Optional build inputs from the separately built official repository. Never
// discover executable packages in user data or load a file named by a renderer.
export function optionalKits(directory) {
  if (!directory) return [];
  const { bundles } = JSON.parse(readFileSync(join(directory, "catalog.json"), "utf8"));
  const result = [];
  for (const entry of bundles) {
    if (!["keyline-purchase-comparison", "keyline-store-insights"].includes(entry.slug)) continue;
    const filename = entry.slug + ".kpack";
    const data = readFileSync(join(directory, filename));
    if (data.length > 2_000_000 || createHash("sha256").update(data).digest("hex") !== entry.sha256) {
      throw Error("Rebuild the official kit " + filename);
    }
    const archive = unzipSync(data);
    const manifest = JSON.parse(Buffer.from(archive["manifest.json"]).toString());
    const tool = manifest.contents.tools.find(t => t.slug === manifest.start?.key);
    if (!tool || manifest.start.kind !== "tool" || manifest.slug !== entry.slug) throw Error("Invalid kit " + filename);
    const config = JSON.parse(Buffer.from(unzipSync(archive[tool.archivePath])["manifest.json"]).toString());
    const { slug, title, version, summary, category, tags, counts, kind } = manifest;
    const { keywords, materialInput, recommendation } = config;
    result.push({ filename, archiveBase64: data.toString("base64"), toolSlug: tool.slug, listing: {
      id: "kit:" + slug, localKitId: slug, slug, title, version, summary, category, tags, counts, kind,
      authorName: manifest.author.name, keywords, materialInput, recommendation, official: true,
    } });
  }
  return result;
}
