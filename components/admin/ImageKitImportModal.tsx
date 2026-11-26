"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import { AlertCircle, ArrowLeft, CheckCircle2, Download, FolderOpen, RefreshCw, X } from "lucide-react";
import { auth } from "@/lib/firebase";
import { GALLERY_CATEGORIES, titleFromFilename, formatBytes, type GalleryItem } from "@/lib/gallery/types";
import { getExistingGalleryImageKitFileIds, importImageKitAssetToGallery } from "@/lib/gallery/service";

interface ImageKitAsset {
  type: "file" | "folder";
  fileId: string;
  name: string;
  filePath: string;
  url: string;
  thumbnail: string;
  fileType: string;
  size: number;
  mime: string;
  createdAt: string;
}

interface ImportRow {
  asset: ImageKitAsset;
  selected: boolean;
  title: string;
  category: string;
  description: string;
  status: "idle" | "importing" | "done" | "skipped" | "error";
  errorMsg?: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  notify: (kind: "success" | "error", msg: string) => void;
  galleryItems: GalleryItem[];
  nextOrderIndex: number;
}

const ROOT = "/timber/gallery/";

function folderToCategory(folderPath: string): string {
  // /timber/gallery/Chairs/ -> Chairs
  const parts = folderPath.replace(/\/+$/, "").split("/").filter(Boolean);
  const last = parts[parts.length - 1] || "";
  // Match against known categories case-insensitively
  const match = GALLERY_CATEGORIES.find((c) => c.toLowerCase() === last.toLowerCase());
  return match || (last && last !== "gallery" ? last : "Other");
}

async function getIdToken(): Promise<string> {
  const user = auth.currentUser;
  if (!user) throw new Error("You must be signed in as an admin.");
  return user.getIdToken();
}

export function ImageKitImportModal({ open, onClose, notify, galleryItems, nextOrderIndex }: Props) {
  const [currentPath, setCurrentPath] = useState(ROOT);
  const [folders, setFolders] = useState<ImageKitAsset[]>([]);
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [skip, setSkip] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0, success: 0, skipped: 0, failed: 0 });
  const [error, setError] = useState<string | null>(null);

  const importedIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of galleryItems) {
      if (item.imageKitFileId) set.add(item.imageKitFileId);
    }
    return set;
  }, [galleryItems]);

  const importedIdsRef = useRef(importedIds);
  importedIdsRef.current = importedIds;

  const fetchList = useCallback(async (path: string, nextSkip: number, append: boolean) => {
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    try {
      const token = await getIdToken();
      const params = new URLSearchParams({
        path,
        skip: String(nextSkip),
        limit: "100",
        includeFolder: nextSkip === 0 ? "true" : "false",
      });
      const res = await fetch(`/api/imagekit/list?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Failed to list files (${res.status})`);
      }

      const items: ImageKitAsset[] = Array.isArray(data.items) ? data.items : [];
      const newFolders = items.filter((i) => i.type === "folder");
      const newFiles = items.filter((i) => i.type === "file" && i.fileId);

      console.info("[imagekit-import] list", {
        requestedPath: path,
        skip: nextSkip,
        folderCount: newFolders.length,
        fileCount: newFiles.length,
        hasMore: !!data.hasMore,
      });

      if (nextSkip === 0) {
        setFolders(newFolders);
      }

      const known = importedIdsRef.current;
      const defaultCategory = folderToCategory(path);
      const newRows: ImportRow[] = newFiles.map((asset) => ({
        asset,
        selected: !known.has(asset.fileId),
        title: titleFromFilename(asset.name),
        category: defaultCategory === "gallery" ? "Other" : defaultCategory,
        description: "",
        status: known.has(asset.fileId) ? "skipped" : "idle",
      }));

      setRows((prev) => (append ? [...prev, ...newRows] : newRows));
      setSkip(nextSkip);
      setHasMore(!!data.hasMore);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to load ImageKit files";
      setError(msg);
      if (!append) {
        setFolders([]);
        setRows([]);
      }
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      setCurrentPath(ROOT);
      setSkip(0);
      setHasMore(false);
      setProgress({ done: 0, total: 0, success: 0, skipped: 0, failed: 0 });
      fetchList(ROOT, 0, false);
    }
  }, [open, fetchList]);

  // Update row statuses when importedIds changes (e.g. after import or external changes)
  useEffect(() => {
    setRows((prev) =>
      prev.map((r) =>
        importedIds.has(r.asset.fileId) && r.status !== "done"
          ? { ...r, status: "skipped", selected: false }
          : r
      )
    );
  }, [importedIds]);

  const normalizeClientPath = (path: string) => {
    let p = (path || ROOT).trim();
    if (!p.startsWith("/")) p = `/${p}`;
    p = p.replace(/\/+/g, "/");
    if (!p.endsWith("/")) p = `${p}/`;
    if (!p.startsWith(ROOT) || p.includes("..")) return ROOT;
    return p;
  };

  const navigateTo = (path: string) => {
    const next = normalizeClientPath(path);
    setCurrentPath(next);
    setSkip(0);
    setHasMore(false);
    setProgress({ done: 0, total: 0, success: 0, skipped: 0, failed: 0 });
    fetchList(next, 0, false);
  };

  const selectableRows = rows.filter((r) => r.status === "idle" || r.status === "error");
  const allSelected = selectableRows.length > 0 && selectableRows.every((r) => r.selected);

  const toggleAll = () => {
    const next = !allSelected;
    setRows((prev) =>
      prev.map((r) =>
        r.status === "idle" || r.status === "error" ? { ...r, selected: next } : r
      )
    );
  };

  const toggleRow = (fileId: string) => {
    setRows((prev) =>
      prev.map((r) => (r.asset.fileId === fileId ? { ...r, selected: !r.selected } : r))
    );
  };

  const updateRow = (fileId: string, patch: Partial<ImportRow>) => {
    setRows((prev) => prev.map((r) => (r.asset.fileId === fileId ? { ...r, ...patch } : r)));
  };

  const loadMore = () => {
    if (!hasMore || loadingMore) return;
    fetchList(currentPath, skip + 100, true);
  };

  const doImport = async (onlySelected: boolean) => {
    const candidates = rows.filter(
      (r) => (onlySelected ? r.selected : true) && (r.status === "idle" || r.status === "error")
    );
    if (candidates.length === 0) return;

    setImporting(true);
    setProgress({ done: 0, total: candidates.length, success: 0, skipped: 0, failed: 0 });

    // Fresh duplicate check
    let existingSet = new Set(importedIds);
    try {
      const fresh = await getExistingGalleryImageKitFileIds(candidates.map((c) => c.asset.fileId));
      fresh.forEach((id) => existingSet.add(id));
    } catch {
      // fall back to in-memory set
    }

    // Compute starting orderIndex based on current gallery + already queued in this run
    let orderCounter = nextOrderIndex;
    const currentMaxInRows = 0; // we'll increment per success

    // Import sequentially in small batches to avoid timeouts/rate limits
    let success = 0;
    let skipped = 0;
    let failed = 0;

    for (let i = 0; i < candidates.length; i++) {
      const row = candidates[i];
      if (existingSet.has(row.asset.fileId)) {
        updateRow(row.asset.fileId, { status: "skipped", selected: false, errorMsg: undefined });
        skipped++;
        setProgress({ done: i + 1, total: candidates.length, success, skipped, failed });
        continue;
      }

      updateRow(row.asset.fileId, { status: "importing", errorMsg: undefined });
      try {
        await importImageKitAssetToGallery(
          {
            fileId: row.asset.fileId,
            filePath: row.asset.filePath,
            url: row.asset.url,
            name: row.asset.name,
            size: row.asset.size,
            mime: row.asset.mime,
          },
          {
            title: row.title || titleFromFilename(row.asset.name),
            description: row.description || "",
            category: row.category || "Other",
            isActive: true,
            orderIndex: orderCounter++,
          }
        );
        existingSet.add(row.asset.fileId);
        success++;
        updateRow(row.asset.fileId, { status: "done", selected: false });
      } catch (err: unknown) {
        failed++;
        const msg = err instanceof Error ? err.message : "Import failed";
        updateRow(row.asset.fileId, { status: "error", errorMsg: msg });
      }
      setProgress({ done: i + 1, total: candidates.length, success, skipped, failed });

      // Yield to browser every few items to avoid freezing
      if (i % 5 === 4) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    setImporting(false);
    if (failed === 0) {
      notify("success", `Imported ${success} image(s)${skipped ? `, ${skipped} skipped` : ""}.`);
    } else {
      notify("error", `Imported ${success}, skipped ${skipped}, failed ${failed}. You can retry failed items.`);
    }
  };

  const retryFailed = () => doImport(false);

  const breadcrumbs = useMemo(() => {
    const rel = currentPath.startsWith(ROOT) ? currentPath.slice(ROOT.length) : "";
    const parts = rel.split("/").filter(Boolean);
    const crumbs = [{ label: "gallery", path: ROOT }];
    let acc = ROOT;
    for (const p of parts) {
      const nextAcc = `${acc}${p}/`;
      // Defensive: avoid duplicate consecutive segments in breadcrumbs
      if (crumbs[crumbs.length - 1]?.path === nextAcc) continue;
      acc = nextAcc;
      crumbs.push({ label: p, path: acc });
    }
    return crumbs;
  }, [currentPath]);

  if (!open) return null;

  const selectedCount = rows.filter((r) => r.selected && (r.status === "idle" || r.status === "error")).length;

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-lg shadow-xl w-full max-w-6xl max-h-[92vh] overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b">
          <div>
            <h2 className="text-xl font-serif text-timber-darkwood flex items-center gap-2">
              <Download className="w-5 h-5" /> Import from ImageKit
            </h2>
            <p className="text-xs text-gray-500 mt-0.5">
              Browse existing ImageKit assets and import them into the gallery without re-uploading.
            </p>
          </div>
          <button type="button" onClick={onClose} className="text-gray-500 hover:text-gray-800">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="px-6 py-3 border-b bg-gray-50 flex flex-wrap items-center gap-3 justify-between">
          <div className="flex items-center gap-2 text-sm flex-wrap">
            {currentPath !== ROOT && (
              <button
                type="button"
                onClick={() => navigateTo(breadcrumbs[breadcrumbs.length - 2]?.path || ROOT)}
                disabled={loading || importing}
                className="inline-flex items-center gap-1 px-2 py-1 text-xs border rounded-md hover:bg-white disabled:opacity-50 mr-1"
              >
                <ArrowLeft className="w-3.5 h-3.5" /> Up
              </button>
            )}
            {breadcrumbs.map((c, i) => (
              <span key={c.path} className="flex items-center gap-2">
                {i > 0 && <span className="text-gray-400">/</span>}
                <button
                  type="button"
                  onClick={() => navigateTo(c.path)}
                  className={`hover:underline ${i === breadcrumbs.length - 1 ? "font-medium text-timber-darkwood" : "text-timber-teal"}`}
                >
                  {c.label}
                </button>
              </span>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => fetchList(currentPath, 0, false)}
              disabled={loading || importing}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs border rounded-md hover:bg-white disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh
            </button>
          </div>
        </div>

        {error && (
          <div className="px-6 py-3 bg-red-50 text-red-700 text-sm border-b">{error}</div>
        )}

        <div className="flex-1 overflow-y-auto px-6 py-4">
          {/* Folders */}
          {folders.length > 0 && (
            <div className="mb-4">
              <h3 className="text-xs font-medium text-gray-600 mb-2 uppercase tracking-wide">Folders</h3>
              <div className="flex flex-wrap gap-2">
                {folders.map((f) => {
                  const fallbackPath = `${currentPath.endsWith("/") ? currentPath : `${currentPath}/`}${f.name}`;
                  const targetPathRaw = f.filePath || fallbackPath;
                  const targetPath = targetPathRaw.endsWith("/") ? targetPathRaw : `${targetPathRaw}/`;
                  return (
                    <button
                      key={targetPath || f.name}
                      type="button"
                      onClick={() => navigateTo(targetPath)}
                      className="inline-flex items-center gap-2 px-3 py-2 border rounded-md hover:bg-gray-50 text-sm"
                    >
                      <FolderOpen className="w-4 h-4 text-timber-teal" />
                      {f.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Files */}
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-xs font-medium text-gray-600 uppercase tracking-wide">
              Files ({rows.length}{hasMore ? "+" : ""})
            </h3>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={toggleAll}
                disabled={importing || selectableRows.length === 0}
                className="text-xs px-3 py-1 border rounded hover:bg-gray-50 disabled:opacity-50"
              >
                {allSelected ? "Unselect All" : "Select All"}
              </button>
            </div>
          </div>

          {loading ? (
            <div className="py-12 text-center text-gray-500 text-sm">Loading ImageKit assets…</div>
          ) : rows.length === 0 ? (
            <div className="py-12 text-center text-gray-500 text-sm">
              No files found in this folder.
            </div>
          ) : (
            <div className="space-y-3">
              {rows.map((row) => {
                const alreadyImported = importedIds.has(row.asset.fileId) || row.status === "done" || row.status === "skipped";
                const isDone = row.status === "done";
                const isSkipped = row.status === "skipped";
                return (
                  <div
                    key={row.asset.fileId}
                    className={`border rounded-lg p-3 flex flex-col md:flex-row gap-3 ${alreadyImported ? "bg-gray-50" : "bg-white"}`}
                  >
                    <div className="flex items-start gap-3 md:w-[340px] shrink-0">
                      <input
                        type="checkbox"
                        checked={row.selected}
                        disabled={importing || isDone || isSkipped || row.status === "importing"}
                        onChange={() => toggleRow(row.asset.fileId)}
                        className="mt-2 w-4 h-4 accent-timber-teal"
                        aria-label={`Select ${row.asset.name}`}
                      />
                      <div className="relative w-20 h-20 rounded border bg-gray-100 overflow-hidden shrink-0">
                        {row.asset.thumbnail || row.asset.url ? (
                          <Image
                            src={row.asset.thumbnail || row.asset.url}
                            alt={row.asset.name}
                            fill
                            unoptimized
                            className="object-cover"
                          />
                        ) : null}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-gray-800 truncate" title={row.asset.name}>{row.asset.name}</p>
                        <p className="text-[11px] text-gray-500 truncate" title={row.asset.filePath}>{row.asset.filePath}</p>
                        <p className="text-[11px] text-gray-500">{formatBytes(row.asset.size)}</p>
                        <div className="mt-1">
                          {isDone ? (
                            <span className="inline-flex items-center gap-1 text-[11px] text-green-700"><CheckCircle2 className="w-3 h-3" /> Imported</span>
                          ) : isSkipped ? (
                            <span className="inline-flex items-center gap-1 text-[11px] text-amber-700"><CheckCircle2 className="w-3 h-3" /> Already imported</span>
                          ) : row.status === "importing" ? (
                            <span className="text-[11px] text-timber-teal">Importing…</span>
                          ) : row.status === "error" ? (
                            <span className="inline-flex items-center gap-1 text-[11px] text-red-700"><AlertCircle className="w-3 h-3" /> {row.errorMsg || "Failed"}</span>
                          ) : (
                            <span className="text-[11px] text-gray-500">Not imported</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex-1 grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <input
                        type="text"
                        value={row.title}
                        disabled={importing || isDone || isSkipped}
                        onChange={(e) => updateRow(row.asset.fileId, { title: e.target.value })}
                        placeholder="Title"
                        className="px-2.5 py-1.5 text-sm border rounded bg-white disabled:bg-gray-100"
                      />
                      <select
                        value={row.category}
                        disabled={importing || isDone || isSkipped}
                        onChange={(e) => updateRow(row.asset.fileId, { category: e.target.value })}
                        className="px-2.5 py-1.5 text-sm border rounded bg-white disabled:bg-gray-100"
                      >
                        {GALLERY_CATEGORIES.map((c) => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                        {!(GALLERY_CATEGORIES as readonly string[]).includes(row.category) && row.category ? (
                          <option value={row.category}>{row.category}</option>
                        ) : null}
                      </select>
                      <input
                        type="text"
                        value={row.description}
                        disabled={importing || isDone || isSkipped}
                        onChange={(e) => updateRow(row.asset.fileId, { description: e.target.value })}
                        placeholder="Caption (optional)"
                        className="px-2.5 py-1.5 text-sm border rounded bg-white disabled:bg-gray-100"
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {hasMore && (
            <div className="mt-4 text-center">
              <button
                type="button"
                onClick={loadMore}
                disabled={loadingMore || importing}
                className="px-4 py-2 border rounded-md text-sm hover:bg-gray-50 disabled:opacity-50"
              >
                {loadingMore ? "Loading…" : "Load more"}
              </button>
            </div>
          )}
        </div>

        <div className="px-6 py-4 border-t bg-gray-50 flex flex-col sm:flex-row gap-3 sm:items-center sm:justify-between">
          <div className="text-xs text-gray-600">
            {importing ? (
              <span>Importing {progress.done}/{progress.total} · {progress.success} success · {progress.skipped} skipped · {progress.failed} failed</span>
            ) : (
              <span>{selectedCount} selected · {rows.filter((r) => r.status === "done").length} imported this session</span>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {progress.failed > 0 && !importing && (
              <button
                type="button"
                onClick={retryFailed}
                className="px-4 py-2 border border-amber-300 text-amber-800 rounded-md hover:bg-amber-50 text-sm font-medium"
              >
                Retry Failed
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              disabled={importing}
              className="px-4 py-2 border border-gray-300 text-gray-700 rounded-md hover:bg-white text-sm font-medium disabled:opacity-50"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => doImport(true)}
              disabled={importing || selectedCount === 0}
              className="px-4 py-2 bg-timber-teal text-white rounded-md hover:bg-timber-darkwood text-sm font-medium disabled:opacity-50"
            >
              {importing ? "Importing…" : `Import Selected (${selectedCount})`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
