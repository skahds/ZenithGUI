import type { ReactNode } from "react";

type TokenKind =
  | "plain"
  | "kw"
  | "type"
  | "str"
  | "com"
  | "num"
  | "key"
  | "tag";

interface Token {
  kind: TokenKind;
  text: string;
}

const KEYWORDS_COMMON = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
  "crate", "default", "def", "del", "do", "elif", "else", "enum", "export",
  "extends", "finally", "fn", "for", "from", "fun", "function", "if", "impl",
  "import", "in", "interface", "is", "lambda", "let", "loop", "match", "mod",
  "mut", "new", "not", "or", "and", "package", "pass", "priv", "pub", "raise",
  "ref", "return", "select", "static", "struct", "super", "switch", "throw",
  "trait", "try", "type", "typeof", "unsafe", "use", "var", "where", "while",
  "with", "yield", "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES",
  "UPDATE", "SET", "DELETE", "JOIN", "LEFT", "RIGHT", "ON", "ORDER", "BY",
  "GROUP", "LIMIT", "CREATE", "TABLE", "AS", "AND", "OR", "NOT", "NULL",
]);

const TYPES_AND_LITERALS = new Set([
  "true", "false", "null", "undefined", "None", "True", "False", "self", "Self",
  "this", "Some", "Ok", "Err", "Result", "Option", "Vec", "String", "str", "bool",
  "usize", "isize", "u8", "u16", "u32", "u64", "i8", "i16", "i32", "i64", "f32",
  "f64", "number", "string", "boolean", "void", "any", "unknown", "never",
  "Promise", "Record", "React", "ReactNode",
]);

function usesHashComment(lang: string): boolean {
  return (
    lang === "python" ||
    lang === "yaml" ||
    lang === "toml" ||
    lang === "shell"
  );
}

function usesSlashComment(lang: string): boolean {
  return (
    lang === "typescript" ||
    lang === "tsx" ||
    lang === "javascript" ||
    lang === "jsx" ||
    lang === "rust" ||
    lang === "go" ||
    lang === "java" ||
    lang === "c" ||
    lang === "css" ||
    lang === "json"
  );
}

function tokenizeLine(line: string, lang: string): Token[] {
  if (lang === "text" || !line) {
    return [{ kind: "plain", text: line }];
  }

  if (lang === "markdown") {
    if (/^\s{0,3}#{1,6}\s/.test(line)) {
      return [{ kind: "kw", text: line }];
    }
    if (/^\s*```/.test(line)) {
      return [{ kind: "com", text: line }];
    }
    if (/^\s*>\s/.test(line)) {
      return [{ kind: "str", text: line }];
    }
  }

  const tokens: Token[] = [];
  const hashComment = usesHashComment(lang);
  const slashComment = usesSlashComment(lang);
  const len = line.length;
  let i = 0;

  const push = (kind: TokenKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      tokens.push({ kind, text });
    }
  };

  while (i < len) {
    const ch = line[i];

    // Line comments
    if (slashComment && ch === "/" && line[i + 1] === "/") {
      push("com", line.slice(i));
      break;
    }
    if (slashComment && ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end === -1) {
        push("com", line.slice(i));
        break;
      }
      push("com", line.slice(i, end + 2));
      i = end + 2;
      continue;
    }
    if (hashComment && ch === "#") {
      push("com", line.slice(i));
      break;
    }
    if ((lang === "sql" || lang === "lua") && ch === "-" && line[i + 1] === "-") {
      push("com", line.slice(i));
      break;
    }
    if ((lang === "html" || lang === "xml") && line.startsWith("<!--", i)) {
      const end = line.indexOf("-->", i + 4);
      if (end === -1) {
        push("com", line.slice(i));
        break;
      }
      push("com", line.slice(i, end + 3));
      i = end + 3;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < len) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      const strText = line.slice(i, j);
      // JSON / object key detection: `"key":`
      if (
        (lang === "json" || lang === "typescript" || lang === "tsx" || lang === "javascript" || lang === "jsx") &&
        ch === '"' &&
        /^\s*:/.test(line.slice(j))
      ) {
        push("key", strText);
      } else {
        push("str", strText);
      }
      i = j;
      continue;
    }

    // HTML / JSX tags
    if (
      (lang === "html" || lang === "xml" || lang === "tsx" || lang === "jsx") &&
      ch === "<" &&
      /[A-Za-z/]/.test(line[i + 1] || "")
    ) {
      let j = i + 1;
      if (line[j] === "/") j++;
      while (j < len && /[A-Za-z0-9_.:-]/.test(line[j])) j++;
      push("tag", line.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))) {
      let j = i + 1;
      while (j < len && /[0-9a-fA-FxXoObB._]/.test(line[j])) j++;
      push("num", line.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(line[j])) j++;
      const word = line.slice(i, j);
      if ((lang === "yaml" || lang === "toml") && /^\s*[:=]/.test(line.slice(j))) {
        push("key", word);
      } else if (KEYWORDS_COMMON.has(word)) {
        push("kw", word);
      } else if (TYPES_AND_LITERALS.has(word) || /^[A-Z][A-Za-z0-9_]*$/.test(word)) {
        push("type", word);
      } else {
        push("plain", word);
      }
      i = j;
      continue;
    }

    push("plain", ch);
    i++;
  }

  return tokens;
}

const MAX_HIGHLIGHT_LINES = 4000;

export function renderHighlightedCode(
  content: string,
  language: string,
  lineStart?: number,
  lineEnd?: number
): ReactNode {
  const lines = content.split("\n");
  const highlightSyntax = lines.length <= MAX_HIGHLIGHT_LINES && language !== "text";

  return (
    <div className="code-lines" role="region" aria-label="File contents">
      {lines.map((line, idx) => {
        const lineNum = idx + 1;
        const isHighlighted =
          lineStart !== undefined &&
          lineNum >= lineStart &&
          lineNum <= (lineEnd ?? lineStart);

        const tokens = highlightSyntax ? tokenizeLine(line, language) : null;

        return (
          <div
            key={lineNum}
            id={`preview-line-${lineNum}`}
            className={`code-line ${isHighlighted ? "is-target-line" : ""}`}
          >
            <span className="code-ln">{lineNum}</span>
            <span className="code-text">
              {tokens
                ? tokens.map((t, ti) =>
                    t.kind === "plain" ? (
                      t.text
                    ) : (
                      <span key={ti} className={`tok-${t.kind}`}>
                        {t.text}
                      </span>
                    )
                  )
                : line}
              {line.length === 0 ? "\u00A0" : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}
