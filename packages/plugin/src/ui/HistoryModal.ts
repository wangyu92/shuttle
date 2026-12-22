// Version history of one file (design §5.2.2 item 2, §5.8 `version-history`): the versions the server
// keeps, a preview of the chosen one, line changes against the current version, restore. Drawing only;
// the logic is in historyState.ts. Note text goes in with setText.

import { Modal, Setting, type App } from "obsidian";
import type { HistoryEntry, RestoreResult } from "@shuttle/protocol";
import { t } from "../i18n";
import type { DiffView } from "./diffView";
import { humanSize, localTime } from "./format";
import { HistoryState, type HistoryPart } from "./historyState";
import { ConfirmModal, copyText } from "./modals";
import type { RecoveryHost } from "./recovery";
import { redraw, rowButton } from "./rows";

const SIGN = { same: " ", del: "−", add: "+" } as const;

export class HistoryModal extends Modal {
  private readonly state: HistoryState;
  private readonly rows = new Map<number, HTMLElement>();
  private pathEl: HTMLElement | null = null;
  private msg: HTMLElement | null = null;
  private list: HTMLElement | null = null;
  private view: HTMLElement | null = null;

  /** `ref`: a vault path, or the fileId of a deleted file whose last path is `label`. */
  constructor(app: App, private readonly host: RecoveryHost, ref: string, label: string, onRestored?: (r: RestoreResult) => void) {
    super(app);
    this.state = new HistoryState(host, ref, label, (part) => this.draw(part), onRestored);
  }

  override onOpen(): void {
    this.modalEl.addClass("shuttle-history-modal");
    this.titleEl.setText(t("hist.title"));
    this.pathEl = this.contentEl.createDiv({ cls: "shuttle-hist-path", text: this.state.path });
    const keep = this.host.retention();
    if (keep) this.contentEl.createDiv({ cls: "setting-item-description", text: t("hist.retention", { note: keep.noteDays, att: keep.attachmentDays }) });
    this.msg = this.contentEl.createDiv({ cls: "shuttle-msg shuttle-error", attr: { role: "alert" } });
    const panes = this.contentEl.createDiv({ cls: "shuttle-hist" });
    this.list = panes.createDiv({ cls: "shuttle-hist-list" });
    this.view = panes.createDiv({ cls: "shuttle-hist-view" });
    void this.state.load();
  }

  private draw(part: HistoryPart): void {
    const { list, view } = this;
    if (!list || !view) return;
    this.pathEl?.setText(this.state.path);
    this.msg?.setText(this.state.message ?? "");
    if (part === "list") redraw(list, () => this.drawList(list));
    else {
      for (const [seq, el] of this.rows) this.mark(el, seq);
      view.empty();
      this.drawView(view);
    }
  }

  private mark(el: HTMLElement, seq: number): void {
    const on = this.state.selected?.seq === seq;
    el.setAttr("aria-pressed", on ? "true" : "false");
    if (on) el.addClass("is-selected");
    else el.removeClass("is-selected");
  }

  // ---------- the versions ----------

  private drawList(el: HTMLElement): void {
    const s = this.state;
    this.rows.clear();
    for (const e of s.entries) this.drawRow(el, e);
    if (s.loading) el.createDiv({ cls: "shuttle-log-empty", text: t("hist.loading") });
    else if (s.listError !== null) {
      el.createDiv({ cls: "shuttle-msg shuttle-error", text: s.listError });
      new Setting(el).addButton((b) => b.setButtonText(t("btn.tryAgain")).onClick(() => { void (s.entries.length ? s.more() : s.load()); }));
    } else if (s.entries.length === 0) el.createDiv({ cls: "shuttle-log-empty", text: t("hist.none") });
    else if (s.next !== null) new Setting(el).addButton((b) => b.setButtonText(t("btn.loadMore")).onClick(() => { void s.more(); }));
  }

  private drawRow(el: HTMLElement, e: HistoryEntry): void {
    const row = rowButton(el, "shuttle-row", () => { void this.state.select(e); });
    this.rows.set(e.seq, row);
    this.mark(row, e.seq);
    const top = row.createDiv({ cls: "shuttle-row-top" });
    top.createSpan({ cls: "shuttle-row-title", text: localTime(e.ts) });
    if (e.isHead && e.kind !== "del") top.createSpan({ cls: "shuttle-tag", text: t("hist.tag.current") });
    if (e.kind === "del") top.createSpan({ cls: "shuttle-tag", text: t("hist.tag.deleted") });
    if (e.kind === "archive") top.createSpan({ cls: "shuttle-tag", text: t("hist.tag.archive") });
    if (e.unreadable) top.createSpan({ cls: "shuttle-tag", text: t("hist.tag.unreadable") });
    const info = [e.deviceName ?? t("hist.unknownDevice")];
    if (e.size !== null) info.push(humanSize(e.size));
    row.createDiv({ cls: "shuttle-row-info", text: info.join(", ") });
    if (e.path !== null && e.path !== this.state.path) row.createDiv({ cls: "shuttle-row-info", text: t("hist.oldName", { path: e.path }) });
  }

  // ---------- the chosen version ----------

  private drawView(el: HTMLElement): void {
    const s = this.state;
    if (s.restoring) el.createDiv({ cls: "shuttle-banner", text: t("hist.restoring") });
    const e = s.selected;
    if (!e) {
      if (s.entries.length && !s.restoring) el.createDiv({ cls: "shuttle-log-empty", text: t("hist.pick") });
      return;
    }
    if (s.canCompare) {
      new Setting(el).setName(t("hist.changes")).setDesc(t("hist.changesDesc"))
        .addToggle((x) => x.setValue(s.comparing).onChange((v) => { void s.setComparing(v); }));
    }
    const p = s.preview;
    if (p.kind === "loading") el.createDiv({ cls: "shuttle-log-empty", text: t("hist.loadingVersion") });
    else if (p.kind === "info") el.createDiv({ cls: "shuttle-log-empty", text: p.text });
    else if (p.kind === "error") el.createDiv({ cls: "shuttle-msg shuttle-error", text: p.text });
    else if (p.kind === "image") this.drawImage(el, p.url, e);
    else if (p.kind === "text") {
      if (s.canCompare && s.comparing) this.drawChanges(el);
      else if (p.text === "") el.createDiv({ cls: "shuttle-log-empty", text: t("hist.empty") });
      else el.createEl("pre", { cls: "shuttle-preview" }).setText(p.text);
    }
    const text = s.copyable();
    if (text === null && !e.restorable) return;
    const row = new Setting(el);
    if (text !== null) row.addButton((b) => b.setButtonText(t("btn.copy")).onClick(() => { void copyText(text, "notice.copied"); }));
    if (e.restorable) row.addButton((b) => b.setButtonText(t("btn.restore")).setCta().setDisabled(!s.canRestore).onClick(() => this.confirm(e)));
  }

  private drawImage(el: HTMLElement, url: string, e: HistoryEntry): void {
    const img = el.createEl("img", { cls: "shuttle-hist-image", attr: { src: url, alt: e.path ?? this.state.path } });
    img.addEventListener("error", () => {          // a format this device cannot draw (HEIC, TIFF)
      if (this.view === null || this.state.selected?.seq !== e.seq) return;
      const note = el.createDiv({ cls: "shuttle-log-empty", text: t("hist.noPreview", { size: humanSize(e.size ?? 0) }) });
      img.replaceWith(note);
    });
  }

  private drawChanges(el: HTMLElement): void {
    const c = this.state.changes;
    if (!c || c.kind === "loading") el.createDiv({ cls: "shuttle-log-empty", text: t("hist.comparing") });
    else if (c.kind === "error") el.createDiv({ cls: "shuttle-msg shuttle-error", text: c.text });
    else this.drawDiff(el, c.view);
  }

  private drawDiff(el: HTMLElement, d: DiffView): void {
    if (d.rows.length === 0) {
      el.createDiv({ cls: "shuttle-log-empty", text: t(d.breaksOnly ? "hist.breaksOnly" : "hist.sameText") });
      return;
    }
    el.createDiv({ cls: "setting-item-description", text: t("hist.diffCount", { removed: d.removed, added: d.added }) });
    const box = el.createDiv({ cls: "shuttle-diff" });
    for (const r of d.rows) {
      if (r.op === "gap") {
        box.createDiv({ cls: "shuttle-diff-gap", text: t("hist.diffGap", { n: r.n }) });
        continue;
      }
      const line = box.createDiv({ cls: `shuttle-diff-line shuttle-diff-${r.op}` });
      line.createSpan({ cls: "shuttle-diff-sign", text: SIGN[r.op] });
      line.createSpan({ cls: "shuttle-diff-text", text: r.text });
    }
    if (d.hidden > 0) box.createDiv({ cls: "shuttle-diff-gap", text: t("hist.diffHidden", { n: d.hidden }) });
  }

  private confirm(e: HistoryEntry): void {
    const s = this.state;
    new ConfirmModal(this.app, {
      title: t("hist.confirm.title"),
      body: t(s.deleted ? "hist.confirm.bodyDeleted" : "hist.confirm.body", { path: s.path, time: localTime(e.ts) }),
      confirm: t("btn.restore"), onConfirm: () => s.restore(e),
    }).open();
  }

  override onClose(): void {
    this.pathEl = this.msg = this.list = this.view = null;
    this.state.close();
    this.rows.clear();
    this.contentEl.empty();
  }
}
