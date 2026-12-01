import { ReactNode } from "react";

interface Props {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  /**
   * Docked to the right edge at full height, over a lighter scrim, so what is
   * behind it stays readable. For editors of something listed in the sidebar,
   * where seeing the list is part of filling the form in.
   */
  side?: boolean;
}

export function Modal({ title, onClose, children, footer, width, side }: Props) {
  const sizing = width ? (side ? { width } : { minWidth: width }) : undefined;
  return (
    <div
      className={`modal-backdrop${side ? " side" : ""}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={`modal${side ? " side" : ""}`} style={sizing}>
        <div className="modal-header">
          <span>{title}</span>
          <button onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}
