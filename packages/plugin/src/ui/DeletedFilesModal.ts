// Deleted files (design §5.2.2 item 4, §5.4 A7, §5.8 `deleted-files`): what was deleted from the remote
// vault, newest first, with a filter and restore of one or many. Drawing only; the logic is in
// deletedState.ts.

import { Modal, Setting, type App } from "obsidian";
import type { DeletedEntry } from "@shuttle/protocol";
import { t } from "../i18n";
import { DeletedState, type DeletedPart } from "./deletedState";
import { localTime } from "./format";
import { HistoryModal } from "./HistoryModal";
import { ConfirmModal } from "./modals";
import type { RecoveryHost } from "./recovery";
import { redraw, rowButton } from "./rows";

export class DeletedFilesModal extends Modal {
  private readonly state: DeletedState;
  private list: HTMLElement | null = null;
  private actions: HTMLElement | null = null;

  constructor(app: App, private readonly host: RecoveryHost) {
    super(app);
    this.state = new DeletedState(host, (part) => this.draw(part));
  }

  override onOpen(): void {
    this.modalEl.addClass("shuttle-deleted-modal");
    this.titleEl.setText(t("del.title"));
    const keep = this.host.retention();
    this.contentEl.createDiv({ cls: "setting-item-description", text: keep ? t("del.retention", { days: keep.tombstoneDays }) : t("del.desc") });
    new Setting(this.contentEl).setClass("shuttle-del-filter").addSearch((x) => x.setPlaceholder(t("del.filter")).onChange((v) => this.state.setFilter(v)));
    this.list = this.contentEl.createDiv({ cls: "shuttle-del-list" });
    this.actions = this.contentEl.createDiv({ cls: "shuttle-del-actions" });
    void this.state.load();
  }

  private draw(part: DeletedPart): void {
    const { list, actions } = this;
    if (!list || !actions) return;
    if (part === "list") redraw(list, () => this.drawList(list));
    else {
      actions.empty();
      this.drawActions(actions);
    }
  }

  private drawList(el: HTMLElement): void {
    const s = this.state;
    if (s.offline) el.createDiv({ cls: "shuttle-banner", text: t("del.offline") });
    if (s.unreadable > 0) el.createDiv({ cls: "shuttle-banner", text: t("del.unreadable", { n: s.unreadable }) });
    const shown = s.visible;
    for (const e of shown) this.drawRow(el, e);
    if (s.loading) el.createDiv({ cls: "shuttle-log-empty", text: t("del.loading") });
    else if (s.listError !== null) el.createDiv({ cls: "shuttle-msg shuttle-error", text: s.listError });
    else if (shown.length === 0) el.createDiv({ cls: "shuttle-log-empty", text: t(s.entries.length === 0 && s.next === null ? "del.none" : "del.noMatch") });
    if (s.loading || s.restoring) return;
    if (s.listError !== null || s.offline) {
      new Setting(el).addButton((b) => b.setButtonText(t("btn.tryAgain")).onClick(() => { void (s.offline || s.entries.length === 0 ? s.load() : s.more()); }));
    } else if (s.next !== null) new Setting(el).addButton((b) => b.setButtonText(t("btn.loadMore")).onClick(() => { void s.more(); }));
  }

  private drawRow(el: HTMLElement, e: DeletedEntry): void {
    const s = this.state;
    const row = el.createDiv({ cls: "shuttle-del-row" });
    // The label makes the touch target larger than the box itself.
    const label = row.createEl("label", { cls: "shuttle-del-check" });
    const box = label.createEl("input", { type: "checkbox", attr: { "aria-label": t("del.select", { path: e.path }) } });
    box.checked = s.selected.has(e.fileId);
    box.disabled = s.restoring || e.lastSeq === null;
    box.addEventListener("change", () => s.toggle(e, box.checked));
    const slash = e.path.lastIndexOf("/");
    const body = rowButton(row, "shuttle-row", () => this.openHistory(e));
    body.createDiv({ cls: "shuttle-row-title", text: e.path.slice(slash + 1) });
    if (slash > 0) body.createDiv({ cls: "shuttle-row-info", text: e.path.slice(0, slash) });
    body.createDiv({ cls: "shuttle-row-info", text: t("del.when", { time: localTime(e.deletedAt), device: e.deviceName ?? t("hist.unknownDevice") }) });
    const why = s.failures.get(e.fileId);
    if (why !== undefined) body.createDiv({ cls: "shuttle-row-info shuttle-error", text: why });
  }

  private drawActions(el: HTMLElement): void {
    const s = this.state;
    if (s.progress) {
      el.createDiv({ cls: "shuttle-msg", text: t("del.progress", { done: s.progress.done, total: s.progress.total }) });
      new Setting(el).addButton((b) => b.setButtonText(t("btn.stop")).onClick(() => { b.setDisabled(true); s.stop(); }));
      return;
    }
    if (s.summary.length) {
      const box = el.createDiv({ cls: "shuttle-banner", attr: { role: "status" } });
      for (const line of s.summary) box.createDiv({ text: line });
    }
    if (s.entries.length === 0) return;
    if (s.hiddenSelected > 0) el.createDiv({ cls: "setting-item-description", text: t("del.hiddenSelected", { n: s.hiddenSelected }) });
    new Setting(el)
      .addButton((b) => b.setButtonText(t("btn.selectAll")).setDisabled(s.offline).onClick(() => s.selectAll(true)))
      .addButton((b) => b.setButtonText(t("btn.selectNone")).setDisabled(s.selected.size === 0).onClick(() => s.selectAll(false)))
      .addButton((b) => b.setButtonText(t("btn.restoreSelected", { n: s.selected.size })).setCta().setDisabled(!s.canRestore).onClick(() => this.confirm()));
  }

  private confirm(): void {
    new ConfirmModal(this.app, {
      title: t("del.confirm.title"), body: t("del.confirm.body", { n: this.state.selected.size }), confirm: t("btn.restore"),
      onConfirm: () => this.state.restoreSelected(),
    }).open();
  }

  private openHistory(e: DeletedEntry): void {
    new HistoryModal(this.app, this.host, e.fileId, e.path, (r) => this.state.drop(r.fileId)).open();
  }

  override onClose(): void {
    this.list = this.actions = null;
    this.state.close();
    this.contentEl.empty();
  }
}
