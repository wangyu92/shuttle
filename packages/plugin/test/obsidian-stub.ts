// Minimal runtime stand-in for the `obsidian` module in unit tests (see ../vitest.config.mts). The
// real package ships type declarations only. Elements are tiny fakes: tests run without a DOM.

interface ElOpts { text?: string; cls?: string; type?: string; attr?: Record<string, string> }

export class FakeEl {
  constructor(readonly tag = "div") {}
  attrs = new Map<string, string>();
  classes = new Set<string>();
  text = "";
  children: FakeEl[] = [];
  icon: string | null = null;
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  parent: FakeEl | null = null;
  scrollTop = 0;
  checked = false;
  disabled = false;
  addClass(c: string): void { this.classes.add(c); }
  removeClass(c: string): void { this.classes.delete(c); }
  setAttr(k: string, v: string): void { this.attrs.set(k, v); }
  getAttr(k: string): string | null { return this.attrs.get(k) ?? null; }
  empty(): void { this.children = []; this.text = ""; this.icon = null; }
  setText(s: string): void { this.text = s; }
  createEl(tag: string, o: ElOpts = {}): FakeEl {
    const e = new FakeEl(tag);
    if (o.text) e.text = o.text;
    for (const c of (o.cls ?? "").split(" ")) if (c) e.classes.add(c);
    for (const [k, v] of Object.entries(o.attr ?? {})) e.attrs.set(k, v);
    e.parent = this;
    this.children.push(e);
    return e;
  }
  createDiv(o: ElOpts = {}): FakeEl { return this.createEl("div", o); }
  createSpan(o: ElOpts = {}): FakeEl { return this.createEl("span", o); }
  remove(): void { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  /** This element and everything below it. */
  all(): FakeEl[] { return [this, ...this.children.flatMap((c) => c.all())]; }
  /** Every text on or below this element, in order. */
  texts(): string[] { return this.all().map((e) => e.text).filter((s) => s !== ""); }
  byClass(c: string): FakeEl[] { return this.all().filter((e) => e.classes.has(c)); }
  fire(type: string, ev: unknown = {}): void { for (const cb of this.listeners.get(type) ?? []) cb(ev); }
  addEventListener(type: string, cb: (ev: unknown) => void): void { const l = this.listeners.get(type) ?? []; l.push(cb); this.listeners.set(type, l); }
}

export function setIcon(el: FakeEl, icon: string): void { el.icon = icon; }

export const Platform = {
  isDesktop: true, isMobile: false, isDesktopApp: true, isMobileApp: false, isIosApp: false, isAndroidApp: false,
  isPhone: false, isTablet: false, isMacOS: false, isWin: false, isLinux: true, isSafari: false,
};

export async function requestUrl(): Promise<never> {
  throw new Error("requestUrl is not available in unit tests");
}

export class Notice {
  static shown: string[] = [];
  noticeEl = new FakeEl();
  static hidden = 0;
  constructor(public message: string, readonly timeout?: number) { Notice.shown.push(message); }
  setMessage(m: string): this { this.message = m; Notice.shown.push(m); return this; }
  hide(): void { Notice.hidden++; }
}

export interface Command { id: string; name: string; callback?: () => unknown; checkCallback?: (checking: boolean) => boolean | void }

export class Plugin {
  readonly commands: Command[] = [];
  readonly statusBar: FakeEl[] = [];
  readonly ribbon: FakeEl[] = [];
  readonly protocolHandlers = new Map<string, (p: unknown) => void>();
  settingTabs: unknown[] = [];
  data: unknown = null;
  constructor(readonly app: any, readonly manifest: unknown = { id: "shuttle" }) {}
  async onload(): Promise<void> {}
  onunload(): void {}
  addCommand(c: Command): Command { this.commands.push(c); return c; }
  addStatusBarItem(): FakeEl { const e = new FakeEl(); this.statusBar.push(e); return e; }
  addRibbonIcon(icon: string, _title: string, _cb: (ev: unknown) => void): FakeEl { const e = new FakeEl(); e.icon = icon; this.ribbon.push(e); return e; }
  addSettingTab(tab: unknown): void { this.settingTabs.push(tab); }
  registerDomEvent(): void {}
  registerEvent(): void {}
  registerInterval(id: number): number { return id; }
  registerObsidianProtocolHandler(action: string, h: (p: unknown) => void): void { this.protocolHandlers.set(action, h); }
  async loadData(): Promise<unknown> { return this.data; }
  async saveData(d: unknown): Promise<void> { this.data = structuredClone(d); }
}

export class Modal {
  contentEl = new FakeEl();
  titleEl = new FakeEl();
  modalEl = new FakeEl();
  /** Modals in the order they were opened. */
  static opened: Modal[] = [];
  constructor(readonly app: unknown) {}
  open(): void { Modal.opened.push(this); (this as unknown as { onOpen?: () => void }).onOpen?.(); }
  close(): void { (this as unknown as { onClose?: () => void }).onClose?.(); }
}

export class PluginSettingTab {
  containerEl = new FakeEl();
  constructor(readonly app: unknown, readonly plugin: unknown) {}
}

/** A button, text field, search field, toggle or dropdown. `press` and `enter` act like the user. */
export class Component {
  inputEl: Record<string, unknown> & { addEventListener(): void; focus(): void; value: string } = { addEventListener() {}, focus() {}, value: "" };
  text = "";
  disabled = false;
  private v: unknown = "";
  private click: (() => unknown) | null = null;
  private change: ((v: unknown) => unknown) | null = null;
  constructor(readonly kind: string, readonly name: string) {}
  press(): unknown { return this.disabled ? undefined : this.click?.(); }
  enter(v: unknown): unknown { if (this.disabled) return undefined; this.setValue(v); return this.change?.(v); }
  setButtonText(s = ""): this { this.text = s; return this; }
  setCta(): this { return this; }
  setWarning(): this { return this; }
  setDisabled(d = true): this { this.disabled = d; return this; }
  setPlaceholder(): this { return this; }
  setValue(v: unknown): this { this.v = v; if (typeof v === "string") this.inputEl.value = v; return this; }
  getValue(): unknown { return this.v; }
  onClick(cb: () => unknown): this { this.click = cb; return this; }
  onChange(cb: (v: unknown) => unknown): this { this.change = cb; return this; }
  addOption(): this { return this; }
}

/** The row is an element of its container, so emptying the container removes its controls too. */
export class Setting {
  settingEl: FakeEl;
  components: Component[] = [];
  private name = "";
  constructor(readonly containerEl: FakeEl) {
    this.settingEl = containerEl.createDiv({ cls: "setting-item" });
    rows.set(this.settingEl, this);
  }
  setName(s = ""): this { this.name = s; this.settingEl.createDiv({ text: s }); return this; }
  setDesc(s = ""): this { this.settingEl.createDiv({ text: s }); return this; }
  setClass(c: string): this { this.settingEl.addClass(c); return this; }
  setHeading(): this { return this; }
  private add(kind: string, cb: (c: Component) => unknown): this { const c = new Component(kind, this.name); this.components.push(c); cb(c); return this; }
  addButton(cb: (c: Component) => unknown): this { return this.add("button", cb); }
  addText(cb: (c: Component) => unknown): this { return this.add("text", cb); }
  addSearch(cb: (c: Component) => unknown): this { return this.add("search", cb); }
  addToggle(cb: (c: Component) => unknown): this { return this.add("toggle", cb); }
  addDropdown(cb: (c: Component) => unknown): this { return this.add("dropdown", cb); }
}
const rows = new WeakMap<FakeEl, Setting>();
/** The controls now on the page below `el`. */
export function controls(el: FakeEl): Component[] { return el.all().flatMap((e) => rows.get(e)?.components ?? []); }

export class Menu {
  static last: Menu | null = null;
  items: string[] = [];
  entries: Array<{ title: string; disabled: boolean; click: () => unknown }> = [];
  constructor() { Menu.last = this; }
  addItem(cb: (i: { setTitle(s: string): unknown; setIcon(): unknown; setDisabled(d: boolean): unknown; onClick(f: () => unknown): unknown }) => unknown): this {
    const e = { title: "", disabled: false, click: (): unknown => undefined };
    this.entries.push(e);
    const item = {
      setTitle: (s: string) => { e.title = s; this.items.push(s); return item; }, setIcon: () => item,
      setDisabled: (d: boolean) => { e.disabled = d; return item; }, onClick: (f: () => unknown) => { e.click = f; return item; },
    };
    cb(item);
    return this;
  }
  addSeparator(): this { return this; }
  showAtMouseEvent(): this { return this; }
}
