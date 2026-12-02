import React, { useRef } from 'react';
import { createPortal } from 'react-dom';
import { useModalAccessibility } from '../hooks/useModalAccessibility';

export default function ModalPortal({ children, label, onClose, className, dismissOnBackdrop = true }) {
  const dialogRef = useRef(null);
  useModalAccessibility(true, onClose, dialogRef);

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      tabIndex={-1}
      className={className}
      onClick={event => {
        if (dismissOnBackdrop && event.target === event.currentTarget) onClose();
      }}
    >
      {children}
    </div>,
    document.body
  );
}
