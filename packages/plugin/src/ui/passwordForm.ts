// Logic of the "Change encryption password" form (design §5.6.10): what must be filled in, and the text
// for every way the change can fail. Obsidian-independent. Nothing here keeps or logs a password.

import { assertNewPassphrase } from "@shuttle/crypto";
import { isChangePasswordError, type ChangePasswordErrorCode, type ChangePasswordInput } from "../session/changePassword";
import { t } from "../i18n";

export interface PasswordForm {
  current: string; next: string; confirm: string; ack: boolean;
  /** "I forgot the current password": this device's own key is the proof. */
  forgot: boolean;
}

export const emptyPasswordForm = (): PasswordForm => ({ current: "", next: "", confirm: "", ack: false, forgot: false });

/** Text key of the first problem, or null when the form can be sent. */
export function passwordFormError(f: PasswordForm): string | null {
  if (!f.forgot && f.current === "") return "err.chpw.currentMissing";
  try {
    assertNewPassphrase(f.next);
  } catch {
    return "err.pwShort";
  }
  if (f.next !== f.confirm) return "err.pwMismatch";
  return f.ack ? null : "err.chpw.ack";
}

export function passwordInput(f: PasswordForm): ChangePasswordInput {
  return { current: f.forgot ? null : f.current, next: f.next };
}

export const CHANGE_PASSWORD_TEXT: Readonly<Record<ChangePasswordErrorCode, string>> = Object.freeze({
  NOT_RUNNING: "err.chpw.notRunning",
  BUSY: "err.chpw.busy",
  LOCKED: "err.chpw.locked",
  WEAK_PASSWORD: "err.pwShort",
  WRONG_PASSWORD: "err.chpw.wrong",
  NO_KEYS: "err.chpw.noKeys",
  UPDATE_REQUIRED: "err.requires",
  TAMPERED: "err.chpw.failedCheck",
  ROLLBACK: "err.chpw.failedCheck",
  CORRUPT: "err.chpw.failedCheck",
  SELF_CHECK: "err.chpw.selfCheck",
  RACE: "err.pwRace",
  UNREACHABLE: "err.chpw.unreachable",
  REFUSED: "err.chpw.refused",
  UNCONFIRMED: "err.chpw.unconfirmed",
});

export function changePasswordErrorText(e: unknown): string {
  // Not the message of an unknown error: this form handles passwords, so only codes are shown.
  if (!isChangePasswordError(e)) return t("err.unknown", { code: e instanceof Error ? e.name : "?" });
  return t(CHANGE_PASSWORD_TEXT[e.code], { code: e.detail ?? e.code });
}
