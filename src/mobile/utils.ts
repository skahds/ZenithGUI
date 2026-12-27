const IMAGE_EXTS = /\.(png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i;

export function extractImagePaths(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw.trim().replace(/^["']|["']$/g, "");
    if (!cleaned || seen.has(cleaned)) return;
    if (!IMAGE_EXTS.test(cleaned.split(/[?#]/)[0])) return;
    seen.add(cleaned);
    found.push(cleaned);
  };

  // [Attached image: C:\path\to\file.png]
  const attachedRe = /\[Attached image:\s*([^\]]+)\]/gi;
  let m: RegExpExecArray | null;
  while ((m = attachedRe.exec(text)) !== null) {
    add(m[1]);
  }

  // Markdown images ![alt](path)
  const mdRe = /!\[[^\]]*\]\(([^)]+)\)/g;
  while ((m = mdRe.exec(text)) !== null) {
    const target = m[1].replace(/^file:\/\/\/?/i, "");
    add(target);
  }

  return found;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function basename(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}
