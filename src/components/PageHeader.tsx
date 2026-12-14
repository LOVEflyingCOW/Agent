import { ChevronRight, Command, Search } from "lucide-react";
import type { ReactNode } from "react";

type PageHeaderProps = {
  section: string;
  title: string;
  actions?: ReactNode;
  readOnly?: boolean;
  onMenu: () => void;
  onCommand: () => void;
  onSearch?: () => void;
};

export function PageHeader({
  section,
  title,
  actions,
  readOnly = false,
  onMenu,
  onCommand,
  onSearch,
}: PageHeaderProps) {
  return (
    <header className="topbar page-topbar">
      <div className="topbar__left">
        <button className="icon-button mobile-menu" onClick={onMenu} aria-label="Open menu">
          <span className="hamburger-lines">
            <span />
            <span />
            <span />
          </span>
        </button>
        <div className="breadcrumbs">
          <button>{section}</button>
          <ChevronRight size={14} />
          <span>{title}</span>
        </div>
      </div>
      <div className="topbar__actions">
        {readOnly && (
          <span className="viewer-authority-pill" role="status">
            Read-only viewer
          </span>
        )}
        {onSearch && (
          <button className="quiet-button" onClick={onSearch}>
            <Search size={15} />
            <span>Search</span>
          </button>
        )}
        <button className="icon-button command-shortcut" onClick={onCommand} aria-label="Command menu">
          <Command size={16} />
        </button>
        {actions}
      </div>
    </header>
  );
}
