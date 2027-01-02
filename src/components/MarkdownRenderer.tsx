import React, { useState } from "react";
import type { FilePreviewTarget } from "../types";

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function CopyButton({
  text,
  label = "Copy",
  copiedLabel = "Copied",
  className = "md-code-copy-btn",
  title = "Copy to clipboard",
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  className?: string;
  title?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <button
      type="button"
      className={`${className}${copied ? " is-copied" : ""}`}
      title={copied ? copiedLabel : title}
      aria-label={copied ? copiedLabel : title}
      onClick={handleCopy}
    >
      {copied ? (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
      )}
      <span>{copied ? copiedLabel : label}</span>
    </button>
  );
}

function ExternalLink({
  href,
  title,
  children,
}: {
  href: string;
  title?: string;
  children: React.ReactNode;
}) {
  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if ("__TAURI_INTERNALS__" in window) {
      e.preventDefault();
      void import("../cliAdapter").then((m) => m.openExternalUrl(href));
    }
  };
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="chat-link"
      title={title ?? href}
      onClick={handleClick}
    >
      {children}
    </a>
  );
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">{lang || "code"}</span>
        <CopyButton text={code} title={lang ? `Copy ${lang}` : "Copy code"} />
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

export const KNOWN_FILE_EXTS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "rs", "py", "pyw",
  "json", "jsonc", "md", "mdx", "markdown", "css", "scss", "less", "html",
  "htm", "xml", "svg", "yaml", "yml", "toml", "ini", "conf", "cfg", "env",
  "sh", "bash", "zsh", "ps1", "bat", "cmd", "sql", "go", "java", "kt", "c",
  "h", "cpp", "hpp", "cc", "lua", "txt", "log", "csv", "png", "jpg", "jpeg",
  "gif", "webp", "bmp", "ico", "avif", "mp3", "wav", "ogg", "oga", "m4a",
  "aac", "flac", "opus", "mp4", "m4v", "webm", "mov",
]);

export function parseFileRef(raw: string, requireKnownExtension = false): FilePreviewTarget | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  if (/\s/.test(trimmed) && !/^(?:[a-z]:)?[^\s\\/]*[\\/]/i.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return null;
  if (/^mailto:/i.test(trimmed)) return null;

  let pathPart = trimmed;
  let lineStart: number | undefined;
  let lineEnd: number | undefined;

  if (pathPart.startsWith("file:///")) {
    try {
      pathPart = decodeURIComponent(pathPart.slice("file:///".length));
    } catch {
      pathPart = pathPart.slice("file:///".length);
    }
    // On Unix paths file:///usr/... needs leading /, on Windows file:///D:/... should not have leading /
    if (!/^[A-Za-z]:/.test(pathPart) && !pathPart.startsWith("/")) {
      pathPart = `/${pathPart}`;
    }
  }

  const hashMatch = pathPart.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    lineStart = Number(hashMatch[1]);
    if (hashMatch[2]) lineEnd = Number(hashMatch[2]);
    pathPart = pathPart.slice(0, hashMatch.index);
  } else {
    const colonMatch = pathPart.match(/:(\d+)(?:-(\d+))?$/);
    if (colonMatch && (colonMatch.index ?? 0) > 2) {
      lineStart = Number(colonMatch[1]);
      if (colonMatch[2]) lineEnd = Number(colonMatch[2]);
      pathPart = pathPart.slice(0, colonMatch.index);
    }
  }

  if (!pathPart) return null;
  const lastDot = pathPart.lastIndexOf(".");
  const ext = lastDot >= 0 ? pathPart.slice(lastDot + 1).toLowerCase() : "";
  const hasKnownExt = KNOWN_FILE_EXTS.has(ext);
  const hasSep = pathPart.includes("/") || pathPart.includes("\\");

  if (!hasKnownExt && (requireKnownExtension || !hasSep)) return null;
  if (
    hasSep &&
    !hasKnownExt &&
    !/^[A-Za-z]:[\\/]/.test(pathPart) &&
    !/^\.{1,2}[\\/]/.test(pathPart)
  ) {
    return null;
  }

  return { path: pathPart.replace(/\\/g, "/"), lineStart, lineEnd };
}

// Match at the inline parser's cursor so Markdown escapes cannot eat separators.
const barePath = /(?:[a-z]:[\\/]|[\\/]|[^\[()\\/\s"'`<>:|?*]+[\\/])[^\s"'`<>:|?*]+(?::\d+(?:-\d+)?)?/iy;

function fileAt(text: string, index: number) {
  const prev = text[index - 1];
  if (prev && !/[\s("'`=]/.test(prev)) return;
  let label = "";
  if (prev === "'" || prev === '"') {
    const end = text.indexOf(prev, index);
    if (end > index && !/[\r\n]/.test(text.slice(index, end))) label = text.slice(index, end);
  }
  if (!label) {
    barePath.lastIndex = index;
    label = barePath.exec(text)?.[0].replace(/[.,;!)\]}]+$/, "") ?? "";
  }
  if (!/[\\/]/.test(label) || /^(?:\w{2,}:|\/\/)/.test(label)) return;
  const target = parseFileRef(label, true);
  if (target) return { label, target };
}

type Align = "left" | "center" | "right" | undefined;

const ALERT_META: Record<string, { label: string; className: string }> = {
  NOTE: { label: "Note", className: "md-alert-note" },
  TIP: { label: "Tip", className: "md-alert-tip" },
  IMPORTANT: { label: "Important", className: "md-alert-important" },
  WARNING: { label: "Warning", className: "md-alert-warning" },
  CAUTION: { label: "Caution", className: "md-alert-caution" },
};

const ESCAPABLE_CHARS = new Set([
  "\\", "`", "*", "_", "{", "}", "[", "]", "(", ")", "#", "+", "-", ".", "!", "|", "~", ">", "<",
]);

function isWordChar(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9]/.test(ch);
}

/**
 * Find the matching closing delimiter run (e.g. `**`, `*`, `__`, `_`, `~~`)
 * respecting backslash escapes and inline code spans.
 */
function findClosingDelimiter(
  text: string,
  from: number,
  delim: string,
  requireWordBoundary: boolean
): number {
  const len = delim.length;
  let i = from;

  while (i <= text.length - len) {
    const ch = text[i];

    // Skip backslash-escaped char
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }

    // Skip inline code spans so delimiters inside `...` don't close outer formatting
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const closeIdx = findClosingBackticks(text, i + ticks, ticks);
      if (closeIdx !== -1) {
        i = closeIdx + ticks;
        continue;
      }
      i += ticks;
      continue;
    }

    if (text.startsWith(delim, i)) {
      const prev = i > 0 ? text[i - 1] : undefined;
      const next = i + len < text.length ? text[i + len] : undefined;

      // Avoid matching inside a longer run of the same character for * / _ / ~
      const sameChar = delim[0];
      const precededBySame = prev === sameChar;
      const followedBySame = next === sameChar;

      if (
        prev !== undefined &&
        !/\s/.test(prev) &&
        !precededBySame &&
        !followedBySame &&
        (!requireWordBoundary || !isWordChar(next))
      ) {
        return i;
      }

      // Allow closing ** or __ inside *** or ___ when preceded by non-space
      if (
        (delim === "**" || delim === "__") &&
        prev !== undefined &&
        !/\s/.test(prev) &&
        followedBySame
      ) {
        // Check if next is a third identical char (e.g. `***` closing `**` + `*`)
        if (i + len + 1 >= text.length || text[i + len + 1] !== sameChar) {
          return i;
        }
      }
    }

    i++;
  }

  return -1;
}

function findClosingBackticks(text: string, from: number, count: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") run++;
      if (run === count) return i;
      i += run;
    } else {
      i++;
    }
  }
  return -1;
}

function parseLinkTarget(
  text: string,
  openParenIdx: number
): { href: string; title?: string; endIdx: number } | null {
  let i = openParenIdx + 1;
  while (i < text.length && text[i] === " ") i++;

  let href = "";
  let title: string | undefined;

  if (text[i] === "<") {
    const closeAngle = text.indexOf(">", i + 1);
    if (closeAngle === -1) return null;
    href = text.slice(i + 1, closeAngle);
    i = closeAngle + 1;
  } else {
    let parenDepth = 0;
    const start = i;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth++;
        i++;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
        i++;
        continue;
      }
      if (/\s/.test(ch)) break;
      i++;
    }
    href = text.slice(start, i);
  }

  while (i < text.length && text[i] === " ") i++;

  if (i < text.length && (text[i] === '"' || text[i] === "'")) {
    const quote = text[i];
    const closeQuote = text.indexOf(quote, i + 1);
    if (closeQuote !== -1) {
      title = text.slice(i + 1, closeQuote);
      i = closeQuote + 1;
      while (i < text.length && text[i] === " ") i++;
    }
  }

  if (i >= text.length || text[i] !== ")") return null;
  // Unescape backslash escapes in href
  href = href.replace(/\\([\\`*_{}[\]()#+\-.!|~><])/g, "$1");
  return { href, title, endIdx: i + 1 };
}

function findClosingBracket(text: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const closeIdx = findClosingBackticks(text, i + ticks, ticks);
      if (closeIdx !== -1) {
        i = closeIdx + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

const AUTOLINK_STICKY_RE = /<((?:https?:\/\/|mailto:)[^>\s]+)>/iy;
const BARE_URL_STICKY_RE = /https?:\/\/[^\s<>()]+/y;

function isSafeExternalUrl(href: string): boolean {
  return /^(https?:\/\/|mailto:)/i.test(href.trim());
}

/**
 * Recursive inline Markdown parser supporting:
 * - Escapes (`\*`, `\_`, `` \` ``, `\|`, etc.)
 * - Inline code spans (single or multi-backtick)
 * - Bold+Italic (`***text***`, `___text___`, `**_text_**`, `_**text**_`)
 * - Bold (`**text**`, `__text__`)
 * - Italic (`*text*`, `_text_` with intraword underscore protection)
 * - Strikethrough (`~~text~~`)
 * - Links (`[label](href "title")`) including nested inline formatting and file refs
 * - Images (`![alt](src)`) rendered as clickable file refs or image links
 * - Autolinks (`<https://...>`) and bare URLs (`https://...`)
 */
export function renderInline(
  text: string,
  onOpenFile?: (target: FilePreviewTarget) => void,
  markdown = true
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let buffer = "";
  let keyCounter = 0;
  const nextKey = () => keyCounter++;

  const flush = () => {
    if (buffer) {
      nodes.push(buffer);
      buffer = "";
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    if (onOpenFile) {
      const match = fileAt(text, i);
      if (match) {
        flush();
        const { label, target } = match;
        nodes.push(
          <button
            key={nextKey()}
            type="button"
            className="chat-file-link"
            data-file-path={target.path}
            title={'Preview ' + target.path + ' (right-click for options)'}
            onClick={() => onOpenFile(target)}
          >
            {label}
          </button>
        );
        i += label.length;
        continue;
      }
    }
    if (!markdown) {
      buffer += ch;
      i++;
      continue;
    }

    // Backslash escape
    if (ch === "\\" && i + 1 < text.length && ESCAPABLE_CHARS.has(text[i + 1])) {
      buffer += text[i + 1];
      i += 2;
      continue;
    }

    // Inline code span (supports multi-backtick fences like ``code `here` ``)
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const closeIdx = findClosingBackticks(text, i + ticks, ticks);
      if (closeIdx !== -1) {
        flush();
        let inner = text.slice(i + ticks, closeIdx);
        // CommonMark: strip one single leading and trailing space if both exist and not all spaces
        if (
          inner.length >= 2 &&
          inner.startsWith(" ") &&
          inner.endsWith(" ") &&
          inner.trim().length > 0
        ) {
          inner = inner.slice(1, -1);
        }
        const fileRef = parseFileRef(inner);
        if (fileRef && onOpenFile) {
          nodes.push(
            <button
              key={nextKey()}
              type="button"
              className="inline-code inline-file-ref"
              data-file-path={fileRef.path}
              title={`Preview ${fileRef.path} (right-click for options)`}
              onClick={() => onOpenFile(fileRef)}
            >
              {inner}
            </button>
          );
        } else {
          nodes.push(
            <code key={nextKey()} className="inline-code">
              {inner}
            </code>
          );
        }
        i = closeIdx + ticks;
        continue;
      }
      buffer += text.slice(i, i + ticks);
      i += ticks;
      continue;
    }

    // Inline image ![alt](src)
    if (ch === "!" && text[i + 1] === "[") {
      const closeBracket = findClosingBracket(text, i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const target = parseLinkTarget(text, closeBracket + 1);
        if (target) {
          flush();
          const alt = text.slice(i + 2, closeBracket);
          const fileRef = parseFileRef(target.href);
          if (fileRef && onOpenFile) {
            nodes.push(
              <button
                key={nextKey()}
                type="button"
                className="chat-file-link"
                data-file-path={fileRef.path}
                title={`Preview image ${fileRef.path}`}
                onClick={() => onOpenFile(fileRef)}
              >
                {alt || fileRef.path}
              </button>
            );
          } else if (isSafeExternalUrl(target.href)) {
            nodes.push(
              <ExternalLink key={nextKey()} href={target.href} title={target.title ?? target.href}>
                {alt || target.href}
              </ExternalLink>
            );
          } else {
            nodes.push(
              <span key={nextKey()} className="chat-link-text" title={target.href}>
                {alt || target.href}
              </span>
            );
          }
          i = target.endIdx;
          continue;
        }
      }
    }

    // Link [label](href)
    if (ch === "[") {
      const closeBracket = findClosingBracket(text, i);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const target = parseLinkTarget(text, closeBracket + 1);
        if (target) {
          flush();
          const label = text.slice(i + 1, closeBracket);
          const labelNodes = renderInline(label);
          const fileRef = parseFileRef(target.href);
          if (fileRef && onOpenFile) {
            nodes.push(
              <button
                key={nextKey()}
                type="button"
                className="chat-file-link"
                data-file-path={fileRef.path}
                title={`Preview ${fileRef.path} (right-click for options)`}
                onClick={() => onOpenFile(fileRef)}
              >
                {labelNodes}
              </button>
            );
          } else if (isSafeExternalUrl(target.href)) {
            nodes.push(
              <ExternalLink key={nextKey()} href={target.href} title={target.title ?? target.href}>
                {labelNodes}
              </ExternalLink>
            );
          } else {
            nodes.push(
              <span key={nextKey()} className="chat-link-text" title={target.title ?? target.href}>
                {labelNodes}
              </span>
            );
          }
          i = target.endIdx;
          continue;
        }
      }
    }

    // Autolink <https://...> or <mailto:...>
    if (ch === "<") {
      AUTOLINK_STICKY_RE.lastIndex = i;
      const autoMatch = AUTOLINK_STICKY_RE.exec(text);
      if (autoMatch) {
        flush();
        const url = autoMatch[1];
        nodes.push(
          <ExternalLink key={nextKey()} href={url} title={url}>
            {url}
          </ExternalLink>
        );
        i += autoMatch[0].length;
        continue;
      }
    }

    // Bold + Italic: ***text*** or ___text___
    if (
      (text.startsWith("***", i) || text.startsWith("___", i)) &&
      i + 3 < text.length &&
      !/\s/.test(text[i + 3])
    ) {
      const delim = text.slice(i, i + 3);
      const isUnderscore = delim === "___";
      const prev = i > 0 ? text[i - 1] : undefined;
      if (!isUnderscore || !isWordChar(prev)) {
        const closeIdx = findClosingDelimiter(text, i + 3, delim, isUnderscore);
        if (closeIdx !== -1) {
          flush();
          nodes.push(
            <strong key={nextKey()}>
              <em>{renderInline(text.slice(i + 3, closeIdx), onOpenFile)}</em>
            </strong>
          );
          i = closeIdx + 3;
          continue;
        }
      }
    }

    // Bold: **text** or __text__
    if (
      (text.startsWith("**", i) || text.startsWith("__", i)) &&
      i + 2 < text.length &&
      !/\s/.test(text[i + 2])
    ) {
      const delim = text.slice(i, i + 2);
      const isUnderscore = delim === "__";
      const prev = i > 0 ? text[i - 1] : undefined;
      if (!isUnderscore || !isWordChar(prev)) {
        const closeIdx = findClosingDelimiter(text, i + 2, delim, isUnderscore);
        if (closeIdx !== -1) {
          flush();
          nodes.push(
            <strong key={nextKey()}>
              {renderInline(text.slice(i + 2, closeIdx), onOpenFile)}
            </strong>
          );
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Strikethrough: ~~text~~
    if (
      text.startsWith("~~", i) &&
      i + 2 < text.length &&
      !/\s/.test(text[i + 2])
    ) {
      const closeIdx = findClosingDelimiter(text, i + 2, "~~", false);
      if (closeIdx !== -1) {
        flush();
        nodes.push(
          <del key={nextKey()} className="md-del">
            {renderInline(text.slice(i + 2, closeIdx), onOpenFile)}
          </del>
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // Italic: *text* or _text_ (underscore requires word boundary to avoid breaking snake_case)
    if ((ch === "*" || ch === "_") && i + 1 < text.length && !/\s/.test(text[i + 1])) {
      const isUnderscore = ch === "_";
      const prev = i > 0 ? text[i - 1] : undefined;
      if ((!isUnderscore || !isWordChar(prev)) && text[i + 1] !== ch) {
        const closeIdx = findClosingDelimiter(text, i + 1, ch, isUnderscore);
        if (closeIdx !== -1) {
          flush();
          nodes.push(
            <em key={nextKey()}>
              {renderInline(text.slice(i + 1, closeIdx), onOpenFile)}
            </em>
          );
          i = closeIdx + 1;
          continue;
        }
      }
    }

    // Bare URL autolink
    if (
      (ch === "h" || ch === "H") &&
      (i === 0 || /[\s(]/.test(text[i - 1]))
    ) {
      BARE_URL_STICKY_RE.lastIndex = i;
      const urlMatch = BARE_URL_STICKY_RE.exec(text);
      if (urlMatch) {
        let url = urlMatch[0];
        // Strip trailing punctuation that is rarely part of the URL
        while (/[.,;:!?'"\]]$/.test(url)) {
          url = url.slice(0, -1);
        }
        if (url.length > 8) {
          flush();
          nodes.push(
            <ExternalLink key={nextKey()} href={url} title={url}>
              {url}
            </ExternalLink>
          );
          i += url.length;
          continue;
        }
      }
    }

    buffer += ch;
    i++;
  }

  flush();
  return nodes;
}

/**
 * Split a GFM table row into cells, respecting escaped pipes `\|` and inline code spans `` `a | b` ``.
 */
function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      current += "|";
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < trimmed.length && trimmed[i + ticks] === "`") ticks++;
      const closeIdx = findClosingBackticks(trimmed, i + ticks, ticks);
      if (closeIdx !== -1) {
        current += trimmed.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        continue;
      }
      current += trimmed.slice(i, i + ticks);
      i += ticks;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line: string): Align[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("-") || !trimmed.includes("|")) {
    // Allow single-column separator only if it has pipes or just dashes? GFM allows optional outer pipes
    if (!/^:?-{1,}:?$/.test(trimmed)) return null;
  }
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return null;

  const aligns: Align[] = [];
  for (const cell of cells) {
    const c = cell.trim();
    if (!/^:?-+:?$/.test(c)) return null;
    if (c.startsWith(":") && c.endsWith(":")) aligns.push("center");
    else if (c.endsWith(":")) aligns.push("right");
    else if (c.startsWith(":")) aligns.push("left");
    else aligns.push(undefined);
  }
  return aligns;
}

function isHorizontalRule(line: string): boolean {
  const trimmed = line.trim();
  return /^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(trimmed);
}

function parseFenceOpen(line: string): { char: string; len: number; lang: string } | null {
  const match = line.match(/^\s{0,3}(`{3,}|~{3,})([^\n]*)$/);
  if (!match) return null;
  const fence = match[1];
  const info = match[2].trim();
  // CommonMark: backtick fence info string cannot contain backticks
  if (fence[0] === "`" && info.includes("`")) return null;
  const lang = info.split(/\s+/)[0] || "";
  return { char: fence[0], len: fence.length, lang };
}

function isFenceClose(line: string, char: string, minLen: number): boolean {
  const match = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
  if (!match) return false;
  return match[1][0] === char && match[1].length >= minLen;
}

function parseListLine(line: string): {
  indent: number;
  ordered: boolean;
  marker: string;
  content: string;
  checked?: boolean;
} | null {
  const ulMatch = line.match(/^(\s*)([-*+])\s+(.*)$/);
  if (ulMatch) {
    const rawContent = ulMatch[3];
    const taskMatch = rawContent.match(/^\[([ xX])\]\s+(.*)$/);
    if (taskMatch) {
      return {
        indent: ulMatch[1].length,
        ordered: false,
        marker: ulMatch[2],
        content: taskMatch[2],
        checked: taskMatch[1].toLowerCase() === "x",
      };
    }
    return {
      indent: ulMatch[1].length,
      ordered: false,
      marker: ulMatch[2],
      content: rawContent,
    };
  }

  const olMatch = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
  if (olMatch) {
    return {
      indent: olMatch[1].length,
      ordered: true,
      marker: olMatch[2],
      content: olMatch[3],
    };
  }

  return null;
}

/**
 * Full block-level GFM Markdown renderer supporting:
 * - Fenced code blocks (` ``` ` and `~~~`, 3+ chars for nesting)
 * - Headings (`#`..`######`)
 * - Horizontal rules (`---`, `***`, `___`)
 * - Pipe tables with header, alignment (`:---`, `:---:`, `---:`), escaped pipes, horizontal scroll
 * - Blockquotes (multi-line & nested) and GitHub-style Alerts (`> [!NOTE]`, etc.)
 * - Unordered lists (`-`, `*`, `+`), ordered lists (`1.`), task lists (`- [ ]` / `- [x]`), nested indent
 * - Paragraphs with inline formatting
 */
export function renderFormattedText(
  text: string,
  onOpenFile?: (target: FilePreviewTarget) => void
): React.ReactNode[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const nodes: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 1. Fenced code block
    const fence = parseFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      let j = i + 1;
      while (j < lines.length && !isFenceClose(lines[j], fence.char, fence.len)) {
        codeLines.push(lines[j]);
        j++;
      }
      nodes.push(
        <CodeBlock key={`code-${i}`} lang={fence.lang} code={codeLines.join("\n")} />
      );
      i = j < lines.length ? j + 1 : j;
      continue;
    }

    // 2. Blank line spacer
    if (line.trim() === "") {
      nodes.push(<div key={`sp-${i}`} className="md-spacer" />);
      i++;
      continue;
    }

    // 3. Heading
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      nodes.push(
        <div key={`h-${i}`} className={`md-heading md-h${level}`}>
          {renderInline(headingMatch[2], onOpenFile)}
        </div>
      );
      i++;
      continue;
    }

    // 4. Horizontal rule
    if (isHorizontalRule(line)) {
      nodes.push(<hr key={`hr-${i}`} className="md-hr" />);
      i++;
      continue;
    }

    // 5. GFM Table (header row + separator row + optional body rows)
    if (i + 1 < lines.length && line.includes("|")) {
      const aligns = parseTableSeparator(lines[i + 1]);
      if (aligns) {
        const headers = splitTableRow(line);
        const colCount = Math.max(headers.length, aligns.length);
        const bodyRows: string[][] = [];
        let j = i + 2;
        while (j < lines.length) {
          const rowLine = lines[j];
          if (rowLine.trim() === "" || !rowLine.includes("|")) break;
          // Stop if another block starts immediately (fence, hr, etc.)
          if (parseFenceOpen(rowLine) || isHorizontalRule(rowLine)) break;
          bodyRows.push(splitTableRow(rowLine));
          j++;
        }

        nodes.push(
          <div key={`tbl-${i}`} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {Array.from({ length: colCount }, (_, c) => (
                    <th
                      key={c}
                      style={aligns[c] ? { textAlign: aligns[c] } : undefined}
                    >
                      {renderInline(headers[c] ?? "", onOpenFile)}
                    </th>
                  ))}
                </tr>
              </thead>
              {bodyRows.length > 0 && (
                <tbody>
                  {bodyRows.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {Array.from({ length: colCount }, (_, c) => (
                        <td
                          key={c}
                          style={aligns[c] ? { textAlign: aligns[c] } : undefined}
                        >
                          {renderInline(row[c] ?? "", onOpenFile)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              )}
            </table>
          </div>
        );
        i = j;
        continue;
      }
    }

    // 6. Blockquote / GitHub Alert (groups consecutive `>` lines)
    if (/^\s{0,3}>\s?/.test(line)) {
      const quoteLines: string[] = [];
      let j = i;
      while (j < lines.length && /^\s{0,3}>\s?/.test(lines[j])) {
        quoteLines.push(lines[j].replace(/^\s{0,3}>\s?/, ""));
        j++;
      }

      const alertMatch = quoteLines[0]?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
      if (alertMatch) {
        const meta = ALERT_META[alertMatch[1].toUpperCase()];
        const restLines = alertMatch[2]
          ? [alertMatch[2], ...quoteLines.slice(1)]
          : quoteLines.slice(1);
        nodes.push(
          <div key={`alert-${i}`} className={`md-alert ${meta.className}`}>
            <div className="md-alert-title">{meta.label}</div>
            {restLines.length > 0 && (
              <div className="md-alert-body">
                {renderFormattedText(restLines.join("\n"), onOpenFile)}
              </div>
            )}
          </div>
        );
      } else {
        nodes.push(
          <blockquote key={`q-${i}`} className="md-quote">
            {renderFormattedText(quoteLines.join("\n"), onOpenFile)}
          </blockquote>
        );
      }
      i = j;
      continue;
    }

    // 7. Lists (unordered, ordered, task lists)
    const listItem = parseListLine(line);
    if (listItem) {
      const indentLevel = Math.min(4, Math.floor(listItem.indent / 2));
      const padLeft = indentLevel > 0 ? 4 + indentLevel * 16 : undefined;
      if (listItem.checked !== undefined) {
        nodes.push(
          <div
            key={`li-${i}`}
            className={`md-li md-task ${listItem.checked ? "is-checked" : ""}`}
            style={padLeft !== undefined ? { paddingLeft: padLeft } : undefined}
          >
            <span className="md-task-box" aria-hidden="true">
              {listItem.checked ? "✓" : ""}
            </span>
            <span>{renderInline(listItem.content, onOpenFile)}</span>
          </div>
        );
      } else if (listItem.ordered) {
        nodes.push(
          <div
            key={`li-${i}`}
            className="md-li md-ol"
            style={padLeft !== undefined ? { paddingLeft: padLeft } : undefined}
          >
            <span className="md-ol-num">{listItem.marker}.</span>
            <span>{renderInline(listItem.content, onOpenFile)}</span>
          </div>
        );
      } else {
        nodes.push(
          <div
            key={`li-${i}`}
            className="md-li"
            style={padLeft !== undefined ? { paddingLeft: padLeft } : undefined}
          >
            <span className="md-bullet">•</span>
            <span>{renderInline(listItem.content, onOpenFile)}</span>
          </div>
        );
      }
      i++;
      continue;
    }

    // 8. Normal paragraph line
    nodes.push(
      <p key={`p-${i}`} className="md-p">
        {renderInline(line, onOpenFile)}
      </p>
    );
    i++;
  }

  return nodes;
}
