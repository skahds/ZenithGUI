import type { AgentDecoration } from "../types";
import {
  AGENT_COLORS,
  AGENT_FRAMES,
  AGENT_ICON_LIST,
  AgentIconSvg,
  DecoratedAgentBadge,
} from "../icons";

interface DecorationPickerProps {
  decoration: AgentDecoration;
  onChange: (next: AgentDecoration) => void;
  onClose: () => void;
}

export function DecorationPicker({
  decoration,
  onChange,
  onClose,
}: DecorationPickerProps) {
  return (
    <div className="decoration-popover" onClick={(e) => e.stopPropagation()}>
      <div className="popover-header">
        <div className="popover-preview">
          <DecoratedAgentBadge decoration={decoration} size={28} active />
          <span>Agent Icon &amp; Frame</span>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} title="Done">
          ✕
        </button>
      </div>

      <div className="popover-group">
        <div className="popover-label">Icon</div>
        <div className="icon-grid">
          {AGENT_ICON_LIST.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`icon-choice ${decoration.icon === item.id ? "selected" : ""}`}
              title={item.label}
              onClick={() => onChange({ ...decoration, icon: item.id })}
            >
              <AgentIconSvg icon={item.id} size={15} />
            </button>
          ))}
        </div>
      </div>

      <div className="popover-group">
        <div className="popover-label">Accent</div>
        <div className="color-row">
          {AGENT_COLORS.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`color-swatch ${decoration.color === c.value ? "selected" : ""}`}
              style={{ backgroundColor: c.value }}
              title={c.label}
              onClick={() => onChange({ ...decoration, color: c.value })}
            />
          ))}
        </div>
      </div>

      <div className="popover-group">
        <div className="popover-label">Decoration</div>
        <div className="frame-row">
          {AGENT_FRAMES.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`frame-chip ${decoration.frame === f.id ? "selected" : ""}`}
              onClick={() => onChange({ ...decoration, frame: f.id })}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
