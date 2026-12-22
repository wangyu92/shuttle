// Change the encryption password (design §5.6.10), with "I forgot the current password" for a device
// that is still unlocked. The passwords live in this form only: they are cleared on close, and neither
// logged nor put into a notice.

import { Modal, Notice, Setting, type App } from "obsidian";
import type { ChangePasswordInput } from "../session/changePassword";
import { t } from "../i18n";
import { changePasswordErrorText, emptyPasswordForm, passwordFormError, passwordInput, type PasswordForm } from "./passwordForm";

export interface ChangePasswordHost {
  /** This device holds the keys, so it can set a new password without the current one. */
  canReset(): boolean;
  change(o: ChangePasswordInput): Promise<void>;
}

export class ChangePasswordModal extends Modal {
  private f: PasswordForm = emptyPasswordForm();
  private inputs: HTMLInputElement[] = [];
  private busy = false;
  private closed = false;
  private message: { text: string; error: boolean } | null = null;
  private msg: HTMLElement | null = null;

  constructor(app: App, private readonly host: ChangePasswordHost) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(t("chpw.title"));
    this.render();
  }

  private render(): void {
    const el = this.contentEl;
    const f = this.f;
    this.wipeInputs();
    el.empty();
    el.createEl("p", { text: t(f.forgot ? "chpw.forgotBody" : "chpw.body") });
    if (!f.forgot) this.field(el, "chpw.current", "current", "current-password");
    if (f.forgot || this.host.canReset()) {
      new Setting(el).addButton((b) => b.setButtonText(t(f.forgot ? "chpw.know" : "chpw.forgot")).setDisabled(this.busy).onClick(() => {
        f.forgot = !f.forgot;
        f.current = "";
        this.message = null;
        this.render();
      }));
    }
    this.field(el, "chpw.new", "next", "new-password");
    this.field(el, "chpw.confirm", "confirm", "new-password");
    new Setting(el).setName(t("chpw.ack")).addToggle((x) => x.setValue(f.ack).setDisabled(this.busy).onChange((v) => { f.ack = v; }));
    this.msg = el.createDiv({ cls: "shuttle-msg", attr: { role: "status" } });
    this.showMessage();
    new Setting(el)
      .addButton((b) => b.setButtonText(t("btn.cancel")).setDisabled(this.busy).onClick(() => this.close()))
      .addButton((b) => b.setButtonText(t("btn.changePw")).setCta().setDisabled(this.busy).onClick(() => { void this.submit(); }));
  }

  private field(el: HTMLElement, key: string, name: "current" | "next" | "confirm", autocomplete: "current-password" | "new-password"): void {
    new Setting(el).setName(t(key)).addText((x) => {
      x.inputEl.type = "password";
      x.inputEl.autocomplete = autocomplete;
      x.setValue(this.f[name]).setDisabled(this.busy).onChange((v) => { this.f[name] = v; });
      this.inputs.push(x.inputEl);
    });
  }

  private showMessage(): void {
    this.msg?.setText(this.message?.text ?? "");
    if (this.message?.error) this.msg?.addClass("shuttle-error");
    else this.msg?.removeClass("shuttle-error");
  }

  private async submit(): Promise<void> {
    if (this.busy || this.closed) return;
    const bad = passwordFormError(this.f);
    if (bad !== null) {
      this.message = { text: t(bad), error: true };
      this.showMessage();
      return;
    }
    this.busy = true;
    this.message = { text: t("chpw.working"), error: false };
    this.render();
    try {
      await this.host.change(passwordInput(this.f));
    } catch (e) {
      const text = changePasswordErrorText(e);
      this.busy = false;
      // The change could not be called back: the user must learn which password counts.
      if (this.closed) {
        new Notice(text, 0);
        return;
      }
      this.message = { text, error: true };
      this.render();
      return;
    }
    this.busy = false;
    new Notice(t("notice.pwChanged"), 8000);
    if (!this.closed) this.close();
  }

  private wipeInputs(): void {
    for (const i of this.inputs) i.value = "";
    this.inputs = [];
  }

  override onClose(): void {
    this.closed = true;
    this.wipeInputs();
    this.f = emptyPasswordForm();
    this.message = null;
    this.msg = null;
    this.contentEl.empty();
  }
}
