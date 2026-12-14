import {
  Check,
  Database,
  FileText,
  Image,
  Link2,
  LoaderCircle,
  MoreHorizontal,
  Plus,
  Search,
  Sparkles,
  Upload,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { LibraryItem } from "../types";
import { PageHeader } from "./PageHeader";

type LibraryViewProps = {
  items: LibraryItem[];
  canMutate: boolean;
  onUploadFiles: (files: File[]) => Promise<LibraryItem[]>;
  onRemoveItem: (itemId: string) => Promise<void>;
  onMenu: () => void;
  onCommand: () => void;
  onNotify: (message: string) => void;
};

export function LibraryView({
  items,
  canMutate,
  onUploadFiles,
  onRemoveItem,
  onMenu,
  onCommand,
  onNotify,
}: LibraryViewProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | LibraryItem["type"]>("all");
  const [selectedId, setSelectedId] = useState(items[0]?.id);
  const [uploading, setUploading] = useState(false);
  const [removingId, setRemovingId] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(
    () =>
      items.filter((item) => {
        const matchesFilter = filter === "all" || item.type === filter;
        return (
          matchesFilter &&
          `${item.name} ${item.source}`.toLowerCase().includes(query.toLowerCase())
        );
      }),
    [filter, items, query],
  );
  const selected = items.find((item) => item.id === selectedId) || items[0];

  const handleUpload = async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    try {
      const next = await onUploadFiles(Array.from(files));
      if (next.length) {
        setSelectedId(next[0].id);
        onNotify(
          `${next.length} file${next.length === 1 ? "" : "s"} indexed and ready for chat`,
        );
      } else {
        onNotify("No supported text files were indexed");
      }
    } catch (error) {
      onNotify(
        error instanceof Error ? error.message : "Knowledge ingestion failed",
      );
    } finally {
      setUploading(false);
    }
  };

  const handleRemove = async (itemId: string) => {
    setRemovingId(itemId);
    try {
      await onRemoveItem(itemId);
      const remaining = items.filter((item) => item.id !== itemId);
      setSelectedId(remaining[0]?.id);
      onNotify("Knowledge source removed");
    } catch (error) {
      onNotify(
        error instanceof Error ? error.message : "Knowledge source could not be removed",
      );
    } finally {
      setRemovingId("");
    }
  };

  return (
    <section className="page-view library-view">
      <PageHeader
        section="Shared context"
        title="Knowledge"
        readOnly={!canMutate}
        onMenu={onMenu}
        onCommand={onCommand}
        onSearch={() => document.getElementById("library-search")?.focus()}
        actions={canMutate ? (
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                void handleUpload(event.target.files);
                event.target.value = "";
              }}
            />
            <button
              className="primary-button"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploading ? <LoaderCircle className="spin" size={16} /> : <Upload size={16} />}
              {uploading ? "Indexing" : "Add knowledge"}
            </button>
          </>
        ) : undefined}
      />
      <div className="page-scroll">
        <div className="page-container">
          <div className="page-title-row">
            <div>
              <span className="eyebrow">Retrieval workspace</span>
              <h1>Knowledge library</h1>
              <p>Connect the sources your agents should use, cite, and remember.</p>
            </div>
            <div className="index-health">
              <span><Check size={14} /></span>
              <div>
                <strong>Index is healthy</strong>
                <small>{items.filter((item) => item.indexed).length} sources searchable</small>
              </div>
            </div>
          </div>

          <div className="knowledge-banner">
            <div className="knowledge-banner__icon"><Sparkles size={20} /></div>
            <div>
              <strong>Bring the right context to every task</strong>
              <p>Uploaded sources are chunked, indexed, and available in project conversations.</p>
            </div>
            <button
              className="quiet-button"
              disabled={uploading || !canMutate}
              onClick={() => fileInputRef.current?.click()}
              title={canMutate ? undefined : "Viewer access is read-only"}
            >
              {uploading ? "Indexing files" : "Upload files"}
              <Plus size={14} />
            </button>
          </div>

          <div className="library-toolbar">
            <div className="page-search">
              <Search size={15} />
              <input
                id="library-search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search knowledge"
              />
            </div>
            <div className="library-filters">
              {(["all", "document", "dataset", "link", "image"] as const).map((value) => (
                <button
                  key={value}
                  className={filter === value ? "active" : ""}
                  onClick={() => setFilter(value)}
                >
                  {value === "all" ? "All sources" : value[0].toUpperCase() + value.slice(1)}
                </button>
              ))}
            </div>
          </div>

          <div className="library-layout">
            <div className="library-table">
              <div className="library-table__head">
                <span>Name</span>
                <span>Source</span>
                <span>Updated</span>
                <span>Status</span>
              </div>
              {filtered.map((item) => (
                <button
                  className={`library-row ${selected?.id === item.id ? "library-row--active" : ""}`}
                  key={item.id}
                  onClick={() => setSelectedId(item.id)}
                >
                  <span className="library-name">
                    <span className={`library-icon library-icon--${item.type}`}>
                      {item.type === "document" ? <FileText size={16} /> : null}
                      {item.type === "dataset" ? <Database size={16} /> : null}
                      {item.type === "link" ? <Link2 size={16} /> : null}
                      {item.type === "image" ? <Image size={16} /> : null}
                    </span>
                    <span>
                      <strong>{item.name}</strong>
                      <small>{item.size}</small>
                    </span>
                  </span>
                  <span className="library-source">{item.source}</span>
                  <span>{item.updatedAt}</span>
                  <span className={item.indexed ? "indexed-pill" : "processing-pill"}>
                    {item.indexed ? "Indexed" : "Metadata"}
                  </span>
                </button>
              ))}
              {!filtered.length && (
                <div className="empty-list">
                  <Search size={20} />
                  <strong>No matching sources</strong>
                  <span>Try another search or add a new source.</span>
                </div>
              )}
            </div>

            {selected && (
              <aside className="library-inspector">
                <header>
                  <span className={`library-icon library-icon--${selected.type}`}>
                    {selected.type === "document" ? <FileText size={19} /> : null}
                    {selected.type === "dataset" ? <Database size={19} /> : null}
                    {selected.type === "link" ? <Link2 size={19} /> : null}
                    {selected.type === "image" ? <Image size={19} /> : null}
                  </span>
                  <button className="icon-button"><MoreHorizontal size={17} /></button>
                </header>
                <div>
                  <span className="eyebrow">{selected.type}</span>
                  <h2>{selected.name}</h2>
                  <p>{selected.source}</p>
                </div>
                <dl>
                  <div>
                    <dt>Status</dt>
                    <dd className={selected.indexed ? "success-text" : ""}>
                      {selected.indexed ? (
                        <>
                          <Check size={12} /> Searchable
                        </>
                      ) : (
                        "Metadata only"
                      )}
                    </dd>
                  </div>
                  <div><dt>Updated</dt><dd>{selected.updatedAt}</dd></div>
                  <div><dt>Size</dt><dd>{selected.size}</dd></div>
                  <div><dt>Scope</dt><dd>This workspace</dd></div>
                </dl>
                <div className="retrieval-preview">
                  <span className="eyebrow">Retrieval</span>
                  <p>
                    {selected.indexed
                      ? "This source is chunked and searched when a chat request matches its content. Search results are included in the model context."
                      : "This item has metadata only. Upload a supported text or code file to make its content searchable."}
                  </p>
                  <span>{selected.indexed ? "Lexical search · workspace scoped" : "Not indexed"}</span>
                </div>
                <button
                  className="danger-quiet-button"
                  disabled={removingId === selected.id || !canMutate}
                  onClick={() => void handleRemove(selected.id)}
                  title={canMutate ? undefined : "Viewer access is read-only"}
                >
                  {removingId === selected.id ? "Removing..." : "Remove source"}
                </button>
              </aside>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
