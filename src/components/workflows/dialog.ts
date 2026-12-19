import type {
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
} from "react";

export type DialogFocusControl = {
  dialogRef: RefObject<HTMLDivElement | null>;
  handleDialogKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
};
