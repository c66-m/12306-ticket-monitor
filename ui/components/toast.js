/* components/toast.js —— 轻提示（#toast）。 */
import { $ } from "./dom.js";


export function toast(msg, kind) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (kind === "err" ? " err" : "");
  t.setAttribute("role", kind === "err" ? "alert" : "status");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), 2600);
}
