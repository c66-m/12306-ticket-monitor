# -*- coding: utf-8 -*-
"""rpc.grab —— RPC 域 grab.* + presets.* + tickets.* + seats.* + stations.*：抢票任务、
自动开抢、查票、席别反馈、车站搜索与常用行程预设。

A-3a 自 api.py 逐字拆分：函数体未改动，仅补 import 与模块限定。
"""
import datetime
import json
import os
import queue
import re
import sys
import threading
import time
import traceback

import filelock

from rpc.common import (_warn, push)

import grabber
import grabber_utils
import ticket
import appcommon

# 12306 预售期：2026-10-14 二分实测，今天+14 天（2026-10-28）仍能查到结果，
# 今天+15 天（2026-10-29）起四个端点全部返回 HTML 错误页（非 JSON）。窗口随官方
# 政策变动，故此天数只用于提前给出可读提示，真实成败仍由查询本身决定。
PRESALE_DAYS = 14

def rpc_save_grab_task(p):
    """p = 完整任务 dict（含 id/name/status）。"""
    tid = p.get("id")
    if not tid:
        return {"ok": False, "error": "缺少任务 id"}
    for k in ("poll_seconds", "warm_minutes", "remind_minutes"):
        if p.get(k) not in (None, ""):
            try:
                p[k] = float(p[k])
            except (TypeError, ValueError):
                return {"ok": False, "error": "参数 %s 必须是数字" % k}
    tasks = grabber.load_grab_tasks()
    found = False
    for i, t in enumerate(tasks):
        if t.get("id") == tid:
            tasks[i] = p
            found = True
            break
    if not found:
        tasks.append(p)
    grabber.save_grab_tasks(tasks)
    return {"ok": True}

def rpc_rename_grab_task(p):
    """p = {id, name}：抢票任务改名。"""
    tid = p.get("id")
    name = (p.get("name") or "").strip()
    if not name:
        return {"ok": False, "error": "名称不能为空"}
    tasks = grabber.load_grab_tasks()
    for t in tasks:
        if t.get("id") == tid:
            t["name"] = name
            grabber.save_grab_tasks(tasks)
            return {"ok": True, "name": name}
    return {"ok": False, "error": "抢票任务不存在"}

def rpc_delete_grab_task(p):
    tid = p.get("id")
    if not tid:
        # 空 id 会命中「所有无 id 任务」，一次误调用清空老任务
        return {"ok": False, "error": "缺少任务 id"}
    tasks = [t for t in grabber.load_grab_tasks() if t.get("id") != tid]
    grabber.save_grab_tasks(tasks)
    return {"ok": True}

# ---------------- 抢票引擎 ----------------

_grabbers = {}  # id -> Grabber
# 注册表锁：stdin 分发线程、armed 守护线程、ticker 三方并发读写。旧代码
# 「查活→新建→注册」非原子，同秒双 start 会各建一个 Grabber，后写覆盖
# 先者成停不到、结果无人消费的孤儿线程；ticker 的 del 还可能误删刚被
# 新一轮 start 换上的新实例（深审第 6 条）。
_grabbers_lock = threading.Lock()

def rpc_start_grab(p):
    tid = p.get("id")
    tasks = grabber.load_grab_tasks()
    task = next((t for t in tasks if t.get("id") == tid), None)
    if not task:
        return {"ok": False, "error": "抢票任务不存在"}
    # 查活+构造+启动+注册在锁内原子完成（与 start_engine 的
    # _engine_start_lock 同口径）。Grabber.__init__ 只做本地状态初始化，
    # 登录/预热都在它自己的线程里，构造不含网络等待，锁持有时间短；
    # 故不走「占位→锁外构造→替换」的复杂方案。
    with _grabbers_lock:
        g = _grabbers.get(tid)
        if g and g.is_alive():
            return {"ok": False, "error": "任务已在抢票中"}
        g = grabber.Grabber(dict(task))
        g.start()
        _grabbers[tid] = g
    return {"ok": True}

def rpc_stop_grab(p):
    tid = p.get("id")
    with _grabbers_lock:
        g = _grabbers.get(tid)
    if g:
        g.stop()
        return {"ok": True}
    return {"ok": False, "error": "任务未在抢票"}

def rpc_grab_ticker(_p):
    """抢票页每 1s 轮询：倒计时（Python 时间源）+ 运行状态 + 结束结果落盘。"""
    import datetime as _dt
    now = _dt.datetime.now()
    out = []
    for t in grabber.load_grab_tasks():
        tid = t.get("id")
        g = _grabbers.get(tid)
        # 编辑弹窗回填依赖 from/to/fromCode/date/start_time 等全量字段，
        # 投影只给 id/name/status 会导致编辑一次就把这些字段清空
        item = dict(t)
        item["name"] = t.get("name") or tid
        item["status"] = t.get("status") or "idle"
        item["running"] = bool(g and g.is_alive())
        item["auto_fired"] = tid in _armed_fired
        # 已落盘的上一轮结果（供前端在任务结束后继续展示）
        if t.get("result_msg"):
            item["result_ok"] = bool(t.get("result_ok"))
            item["result_msg"] = t.get("result_msg") or ""
            item["result_at"] = t.get("result_at") or ""
            if t.get("result_reason"):
                item["result_reason"] = t["result_reason"]
        if g and not g.is_alive() and g.result is not None:
            # 删除前在锁内校验注册表里仍是自己取到的这个实例：取 g 之后
            # 用户可能已手动重开抢、新实例已注册——误删新实例会让它成
            # 孤儿，旧结果回写还会覆盖新一轮的任务记录（深审第 6 条）。
            # 不是同一实例时本轮不消费，旧结果直接丢弃。
            with _grabbers_lock:
                registered = _grabbers.get(tid) is g
                if registered:
                    del _grabbers[tid]
            if registered:
                ok, msg = g.result
                reason = getattr(g, "result_reason", None)
                item["result_ok"] = bool(ok)
                item["result_msg"] = msg or ""
                item["result_at"] = now.strftime("%Y-%m-%d %H:%M:%S")
                if reason:
                    item["result_reason"] = reason
                # 状态 + 结果落盘（与 gui._tick 同逻辑：成功/失败回写任务库）
                # B2：待核对（reason="ambiguous"）是独立终态，落 status="ambiguous"，
                # 不回落 idle 按普通失败展示；普通结局清掉上一轮的待核对标记。
                t["status"] = "ok" if ok else (
                    "ambiguous" if reason == "ambiguous" else "idle")
                t["result_ok"] = bool(ok)
                t["result_msg"] = msg or ""
                t["result_at"] = item["result_at"]
                if reason:
                    t["result_reason"] = reason
                else:
                    t.pop("result_reason", None)
                try:
                    # ticker 每秒回写与用户编辑任务同走无锁 load-modify-save：
                    # 并发交错时一方修改被静默丢掉（2026-10-25 审）。整段包进
                    # 文件锁，与 history/orders/config/state 的口径一致。
                    with filelock.file_lock(grabber.GRAB_TASKS_PATH + ".lock", timeout=10):
                        tasks = grabber.load_grab_tasks()
                        for i, x in enumerate(tasks):
                            if x.get("id") == tid:
                                tasks[i] = t
                                break
                        grabber.save_grab_tasks(tasks)
                except Exception as e:
                    _warn("抢票结果回写任务库", e)
        st = grabber_utils.parse_dt(str(t.get("start_time") or ""))
        armed = bool(st and st > now)
        item["armed"] = armed
        if st:
            diff = (st - now).total_seconds()
            try:
                lead = max(0, int(t.get("warm_minutes") or 10)) * 60
            except (TypeError, ValueError):
                lead = 0
            cd = grabber_utils.fmt_countdown(abs(diff))
            if diff > lead:
                item["countdown"] = ("距开抢 " + cd) + (" (自动开抢)" if armed else "")
            elif diff > 0:
                item["countdown"] = "⏰ 预热窗口 · 距开抢 " + cd
            elif tid in _armed_fired:
                item["countdown"] = "已到点，自动开抢"
            else:
                item["countdown"] = "开抢时间已过，请手动开抢"
        else:
            item["countdown"] = "未设置开抢时间"
        out.append(item)
    return {"tasks": out}

def rpc_grab_result(p):
    tid = p.get("id")
    with _grabbers_lock:
        g = _grabbers.get(tid)
    if not g:
        return {"result": None}
    return {"result": getattr(g, "result", None)}

# ---------------- 查票（免登录） ----------------

def rpc_query_tickets(p):
    """真实查票（免登录）：query_tickets + parse_row → 前端渲染友好的结构。"""
    from_code = str(p.get("fromCode") or "").strip().upper()
    to_code = str(p.get("toCode") or "").strip().upper()
    date = str(p.get("date") or "").strip()
    purpose = p.get("purpose") or "ADULT"
    if not (from_code and to_code and date):
        return {"error": "缺少 fromCode/toCode/date"}
    if not (re.fullmatch(r"[A-Z]{3}", from_code)
            and re.fullmatch(r"[A-Z]{3}", to_code)):
        return {"error": "车站代码格式不正确（应为 3 位大写字母）"}
    try:
        datetime.date.fromisoformat(date)
    except ValueError:
        return {"error": "日期格式必须是 YYYY-MM-DD"}
    if purpose not in ("ADULT", "0X00"):
        purpose = "ADULT"
    if date < time.strftime("%Y-%m-%d"):
        # 12306 对过期日期返回非 JSON，直接给出可读原因（查询历史里的旧日期会走到这里）
        return {"error": "该日期已过期，12306 不再提供余票查询"}
    limit_day = time.strftime("%Y-%m-%d",
                              time.localtime(time.time() + PRESALE_DAYS * 86400))
    if date > limit_day:
        # 未开售的日期同样拿不到 JSON（实测今天+15 天起四个端点全返 HTML 错误页），
        # 与其把 "Expecting value: line 1 column 1" 抛给用户，不如直说没开售
        return {"error": "该日期尚未开售（12306 预售期约 %d 天，最远可查到 %s）"
                         % (PRESALE_DAYS, limit_day)}
    try:
        rows = ticket.query_tickets(from_code, to_code, date, purpose=purpose)
    except ValueError as e:
        # 非 JSON 响应（未开售边界日、临时限流、风控页）都会走到这里
        if "Expecting value" in str(e):
            return {"error": "12306 未返回余票数据（该日可能未开售或查询被限流），稍后再试"}
        return {"error": str(e)}
    except Exception as e:
        return {"error": str(e)}
    _name2code, code2name = ticket.load_station_map()
    trains = []
    for row in rows:
        try:
            info = ticket.parse_row(row, code2name, query_date=date)
        except Exception as e:
            _warn("车次行解析，跳过该行", e)
            continue
        seats = []
        # seats_all 是该车次全部席别（含无票），available_seats 只含有票——合成三态
        avail = info.get("available_seats") or {}
        for name in (info.get("seats_all") or []):
            v = avail.get(name)
            if v:
                seats.append({"name": name, "count": str(v), "state": "ok"})
            elif info.get("houbu"):
                seats.append({"name": name, "count": "", "state": "hb"})
            else:
                seats.append({"name": name, "count": "", "state": "sold"})
        trains.append({
            "trainCode": info.get("train_code"),
            "fromName": info.get("from_name"),
            "toName": info.get("to_name"),
            "startTime": info.get("start_time"),
            "arriveTime": info.get("arrive_time"),
            "duration": info.get("duration"),
            "canBuy": info.get("can_buy") == "Y",
            "houbu": bool(info.get("houbu")),
            "seats": seats,
        })
    return {"trains": trains, "date": date}

def rpc_query_transfer(p):
    """中转换乘查询（与官网「中转换乘」同口径）：fromCode/toCode/date/middleCode。"""
    from_code = str(p.get("fromCode") or "").strip().upper()
    to_code = str(p.get("toCode") or "").strip().upper()
    middle_code = str(p.get("middleCode") or "").strip().upper()
    date = str(p.get("date") or "").strip()
    purpose = p.get("purpose") or "ADULT"
    if not (from_code and to_code and date):
        return {"error": "缺少 fromCode/toCode/date"}
    if not (re.fullmatch(r"[A-Z]{3}", from_code)
            and re.fullmatch(r"[A-Z]{3}", to_code)
            and (not middle_code or re.fullmatch(r"[A-Z]{3}", middle_code))):
        return {"error": "车站代码格式不正确（应为 3 位大写字母）"}
    try:
        datetime.date.fromisoformat(date)
    except ValueError:
        return {"error": "日期格式必须是 YYYY-MM-DD"}
    if purpose not in ("ADULT", "0X00"):
        purpose = "ADULT"
    if date < time.strftime("%Y-%m-%d"):
        return {"error": "该日期已过期，12306 不再提供余票查询"}
    limit_day = time.strftime("%Y-%m-%d",
                              time.localtime(time.time() + PRESALE_DAYS * 86400))
    if date > limit_day:
        return {"error": "该日期尚未开售（12306 预售期约 %d 天，最远可查到 %s）"
                         % (PRESALE_DAYS, limit_day)}
    try:
        middles, plans = ticket.query_transfer(
            from_code, to_code, date, middle_code=middle_code, purpose=purpose)
    except ValueError as e:
        if "Expecting value" in str(e):
            return {"error": "12306 未返回中转数据（该日可能未开售或查询被限流），稍后再试"}
        return {"error": str(e)}
    except Exception as e:
        return {"error": str(e)}
    out = []
    for plan in plans:
        try:
            item = ticket.parse_transfer_plan(plan)
        except Exception as e:
            _warn("中转方案解析，跳过该条", e)
            continue
        if item:
            out.append(item)
    stations = []
    for raw in middles or []:
        code, _, name = str(raw).partition("#")
        if code and name:
            stations.append({"code": code, "name": name})
    return {"plans": out, "middleStations": stations, "date": date}

def _as_list(value):
    """字符串包成单元素列表、非列表降级为空列表。

    字符串若原样透传，下游推导式会逐字符拆（trains="G101" → {'G','1','0'}）。
    """
    if isinstance(value, str):
        return [value]
    if isinstance(value, (list, tuple)):
        return list(value)
    return []


def rpc_seat_priority_feedback(p):
    """首选席别输入框即时反馈（与 gui.NewTaskDialog 同源）。"""
    text = p.get("text") or ""
    checked = _as_list(p.get("checked"))
    trains = _as_list(p.get("trains"))
    txt, bad = ticket.seat_priority_feedback(text, checked, trains)
    return {"text": txt or "不填 = 只按下面勾选的席别顺序", "warn": bool(bad)}

_armed_fired = set()  # 已自动触发的抢票任务 id（防重）

def _armed_prepare_lead(t):
    """自动开抢的提前量（秒）：至少提前 3 分钟拉起 Grabber，留给登录+预热；
    warm_minutes 配得更大就按它。解析异常兜底 180 秒。"""
    try:
        return max(180, int(t.get("warm_minutes") or 10) * 60)
    except (TypeError, ValueError):
        return 180

def _armed_loop():
    """原 gui.GrabTaskForm._tick 的到点自动开抢职责：每 2s 扫一遍抢票任务。"""
    import datetime as _dt
    while True:
        time.sleep(2)
        try:
            now = _dt.datetime.now()
            for t in grabber.load_grab_tasks():
                tid = t.get("id")
                if tid in _armed_fired:
                    continue
                st = grabber_utils.parse_dt(str(t.get("start_time") or ""))
                if not st:
                    continue
                lead = _armed_prepare_lead(t)
                if (st - now).total_seconds() > lead:
                    # 提前 max(3min, warm_minutes) 启动：Grabber 起来后先登录+预热，
                    # 由 grabber 预热段等到开抢点再下单
                    continue
                if (now - st).total_seconds() > max(90, lead):
                    _armed_fired.add(tid)  # 窗口已过，缴械
                    push("log", {"line": "[提示] 任务 %s 开抢窗口已过，自动开抢已缴械" % (t.get("name") or tid), "tag": "warn"})
                    continue
                g = _grabbers.get(tid)
                if g and g.is_alive():
                    _armed_fired.add(tid)  # 已在抢，视为已触发
                    continue
                _armed_fired.add(tid)
                push("log", {"line": "[自动] 已到点，自动开始抢票 %s（%s）" % ((t.get("name") or tid), st.strftime("%H:%M:%S")), "tag": "info"})
                rpc_start_grab({"id": tid})
        except Exception as e:
            _warn("自动开抢轮询", e)

def rpc_search_station(p):
    """p = {q} → 本地模糊搜索车站（grabber.search_stations：拼音/简拼/电报码）。"""
    q = (p.get("q") or "").strip()
    if not q:
        return {"stations": []}
    hits = grabber.search_stations(q, limit=8)
    # kind：该站探测到的车次类型（"高铁"/"普速"/组合），没探测过是空串，仅作展示
    return {"stations": [{"name": h["name"], "code": h["code"],
                          "kind": grabber.station_kind(h["code"])} for h in hits]}

def _presets_of(cfg):
    """launcher 预设列表视图：字符串等非 list 按空表处理并告警。

    旧口径：list 原样返回字符串给前端；save 对字符串枚举字符后 x.get 抛错、
    保存失败原因不透明（2026-10-25 审）。
    """
    presets = cfg.get("presets")
    if presets is None:
        return []
    if not isinstance(presets, list):
        _warn("预设数据形状非法已降级",
              "presets 应为列表，实际 %s" % type(presets).__name__)
        return []
    return presets


def rpc_list_presets(_p):
    cfg = grabber.load_launcher_config()
    return {"presets": _presets_of(cfg),
            "station_history": cfg.get("station_history") or [],
            "query_history": cfg.get("query_history") or []}

def rpc_delete_preset(p):
    """p = {name}：删除常用行程预设。"""
    with filelock.file_lock(grabber.LAUNCHER_CFG_PATH + ".lock", timeout=10):
        cfg = grabber.load_launcher_config()
        name = p.get("name")
        before = _presets_of(cfg)
        cfg["presets"] = [x for x in before if not (isinstance(x, dict) and x.get("name") == name)]
        if len(cfg["presets"]) == len(before):
            return {"ok": False, "error": "预设不存在：" + str(name)}
        appcommon.atomic_write_json(grabber.LAUNCHER_CFG_PATH, cfg)
    return {"ok": True}

def rpc_save_preset(p):
    """p = {name, from, to, ...}"""
    # 预设写路径与 ticker 回写同病：无锁 load-modify-save，并发交错丢修改。
    with filelock.file_lock(grabber.LAUNCHER_CFG_PATH + ".lock", timeout=10):
        cfg = grabber.load_launcher_config()
        presets = _presets_of(cfg)
        cfg["presets"] = presets
        name = p.get("name") or ("预设 %d" % (len(presets) + 1))
        p["name"] = name
        for i, x in enumerate(presets):
            if isinstance(x, dict) and x.get("name") == name:
                presets[i] = p
                break
        else:
            presets.append(p)
        appcommon.atomic_write_json(grabber.LAUNCHER_CFG_PATH, cfg)
    return {"ok": True}
