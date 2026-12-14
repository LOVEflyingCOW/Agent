import { Check, X } from "lucide-react";

export function Toast({ message, onClose }: { message: string; onClose: () => void }) {
  return (
    <div className="toast" role="status">
      <span><Check size={13} /></span>
      <p>{message}</p>
      <button onClick={onClose} aria-label="Dismiss notification"><X size={13} /></button>
    </div>
  );
}
