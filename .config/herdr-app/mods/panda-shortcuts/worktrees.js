import { div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, ScrollHandle } from "gpui-base";
import { closeOverlay, exec, panes, run, spaces, theme } from "herdr";

async function listWorktrees(folder, machine) {
  const result = await exec("git", ["worktree", "list", "--porcelain", "-z"], { cwd: folder, on: machine });
  if (result.code !== 0) throw new Error(result.stderr?.trim() || "Git could not list worktrees.");
  return result.stdout.split("\0\0").flatMap((record, index) => {
    const [entry, ...fields] = record.split("\0");
    if (!entry.startsWith("worktree ") || fields.includes("bare") ||
        fields.some(field => field === "prunable" || field.startsWith("prunable "))) return [];
    const path = entry.slice("worktree ".length);
    const branch = fields.find(field => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
    const locked = fields.some(field => field === "locked" || field.startsWith("locked "));
    return [{ path, branch: branch ?? "Detached HEAD", locked, main: index === 0 }];
  });
}

export async function mainCheckout(folder, machine) {
  try {
    const [first] = await listWorktrees(folder, machine);
    return first?.main ? first.path : undefined;
  } catch {
    return undefined;
  }
}

const normalize = path => path.replace(/\\/g, "/").replace(/\/$/, "");
const inside = (folder, path) => folder === path || folder.startsWith(path + "/");

function spaceAt(path, worktrees, machine) {
  const allPanes = panes();
  const checkout = normalize(path);
  const deeper = worktrees.map(w => normalize(w.path)).filter(other => other !== checkout && inside(other, checkout));
  return spaces().find(space => {
    if ((space.machine ?? null) !== machine) return false;
    const tabs = new Set(space.tabs.map(tab => tab.id));
    const cwd = allPanes.find(pane => tabs.has(pane.tab) && pane.cwd)?.cwd || space.folder;
    if (!cwd) return false;
    const folder = normalize(cwd);
    return inside(folder, checkout) && !deeper.some(other => inside(folder, other));
  });
}

async function checkoutExists(path, machine) {
  try {
    const result = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: path, on: machine });
    return result.code === 0 && normalize(result.stdout.replace(/\r?\n$/, "")) === normalize(path);
  } catch {
    return false;
  }
}

export class WorktreePicker {
  constructor({ folder, machine }, overlay, cx) {
    this.overlay = overlay;
    this.machine = machine;
    this.at = 0;
    this.filter = "";
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "Filter by branch or path" });
    this.input.on("change", (_event, cx) => {
      this.filter = this.input.value().trim().toLowerCase();
      if (this.worktrees) this.error = "";
      this.at = 0;
      if (this.rows().length) this.scroll.scroll_to_item(0);
      cx.notify();
    });
    this.input.on("submit", (_event, cx) => this.open(this.rows()[this.at], cx));
    this.handle.focus();
    this.input.focus();
    cx.timer.after(100, () => { if (!this.closed) this.input.focus(); });
    cx.spawn(async cx => {
      try {
        if (!folder) throw new Error("Open a pane in a Git repository to list its worktrees.");
        const worktrees = await listWorktrees(folder, machine);
        const available = await Promise.all(worktrees.map(w => !w.locked || checkoutExists(w.path, machine)));
        this.worktrees = worktrees.filter((_worktree, index) => available[index]);
      } catch (error) {
        this.error = String(error.message ?? error);
      }
      cx.notify();
    });
  }

  rows() {
    return (this.worktrees ?? []).filter(({ branch, path }) =>
      branch.toLowerCase().includes(this.filter) || path.toLowerCase().includes(this.filter));
  }

  close() {
    this.closed = true;
    closeOverlay(this.overlay);
  }

  open(worktree, cx) {
    if (!worktree || this.opening || this.closed) return;
    this.opening = true;
    cx.spawn(async cx => {
      const exists = await checkoutExists(worktree.path, this.machine);
      if (this.closed) return;
      this.opening = false;
      if (!exists) {
        this.worktrees = this.worktrees.filter(w => w !== worktree);
        this.at = Math.max(0, Math.min(this.at, this.rows().length - 1));
        this.error = "That checkout is no longer available.";
        cx.notify();
        return;
      }
      const space = spaceAt(worktree.path, this.worktrees, this.machine);
      this.close();
      if (space) run("space.select", { id: space.id });
      else run("space.new", { folder: worktree.path, machine: this.machine ?? "" });
    });
  }

  key(event, cx) {
    if (event.key === "escape") this.close();
    else if (event.key === "enter") this.open(this.rows()[this.at], cx);
    else if (event.key === "up" || event.key === "down") {
      const count = this.rows().length;
      if (count) {
        this.at = (this.at + (event.key === "down" ? 1 : count - 1)) % count;
        this.scroll.scroll_to_item(this.at);
      }
    } else return;
    cx.stop_propagation();
    cx.notify();
  }

  row(worktree, index, t) {
    return v_flex().id(`checkout-${index}`).h(44).flex_none().px(10)
      .justify_center().rounded(6).cursor_pointer().hover(s => s.bg(t.hover))
      .when(index === this.at, el => el.bg(t.selected)).on_click((_event, cx) => this.open(worktree, cx))
      .child(div().truncate().text_size(13).text_color(t.foreground).child(worktree.branch))
      .child(div().truncate().text_size(11).text_color(t.dim).child(worktree.path));
  }

  render() {
    const t = theme();
    const rows = this.rows();
    const status = this.error || (this.worktrees === undefined ? "Loading worktrees…" :
      rows.length ? "" : this.filter ? "No matching worktrees." : "No worktrees found.");
    return v_flex().id("open-worktree").size_full().p(16).gap(10).bg(t.popover)
      .track_focus(this.handle).on_key_down((event, cx) => this.key(event, cx))
      .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Open worktree"))
      .child(Input.new(this.input).h(32).px(10).items_center().rounded(6).border(1)
        .border_color(t.input).bg(t.background).text_color(t.foreground))
      .child(v_flex().id("open-worktree-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll)
        .children(rows.map((worktree, index) => this.row(worktree, index, t))))
      .when(Boolean(status), el => el.child(div().text_size(12).text_color(this.error ? t.blocked : t.dim).child(status)))
      .child(h_flex().justify_end().text_size(11).text_color(t.dim).child("↑/↓ select · Enter opens · Esc closes"));
  }
}
