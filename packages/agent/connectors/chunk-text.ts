export function chunkText(text: string, maxChars: number): string[] {
  const clean = text.trim();
  if (!clean) return [""];
  if (clean.length <= maxChars) return [clean];
  const chunks: string[] = [];
  let remaining = clean;
  while (remaining.length > maxChars) {
    let splitAt = remaining.lastIndexOf("\n\n", maxChars);
    if (splitAt < Math.floor(maxChars * 0.4)) splitAt = remaining.lastIndexOf("\n", maxChars);
    if (splitAt < Math.floor(maxChars * 0.4)) splitAt = remaining.lastIndexOf(" ", maxChars);
    if (splitAt < Math.floor(maxChars * 0.3)) splitAt = maxChars;
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}
