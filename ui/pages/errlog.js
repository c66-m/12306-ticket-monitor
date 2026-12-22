/* pages/errlog.js —— 问题日志页（落盘台账 data/problem_log.jsonl 的前端）。 */
import { S, call, renderPage, registerPage } from "../store.js";
import { $, esc } from "../components/dom.js";
import { toast } from "../components/toast.js";
import { confirmBox } from "../components/modal.js";
import { icon } from "../components/icons.js";
import { pageHeader, emptyState } from "../components/ui.js";


// ================= 问题日志页 =================
// 数据源：后端 data/problem_log.jsonl（logutil.ProblemLogHandler 写入的
// 问题台账），不是底部「全局日志」那份内存缓冲——那份重启即丢。
// INFO=提示：正常待命/等待重新登录等非故障状态，不参与侧栏红点计数。
export const PROBLEM_LEVELS = {
  ERROR: ["错误", "fail"],
  WARNING: ["警告", "pause"],
  INFO: ["提示", "run"],
};

export function problemRowHtml(r, i) {
  const lv = PROBLEM_LEVELS[r.level] || [String(r.level || "—"), "canc"];
  const msg = String(r.message || "").trim();
  const first = msg.split("\n")[0];
  const short = first.length > 120 ? first.slice(0, 120) + "…" : first;
  return '<div class="problem-entry"><button class="s pl-item" type="button" data-i="' + i +
    '" aria-expanded="false" aria-controls="problem-trace-' + i + '" title="展开或收起堆栈 / 详情">' +
    '<span class="k"><b>' + esc(short) + "</b>" +
    (r.source ? ' <span class="problem-source">' + esc(r.source) + "</span>" : "") +
    "</span>" +
    '<span class="v">' + esc(r.ts || "") + "</span>" +
    '<span class="chip status ' + lv[1] + '">' + esc(lv[0]) + "</span></button>" +
    '<div class="problem-trace hidden" id="problem-trace-' + i + '" data-t="' + i + '">' + esc(r.trace || msg) + "</div></div>";
}

export function renderProblemLog(root) {
  const all = S.problems || [];
  const f = S.problemFilter || "all";
  const rows = all.filter((r) => f === "all" || r.level === f);
  const count = (lv) => all.filter((r) => r.level === lv).length;
  const chip = (k, label) => {
    const n = k === "all" ? all.length : count(k);
    return '<button class="btn btn-mini ' + (f === k ? "btn-call" : "btn-ghost") +
      '" data-fl="' + k + '">' + esc(label) + " " + n + "</button>";
  };
  root.innerHTML =
    pageHeader("问题日志", "持久化的问题台账与完整错误堆栈",
      '<button class="btn btn-mini btn-ghost" id="plRefresh">' + icon("refresh") + "<span>刷新</span></button>" +
      '<button class="btn btn-mini btn-ghost danger-ghost" id="plClear">' + icon("trash") + "<span>清空</span></button>") +
    '<div class="card problem-card"><div class="sec-head"><h3>事件记录</h3>' +
    '<span style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">' +
    chip("all", "全部") + chip("ERROR", "错误") + chip("WARNING", "警告") + chip("INFO", "提示") + "</span></div>" +
    '<div class="set" style="overflow-y:auto">' +
    (rows.length ? rows.map(problemRowHtml).join("")
      : emptyState("shield", "暂无问题记录", "引擎告警与接口异常会自动记到这里，重启不丢；等待登录等正常状态记为「提示」")) +
    "</div></div>";

  root.querySelectorAll("[data-fl]").forEach((b) => {
    b.onclick = () => { S.problemFilter = b.dataset.fl; renderProblemLog(root); };
  });
  root.querySelectorAll(".pl-item").forEach((el) => {
    el.onclick = () => {
      const t = root.querySelector('[data-t="' + el.dataset.i + '"]');
      if (!t) return;
      const open = t.classList.toggle("hidden") === false;
      el.setAttribute("aria-expanded", String(open));
    };
  });
  const rb = root.querySelector("#plRefresh");
  if (rb) rb.onclick = async () => {
    rb.disabled = true;
    try { await refreshProblemLogs(); } finally { rb.disabled = false; }
  };
  const cb = root.querySelector("#plClear");
  if (cb) cb.onclick = async () => {
    if (!await confirmBox("清空问题日志", "确定清空全部问题记录？此操作不可恢复。")) return;
    const r = await call("clearProblemLogs", { confirm: true });
    if (r && r.ok === false) return toast("清空失败", "err");
    await refreshProblemLogs();
    toast("已清空问题日志");
  };
}

export async function refreshProblemLogs() {
  try {
    const r = await call("listProblemLogs", { limit: 200 });
    S.problems = r.records || [];
    const b = $("#badge-errlog");
    if (b) b.textContent = S.problems.filter((x) => x.level === "ERROR").length;
    if (S.page === "errlog") renderPage();
  } catch (e) { /* ignore */ }
}

registerPage("errlog", renderProblemLog, refreshProblemLogs);
