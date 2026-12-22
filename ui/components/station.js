/* components/station.js —— 车站联想输入框与站名解析（监控/抢票表单共用）。 */
import { S, call } from "../store.js";
import { esc } from "./dom.js";
import { toast } from "./toast.js";

const STATION_LABELS = {
  from: "出发站",
  to: "到达站",
  qf: "出发站",
  qt: "到达站",
  gfrom: "出发站",
  gto: "到达站",
  gmid: "中转站（留空 = 官方自动推荐）",
  sFrom: "出发站",
  sTo: "到达站",
};
// These calls sit next to a real <label for="station-input-…">. Let the native
// label supply the accessible name so aria-label does not override descriptive
// copy such as "留空 = 官方自动推荐".
const EXTERNALLY_LABELLED_STATIONS = new Set(["from", "to", "gfrom", "gto", "gmid", "sFrom", "sTo"]);


// 站点输入框 → {name,code}：优先取下拉已选项，否则现场搜索首个命中
export async function resolveStation(root, id) {
  const box = root.querySelector('[data-st="' + id + '"]');
  const val = box && box.querySelector("input").value.trim();
  if (!val) return null;
  const picked = S["_st" + id];
  if (picked && picked.name === val) return picked;
  // T3：searchStation 挂了（后端崩溃/网络抖动）时给可操作的提示，而不是无声失败
  let r;
  try {
    r = await call("searchStation", { q: val.replace(/^[A-Za-z]/, (c) => c.toUpperCase()) });
  } catch (e) {
    toast("站名「" + val + "」搜索失败：后端无响应，请稍后重试", "err");
    return null;
  }
  const hits = (r && r.stations) || [];
  // 精确同名优先（"杭州"→杭州 HZH，而不是杭州东 HGH）；后端已把后缀容错做在评分里
  const hit = hits.find((s) => s.name === val) || hits[0];
  return hit || null;
}

// 车站联想输入框
export function stationInput(id, val) {
  const label = STATION_LABELS[id] || "车站";
  const listId = "station-dd-" + id;
  const ariaName = EXTERNALLY_LABELLED_STATIONS.has(id) ? "" : ' aria-label="' + label + '"';
  return '<div class="station-box" data-st="' + id + '">' +
    '<input id="station-input-' + id + '" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="' + listId +
    '"' + ariaName + ' autocomplete="off" placeholder="输入拼音 / 简拼 / 站名" value="' + esc(val || "") + '">' +
    '<div class="station-dd hidden" id="' + listId + '" role="listbox" aria-label="' + label + '候选"></div></div>';
}
export function bindStation(root, id, name, code) {
  const box = root.querySelector('[data-st="' + id + '"]');
  const input = box.querySelector("input");
  const ddEl = box.querySelector(".station-dd");
  S["_st" + id] = name ? { name, code } : null;
  let timer = null;
  let hits = [];
  let active = -1;
  let seq = 0;
  const close = () => {
    ddEl.classList.add("hidden");
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    active = -1;
  };
  const setActive = (index) => {
    if (!hits.length) return;
    active = (index + hits.length) % hits.length;
    ddEl.querySelectorAll(".item").forEach((el, i) => {
      const on = i === active;
      el.classList.toggle("on", on);
      el.setAttribute("aria-selected", String(on));
    });
    const option = ddEl.querySelector('[data-i="' + active + '"]');
    if (option) {
      input.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({ block: "nearest" });
    }
  };
  const choose = (index) => {
    const el = ddEl.querySelector('[data-i="' + index + '"]');
    if (!el) return;
    input.value = el.dataset.n;
    S["_st" + id] = { name: el.dataset.n, code: el.dataset.c };
    close();
  };
  const load = async () => {
    const q = input.value.trim();
    const request = ++seq;
    if (!q) { hits = []; ddEl.innerHTML = ""; close(); return; }
    let r;
    try {
      r = await call("searchStation", { q });
    } catch (e) {
      // 搜索失败（后端抖动）：清空并收起下拉。旧候选对应的是上一个查询串，
      // 留着会让用户误选与当前输入无关的站；失败原因 call() 已 toast。
      ddEl.innerHTML = "";
      hits = [];
      close();
      return;
    }
    if (request !== seq) return;
    // 不过滤与输入同名的项：同名精确命中排第一，用户要能看到并直接选它
    hits = r.stations || [];
    active = -1;
    ddEl.innerHTML = hits.map((s, i) => '<div class="item" role="option" aria-selected="false" id="' +
      ddEl.id + '-opt-' + i + '" data-i="' + i + '" data-n="' + esc(s.name) + '" data-c="' + esc(s.code) + '"><b>' + esc(s.name) + "</b>" +
      (s.kind ? '<span class="kind">' + esc(s.kind) + "</span>" : "") +
      "<i>" + esc(s.code) + "</i></div>").join("");
    ddEl.classList.toggle("hidden", !hits.length);
    input.setAttribute("aria-expanded", String(!!hits.length));
    input.removeAttribute("aria-activedescendant");
  };
  input.addEventListener("input", () => {
    clearTimeout(timer);
    S["_st" + id] = null;              // 手动改字即作废上次下拉选中，避免陈旧站码
    close();
    timer = setTimeout(load, 220);
  });
  // 聚焦时若框里已有字，直接给候选：填错了（"杭州市"/"郑州东站"）也能立刻看到正确站
  input.addEventListener("focus", () => { clearTimeout(timer); if (!S["_st" + id]) load(); });
  input.addEventListener("blur", () => setTimeout(close, 180));
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (ddEl.classList.contains("hidden") || !hits.length) return;
      e.preventDefault();
      setActive(active + (e.key === "ArrowDown" ? 1 : -1));
    } else if ((e.key === "Home" || e.key === "End") && !ddEl.classList.contains("hidden")) {
      e.preventDefault();
      setActive(e.key === "Home" ? 0 : hits.length - 1);
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault();
      choose(active);
    } else if (e.key === "Escape" && !ddEl.classList.contains("hidden")) {
      e.preventDefault();
      close();
    }
  });
  ddEl.addEventListener("mousedown", (e) => {
    const el = e.target.closest(".item"); if (!el) return;
    e.preventDefault();
    choose(Number(el.dataset.i));
  });
}
