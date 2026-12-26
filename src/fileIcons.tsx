import type { ReactNode } from "react";

interface FileIconProps {
  name: string;
  ext: string;
  isDir: boolean;
  open?: boolean;
  size?: number;
}

const ICON_BASE = {
  viewBox: "0 0 24 24",
  fill: "none",
  strokeWidth: 1.85,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

function getFileColor(ext: string, name: string): string {
  const lower = name.toLowerCase();
  if (ext === "ts" || ext === "tsx" || ext === "mts" || ext === "cts") return "#38bdf8";
  if (ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") return "#fbbf24";
  if (ext === "rs") return "#fb923c";
  if (ext === "py" || ext === "pyw") return "#60a5fa";
  if (ext === "json" || ext === "jsonc") return "#facc15";
  if (ext === "md" || ext === "mdx" || ext === "markdown") return "#a5b4fc";
  if (ext === "css" || ext === "scss" || ext === "less") return "#c084fc";
  if (ext === "html" || ext === "htm" || ext === "xml" || ext === "svg") return "#f472b6";
  if (ext === "toml" || ext === "yaml" || ext === "yml" || ext === "ini") return "#94a3b8";
  if (ext === "sh" || ext === "bash" || ext === "ps1" || ext === "bat" || ext === "cmd") {
    return "#34d399";
  }
  if (
    ext === "png" ||
    ext === "jpg" ||
    ext === "jpeg" ||
    ext === "gif" ||
    ext === "webp" ||
    ext === "bmp" ||
    ext === "ico" ||
    ext === "avif"
  ) {
    return "#2dd4bf";
  }
  if (
    ext === "mp3" ||
    ext === "wav" ||
    ext === "ogg" ||
    ext === "oga" ||
    ext === "m4a" ||
    ext === "aac" ||
    ext === "flac" ||
    ext === "opus"
  ) {
    return "#fb7185";
  }
  if (ext === "mp4" || ext === "m4v" || ext === "webm" || ext === "mov") return "#f472b6";
  if (lower === "cargo.toml" || lower === "package.json") return "#fbbf24";
  return "#8b9bb4";
}

export function FileTypeIcon({
  name,
  ext,
  isDir,
  open = false,
  size = 15,
}: FileIconProps): ReactNode {
  if (isDir) {
    return (
      <svg
        width={size}
        height={size}
        {...ICON_BASE}
        stroke="#e2b96f"
        fill={open ? "rgba(226, 185, 111, 0.16)" : "none"}
      >
        {open ? (
          <path d="M5 19h14a2 2 0 0 0 1.9-1.4l1.6-5.6A1.5 1.5 0 0 0 21 10H9.5a2 2 0 0 0-1.9 1.4L5 19Zm0 0V6a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v2" />
        ) : (
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        )}
      </svg>
    );
  }

  const color = getFileColor(ext, name);

  // Image icon
  if (
    ext === "png" ||
    ext === "jpg" ||
    ext === "jpeg" ||
    ext === "gif" ||
    ext === "webp" ||
    ext === "svg" ||
    ext === "bmp" ||
    ext === "ico" ||
    ext === "avif"
  ) {
    return (
      <svg width={size} height={size} {...ICON_BASE} stroke={color}>
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <circle cx="8.5" cy="8.5" r="1.5" />
        <path d="M21 15l-5-5L5 21" />
      </svg>
    );
  }

  // Audio icon
  if (
    ext === "mp3" ||
    ext === "wav" ||
    ext === "ogg" ||
    ext === "oga" ||
    ext === "m4a" ||
    ext === "aac" ||
    ext === "flac" ||
    ext === "opus"
  ) {
    return (
      <svg width={size} height={size} {...ICON_BASE} stroke={color}>
        <path d="M9 18V5l12-2v13" />
        <circle cx="6" cy="18" r="3" />
        <circle cx="18" cy="16" r="3" />
      </svg>
    );
  }

  // Video icon
  if (ext === "mp4" || ext === "m4v" || ext === "webm" || ext === "mov") {
    return (
      <svg width={size} height={size} {...ICON_BASE} stroke={color}>
        <rect x="2" y="5" width="20" height="14" rx="2" />
        <polygon points="10 9 16 12 10 15 10 9" fill={color} />
      </svg>
    );
  }

  // Code icon (< >)
  if (
    ext === "ts" ||
    ext === "tsx" ||
    ext === "js" ||
    ext === "jsx" ||
    ext === "rs" ||
    ext === "py" ||
    ext === "go" ||
    ext === "java" ||
    ext === "c" ||
    ext === "cpp" ||
    ext === "h" ||
    ext === "hpp" ||
    ext === "html" ||
    ext === "css" ||
    ext === "scss" ||
    ext === "lua"
  ) {
    return (
      <svg width={size} height={size} {...ICON_BASE} stroke={color}>
        <polyline points="16 18 22 12 16 6" />
        <polyline points="8 6 2 12 8 18" />
      </svg>
    );
  }

  // Terminal / script icon
  if (ext === "sh" || ext === "bash" || ext === "ps1" || ext === "bat" || ext === "cmd") {
    return (
      <svg width={size} height={size} {...ICON_BASE} stroke={color}>
        <polyline points="4 17 10 11 4 5" />
        <line x1="12" y1="19" x2="20" y2="19" />
      </svg>
    );
  }

  // Config / JSON / YAML / TOML
  if (ext === "json" || ext === "jsonc" || ext === "toml" || ext === "yaml" || ext === "yml") {
    return (
      <svg width={size} height={size} {...ICON_BASE} stroke={color}>
        <path d="M8 3H6a2 2 0 0 0-2 2v4a2 2 0 0 1-2 2 2 2 0 0 1 2 2v4a2 2 0 0 0 2 2h2" />
        <path d="M16 3h2a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2 2 2 0 0 0-2 2v4a2 2 0 0 1-2 2h-2" />
      </svg>
    );
  }

  // Generic / text / markdown file
  return (
    <svg width={size} height={size} {...ICON_BASE} stroke={color}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="8" y1="13" x2="16" y2="13" />
      <line x1="8" y1="17" x2="13" y2="17" />
    </svg>
  );
}
