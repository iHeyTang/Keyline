import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extractZipArchive } from "../ktool-zip.ts";
import { verifyProviderPackage, readProvider } from "./provider-loader.ts";
import { providerPins } from "./provider-trust.ts";
import { replaceProvider } from "./provider-runtime.ts";

export function loadProviderFixtures(dir) {
  const root=mkdtempSync(join(tmpdir(),"keyline-provider-test-"));
  for(const pin of providerPins) {
    const files=extractZipArchive(readFileSync(join(dir,pin.filename)));
    verifyProviderPackage(pin.slug,pin.id,files);
    const target=join(root,pin.slug);
    for(const f of files) {
      const dest=join(target,f.name);
      mkdirSync(dirname(dest),{recursive:true});
      writeFileSync(dest,f.data);
    }
    replaceProvider(pin.id,readProvider(target,files));
  }
  return root;
}
