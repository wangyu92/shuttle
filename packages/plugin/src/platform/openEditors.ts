// Text typed in an open editor reaches the disk about 2 s later (TextFileView.requestSave). The engine
// sees only the disk, so a restore first has these views saved: otherwise that text would not become a
// version before the file is replaced.

interface LeafLike { view?: { file?: { path: string } | null; save?: unknown } | null }
/** The part of Obsidian's Workspace used here (structural, so tests can pass a fake). */
export interface LeavesLike { iterateAllLeaves(cb: (leaf: LeafLike) => unknown): void }

/** An open editor of the file could not be saved; the caller must not go on. */
export class SaveOpenError extends Error {
  constructor(cause: unknown) {
    super("an open editor could not be saved", { cause });
    this.name = "SaveOpenError";
  }
}

/** Save every open editor (main window, sidebars, pop-outs) that shows one of `paths`. */
export async function saveOpenEditors(ws: LeavesLike, paths: readonly string[]): Promise<void> {
  const want = new Set(paths.map((p) => p.normalize("NFC")));
  const views: Array<{ save(): unknown }> = [];
  ws.iterateAllLeaves((leaf) => {
    const v = leaf.view;
    if (v?.file && typeof v.save === "function" && want.has(v.file.path.normalize("NFC"))) views.push(v as { save(): unknown });
  });
  try {
    for (const v of views) await v.save();
  } catch (e) {
    throw new SaveOpenError(e);
  }
}
