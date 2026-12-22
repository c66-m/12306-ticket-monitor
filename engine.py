# -*- coding: utf-8 -*-
"""
监控引擎模块：多任务调度、优先级、自适应频率、防重复下单、状态持久化、日志与历史记录。

设计要点
    1. 任务调度：所有"监控中"状态的任务按各自频率独立轮询，每轮按优先级从高到低执行
    2. 轮询频率：adaptive 关闭时直接用 poll_interval_seconds；开启时按
       基准 × 时段系数(高峰/非高峰) × 优先级系数，且不低于 min_interval_seconds 下限
    3. 防重复下单（三层）：
       a. 本地 state.json 记录 区间|日期|车次|席别|乘车人组合
       b. 下单前查询账号未完成订单 + 目标日期已完成订单（order.py）
       c. 下单成功或判定为账号重复后，任务按 stop_after_order 停止，避免反复购买
    4. 断点续连：状态、已下单记录、历史均落盘，重启后监控中的任务直接恢复
    5. 稳定性：查询网络异常自动重试+指数退避，连续失败自动拉长轮询间隔，恢复后自动还原；
       登录会话定期体检，失效时相关任务标记"已失败"并提示重新登录
    6. 日志：控制台 + logs/ 下按天滚动文件，记录所有轮询、命中、下单尝试与状态变化

不做什么
    - 不支付、不绕过验证码（滑块出现时中止并在日志/控制台明确提示）

用法
    一般不直接运行；由 monitor.py 的交互菜单或 `python monitor.py run` 调用。
"""

import copy
import datetime
import json
import logging
import math
import os
import queue
import shutil
import sys
import time
import threading
from concurrent.futures import ThreadPoolExecutor

import appcommon

appcommon.ensure_utf8_stdio()

import browser_order
import filelock
import notify as notify_mod
import order as order_mod
import ticket
import logutil

HERE = os.path.dirname(os.path.abspath(__file__))

# 轮询间隔硬底线：低于该值会被提升，避免配置成 0 时无间隔空转打爆请求
MIN_INTERVAL_FLOOR = 1

# 无有效监控日期时的兜底轮询间隔（秒）：任务的 dates/date_range 非法或为空时，
# 用长间隔并告警，避免无效高频轮询（_run_task 会把该任务标为失败并停止）
NO_DATES_FALLBACK_INTERVAL = 300

# 判定「已有未支付订单」后本行程（各席别）的复查冷却（秒）：stop_after_order
# 关闭的任务不停止，但同一车次+日期在支付窗口内反复下单只会被 12306 以重复
# 订单拒绝（2026-10-24 D290 实跑：判定「任务停止」8 秒后即重新走完整下单
# 流程）。冷却到期自动复查：期间已支付→后续 dup 核查判 paid；已被 12306
# 逾期自动取消→恢复可下单。
UNPAID_RECHECK_SECONDS = 600

# 例行字段（last_poll/message/fail_streak）合并冲刷间隔（秒）：这些字段每轮
# 必写但价值低（纯展示/计数），高频轮询下逐次落盘会造成多余的文件锁争用与
# IO。改为打脏标，由主循环在此间隔内合并写一次；retry/status 等重要
# 事件仍立即 _save_state()，不参与节流（正确性不变）。
_STATE_FLUSH_INTERVAL = 5.0

# 任务并发执行上限：_run_task 平铺到 ThreadPoolExecutor，一个任务在下单/
# 长查询阻塞时不再让其它任务排队等它。浏览器下单走 browser_order.exclusive()
# 文件锁天然串行（不会并发抢同一 profile），因此这个上限只影响"查询/判定"
# 阶段的并行度，不会破坏下单互斥。上限取 4：监控通常是 3-5 个任务，且
# 12306 对高频并发查询有风控，不宜再放大。
MAX_TASK_WORKERS = 4

STATUS_LABELS = {
    "monitoring": "监控中",
    "retrying": "等待重试",
    "paused": "已暂停",
    "cancelled": "已取消",
    "success": "已成功",
    "failed": "已失败",
    "ambiguous": "待核对",
}
STATUS_COLORS = {}  # 预留；控制台不引入颜色库

ACTIVE_STATUSES = ("monitoring", "retrying")

LOG = logging.getLogger("monitor")


# 口径单源在 appcommon（原实现迁走，语义不变）；别名保留，调用点与测试 pin 不变。
_mask_order_no = appcommon.mask_order_no
_mask_names = appcommon.mask_names

_WARNED_PRIORITIES = set()


def _safe_priority(task):
    """priority 安全取值：非法值记一次警告并回默认值 5。

    供 task_interval 与调度排序共用，避免两处各写一套转换逻辑。
    """
    raw = task.get("priority") or 5
    try:
        return int(raw)
    except (TypeError, ValueError):
        key = repr(raw)
        if key not in _WARNED_PRIORITIES:
            _WARNED_PRIORITIES.add(key)
            LOG.warning("任务 %s 的 priority=%r 非法，已按默认值 5 处理",
                        task.get("name"), raw)
        return 5


# 日期展开跨度上限（天）：手改配置配出超长区间/超长日期列表时截断并明确报错，
# 防止每轮数百次查询触发 12306 限流/封 IP（Task 68c；GUI 交互 picker 另有 5 天上限）
MAX_EXPAND_DAYS = 31

_WARNED_CONFIG = set()


def _safe_config_int(raw, default, what):
    """配置整数安全取值：非法形状记一次警告后回默认值（Task 68a）。

    供 poll_interval_seconds / min_interval_seconds 共用：手改配置写成
    "abc" 时旧代码 int() 抛 ValueError 崩掉整个引擎进程。
    """
    try:
        return int(raw)
    except (TypeError, ValueError):
        key = ("int", what, repr(raw))
        if key not in _WARNED_CONFIG:
            _WARNED_CONFIG.add(key)
            LOG.warning("[配置] %s=%r 非法，已按默认值 %r 处理",
                        what, raw, default)
        return default


def _safe_config_float(raw, default, what):
    """配置浮点数安全取值：非法形状/非有限值记一次警告后回默认值（Task 68a）。

    供 adaptive 的各类 multiplier 共用：配成字符串时旧代码 iv*mult 抛
    TypeError 崩进程。
    """
    try:
        v = float(raw)
    except (TypeError, ValueError):
        v = None
    if v is None or not math.isfinite(v):
        key = ("float", what, repr(raw))
        if key not in _WARNED_CONFIG:
            _WARNED_CONFIG.add(key)
            LOG.warning("[配置] %s=%r 非法，已按默认值 %r 处理",
                        what, raw, default)
        return default
    return v


def _sanitize_tasks(raw):
    """tasks 字段形状校验（Task 68a）：非列表→记 error 后视为空；非 dict 条目→
    记 error 后跳过该条。绝不让手改配置的形状手误崩掉引擎进程。"""
    if raw is None:
        return []
    if not isinstance(raw, list):
        LOG.error("[配置] tasks 字段非列表，已忽略全部任务：%r", raw)
        return []
    out = []
    for t in raw:
        if isinstance(t, dict):
            out.append(t)
        else:
            LOG.error("[配置] tasks 含非法条目已跳过：%r", t)
    return out


def normalize_trains(task):
    """trains 字段归一化（Task 68b）：裸字符串（如漏写方括号的 "G101"）按单个
    车次处理并记警告，绝不逐字符拆（旧代码会拆成 ['G','1','0','1'] 静默漏单）。
    非字符串条目跳过（旧代码直接 AttributeError）。"""
    # 骨架（裸字符串不拆字符 / 非法形状忽略 / 非字符串条目跳过）已单源到
    # appcommon.normalize_trains；这里只保留「带任务名的警告文案」这层策略，
    # 与 grabber._normalize_trains 同一分层方式。
    return appcommon.normalize_trains(
        task.get("trains") or [],
        warn=lambda msg: LOG.warning("[配置] 任务「%s」的 trains %s",
                                     task.get("name"), msg),
        str_warn="为字符串，已按单个车次处理：%r",
        shape_warn="形状非法，已忽略：%r")


def normalize_seat_types(task):
    """seat_types 字段归一化（Task 93b）：裸字符串（如漏写方括号的 "硬座"）
    按单个席别处理并记警告，绝不逐字符拆（旧代码会拆成 ['硬','座']，
    ticket.seat_candidates_for 照单返回后与余票求交恒为空 → 任务永久
    静默漏单）。与 Task 68b 的 trains 口径一致。非字符串条目跳过。"""
    # 同 normalize_trains：骨架单源 appcommon，仅保留带任务名的文案。
    return appcommon.normalize_seat_types(
        task.get("seat_types") or [],
        warn=lambda msg: LOG.warning("[配置] 任务「%s」的 seat_types %s",
                                     task.get("name"), msg),
        str_warn="为字符串，已按单个席别处理：%r",
        shape_warn="形状非法，已忽略：%r")


def expand_dates(task):
    """把 dates + date_range 展开成日期列表（去重保序）。"""
    result = []
    dates = task.get("dates") or []
    if not isinstance(dates, list):
        # 整字段非列表（如漏写方括号的 "dates": 20261009）：记警告后视为空，
        # 绝不让单个任务的手误崩掉整个引擎进程
        LOG.warning("[配置] 任务「%s」的 dates 字段非列表，已忽略：%r",
                    task.get("name"), dates)
        dates = []
    for d in dates:
        if isinstance(d, str):
            result.append(d)
        else:
            # 非字符串条目（如未加引号的整数日期）：记警告后跳过，
            # 绝不让单个任务的手误崩掉整个引擎进程
            LOG.warning("[配置] 任务「%s」的 dates 含非法条目已跳过：%r",
                        task.get("name"), d)
    dr = task.get("date_range")
    if not dr:
        # 未配置（或空）date_range：正常情况，静默跳过（保持旧行为）
        pass
    elif (isinstance(dr, (list, tuple)) and len(dr) == 2
            and isinstance(dr[0], str) and isinstance(dr[1], str)):
        try:
            d0 = datetime.date.fromisoformat(dr[0])
            d1 = datetime.date.fromisoformat(dr[1])
        except (ValueError, TypeError):
            # 非法日期区间：记警告后跳过，绝不让单个任务的手误崩掉整个引擎进程
            LOG.warning("[配置] 任务「%s」的 date_range 非法，已跳过：%r",
                        task.get("name"), dr)
        else:
            if d1 >= d0:
                span = (d1 - d0).days + 1
                if span > MAX_EXPAND_DAYS:
                    cut = d0 + datetime.timedelta(days=MAX_EXPAND_DAYS - 1)
                    LOG.error(
                        "[配置] 任务「%s」的 date_range 跨度 %d 天超过上限 %d 天，"
                        "已截断为 %s~%s；超长区间会导致每轮数百次查询、"
                        "触发 12306 限流/封 IP",
                        task.get("name"), span, MAX_EXPAND_DAYS,
                        d0.isoformat(), cut.isoformat())
                    d1 = cut
                d = d0
                while d <= d1:
                    result.append(d.isoformat())
                    d += datetime.timedelta(days=1)
    else:
        # 病态形状（dict、单元素、嵌套、非字符串元素、整数等）：
        # 记警告后跳过，绝不让单个任务的手误崩掉整个引擎进程
        LOG.warning("[配置] 任务「%s」的 date_range 形状非法，已跳过：%r",
                    task.get("name"), dr)
    seen, uniq = set(), []
    for x in result:
        if x not in seen:
            seen.add(x)
            uniq.append(x)
    if len(uniq) > MAX_EXPAND_DAYS:
        LOG.error(
            "[配置] 任务「%s」的监控日期共 %d 个超过上限 %d 天，已截断为前 %d 个；"
            "超长日期列表会导致每轮数百次查询、触发 12306 限流/封 IP",
            task.get("name"), len(uniq), MAX_EXPAND_DAYS, MAX_EXPAND_DAYS)
        uniq = uniq[:MAX_EXPAND_DAYS]
    return uniq


def future_dates(task, today=None):
    """只保留今天及以后的日期；返回 (未来日期列表, 已过期数量)。"""
    today = today or datetime.date.today()
    dates = expand_dates(task)
    kept, expired = [], 0
    for d in dates:
        try:
            if datetime.date.fromisoformat(d) >= today:
                kept.append(d)
            else:
                expired += 1
        except (ValueError, TypeError):
            expired += 1
    return kept, expired


def dedup_key(task, date, train_code, seat_name, passenger_names):
    """下单目标唯一键：区间|日期|车次|席别|乘车人组合（排序后拼接）。

    防重（dedup）已下线，本函数仍被 retry 冷却表、dup_streak 连击计数与日志
    归因复用——这三个场景需要的是"同一个下单目标"，与是否重复下单无关。
    名字沿用旧称，避免调用点与测试大范围改名。"""
    names = "|".join(sorted(passenger_names)) if passenger_names else "*"
    return "{0}|{1}|{2}|{3}|{4}|{5}".format(
        task["from"], task["to"], date, train_code, seat_name, names)


def _drop_dedup(state):
    """丢弃旧 state 的防重数据（单点实现已下沉到 appcommon.drop_dedup_state）。"""
    return appcommon.drop_dedup_state(state)


def _tasks_fingerprint(tasks):
    """任务集合（名+全部内容）的指纹：供 _sync_config 判断任务是否实际
    变化。序列化失败（极端形状）返回 None，调用方按「已变化」保守处理。"""
    try:
        return json.dumps(tasks, sort_keys=True, ensure_ascii=False,
                          default=str)
    except (TypeError, ValueError):
        return None


class MonitorEngine(object):
    def __init__(self, config_path=None, setup_logging=True):
        """setup_logging=False 时由调用方（如 GUI）自行接管日志处理器。"""
        self.config_path = config_path or appcommon.config_path(HERE)
        try:
            with open(self.config_path, encoding="utf-8-sig") as f:
                self.config = json.load(f)
        except FileNotFoundError:
            # Task 102：缺 config 文件（python engine.py 裸跑且无配置文件）——
            # 旧代码抛裸 FileNotFoundError 崩进程；记 error 后用空配置继续
            # （Task 91 同口径：进程不崩；修好文件后 _sync_config 自动恢复，
            #  mtime 从 None 变为有效值即触发同步）。
            LOG.error("[配置] %s 不存在，已按默认配置继续",
                      self.config_path)
            self.config = {}
        except json.JSONDecodeError:
            # Task 105：文件存在但内容非法 JSON——旧代码抛裸 JSONDecodeError
            # 崩进程（Task 91 同 P1 类；第三轮重扫和 Task 91 两次漏网，只覆盖
            # "合法 JSON 但非对象"）；记 error 后用空配置继续。文件存在故
            # _config_mtime 取有效值，修好文件后 mtime 变化 → _sync_config
            # 自动恢复（Task 91/102 同机制；_sync_config 已有 Task 72 降级）。
            LOG.error("[配置] %s 内容不是合法 JSON，已按默认配置继续",
                      self.config_path)
            self.config = {}
        except UnicodeDecodeError:
            # Task 107：文件存在但不是 UTF-8 编码——open(encoding="utf-8")
            # 抛裸 UnicodeDecodeError 崩进程（Task 91/105 同 P1 类；它是
            # JSONDecodeError 的 ValueError 兄弟类，两个分支都捕获不到）；
            # 记 error 后用空配置继续。文件存在故 _config_mtime 取有效值，
            # 用户转码修复后 mtime 变化 → _sync_config 自动恢复（同机制）。
            LOG.error("[配置] %s 不是 UTF-8 编码，已按默认配置继续",
                      self.config_path)
            self.config = {}
        if not isinstance(self.config, dict):
            # Task 91：顶层非 dict（手改误删大括号成 [] 等）——旧代码后续
            # self.config.get(...) 抛 AttributeError 崩进程；记 error 后用
            # 空配置继续（Task 68 口径：非法形状用安全默认值，进程不崩）。
            LOG.error("[配置] %s 顶层不是对象（%s），已按默认配置继续",
                      self.config_path, type(self.config).__name__)
            self.config = {}
        try:
            self._config_mtime = os.path.getmtime(self.config_path)
        except OSError:
            self._config_mtime = None

        self.state_path = appcommon.state_path_of(self.config, HERE)
        self.history_path = appcommon.history_path_of(self.config, HERE)
        self.log_dir = appcommon.logs_dir(HERE, self.config)
        # 订单库路径做成实例属性：测试用 object.__new__ 构造引擎时会注入临时
        # 目录，避免「官方回读未支付」分支把假订单写进真实 data/orders.json。
        self.orders_path = appcommon.data_path("orders.json")
        # 例行字段写盘节流：_mark_state_dirty 置脏（last_poll/message 等低频高
        # 频写入点），主循环 _flush_state_if_dirty 在 _STATE_FLUSH_INTERVAL 内
        # 合并写。任何 _save_state() 都可能在过程中被 _run_task 的业务分支直接
        # 调用（冷却/状态变更），因此该机制不改变"重要状态立即落盘"的语义。
        self._state_dirty = False
        self._last_state_flush = 0.0
        self.state = self._load_state()
        # 外部写入基线：内存上次见到的磁盘 status/message。合并落盘时磁盘
        # 与基线不同 ⇒ 其它进程（GUI/launcher）改过，磁盘优先，避免引擎把
        # 用户刚点的暂停/取消整条覆盖（2026-10-19 审查）。
        self._status_seen = _task_status_map(self.state)
        try:
            self._state_mtime = os.path.getmtime(self.state_path)
        except OSError:
            self._state_mtime = None

        try:
            self.name2code, self.code2name = ticket.load_station_map()
        except Exception as e:
            # 离线首跑：车站表下载失败不得崩监控，空表降级运行；
            # 联网后下次启动自动恢复
            LOG.error("[网络] 车站数据加载失败，将以空表降级运行：%s", e)
            self.name2code, self.code2name = {}, {}
        self.tasks = _sanitize_tasks(self.config.get("tasks"))
        self._tasks_changed = False  # _sync_config 维护：任务集合是否实际变化
        # 已删除任务名的墓碑（内存态）：删任务与在途轮询竞速时，拦住
        # _note_failure / 轮询后 setdefault 把已清掉的 state 条目复活。
        # _sync_config 见到同名任务重建即清除，不影响新任务。
        self._deleted_names = set()
        # 已告警过的重名集合（R1-14）：同一批重名只报一次，不随每轮
        # _sync_config 重复刷屏；重名消失后自动移出、再现会重新告警。
        self._dup_warned_names = set()

        self.base_interval = _safe_config_int(
            self.config.get("poll_interval_seconds", 45), 45,
            "poll_interval_seconds")
        self.min_interval = max(MIN_INTERVAL_FLOOR,
                                _safe_config_int(
                                    self.config.get("min_interval_seconds", 30),
                                    30, "min_interval_seconds"))
        if self.min_interval < 15:
            LOG.info("min_interval_seconds=%s：轮询较激进，注意 12306 限流/封 IP 风险",
                     self.min_interval)

        if setup_logging:
            self._setup_logging()
        self._ensure_task_names()
        self._resume_or_init_status()
        self._check_duplicate_task_names()

    # ----------------------------- 日志 -----------------------------

    def _setup_logging(self):
        log_dir = getattr(self, "log_dir", None) or appcommon.logs_dir(
            HERE, getattr(self, "config", None))
        os.makedirs(log_dir, exist_ok=True)
        # 按天滚动：长跑跨天后日志自动切到新日期的文件
        fh = logutil.DayFileHandler(log_dir, "monitor")
        fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
        sh = logging.StreamHandler()
        sh.setFormatter(logging.Formatter("[%(levelname)s] %(message)s"))
        LOG.setLevel(logging.INFO)
        for h in list(LOG.handlers):
            LOG.removeHandler(h)
            try:
                h.close()      # removeHandler 不关流：不 close 会泄漏日志文件句柄
            except Exception:
                pass
        LOG.addHandler(fh)
        LOG.addHandler(sh)
        # 问题台账：WARNING 及以上落 data/problem_log.jsonl，供界面「问题日志」页
        LOG.addHandler(logutil.ProblemLogHandler())
        LOG.propagate = False

    # ----------------------------- 状态持久化 -----------------------------

    def _load_state(self):
        # 读与写侧持同一把 file_lock：_save_state 的 fallback_direct 直写是
        # 非原子的（open "w" 截断后再写），不持锁读可能撞上写一半的撕裂文件
        # → json 误判损坏 → 健康 state.json 被隔离。只包住读本身，
        # quarantine / _save_state 留在锁外（顺序持锁，不嵌套）。
        lock_timeout = False
        try:
            with filelock.file_lock(self.state_path + ".lock"):
                state, err, read_fp = appcommon.read_state_or_none(
                    self.state_path)
        except TimeoutError as e:
            # 锁争用超时（另一进程长时间持有写锁）：与瞬时占用（Task 40）同口径——
            # 本次跳过加载，不挪档、不重建、不落盘；_sync_state 会在文件变化后重载。
            # 绝不能把健康文件当坏档隔离（旧行为丢防重记录），也不能落盘空状态
            # 覆盖对方正在写的文件。
            LOG.warning("state.json 锁争用超时，本次跳过加载，稍后重试: %s", e)
            lock_timeout = True
            old = getattr(self, "state", None)
            # Task 72 rework：与正常路径同为 3-tuple 解包（read_fp 本路径恒为
            # None——锁都没拿到，不可能有"读失败瞬间"指纹；下游 quarantine
            # 分支因 lock_timeout 不会执行到）。
            state, err, read_fp = (old if isinstance(old, dict) else {}), None, None
        state_ok = err is None and not lock_timeout
        if err is not None:
            if isinstance(err, OSError):
                # 瞬时占用（另一进程正在写 state.json，读句柄撞车）：本次跳过
                # 加载，不挪档、不重建、不落盘；_sync_state 会在文件变化后重载。
                # 绝不能把健康文件当坏档隔离（旧行为会把任务状态一起丢掉）。
                LOG.warning("state.json 被占用，本次跳过加载，稍后重试: %s", err)
                old = getattr(self, "state", None)
                state = old if isinstance(old, dict) else {}
            else:
                LOG.warning("state.json 读取失败: %s", err)
                # 读不出来 ≠ 空状态：挪档留证（时间戳名，见 appcommon.quarantine_corrupt），
                # 再从空状态重建。丢 state 会丢掉任务运行状态与冷却计数，
                # 在途订单仍可能已生成——必须醒目提示去核对在途行程。
                # 传入读失败瞬间（持锁内，由 read_state_or_none 在读取结束时抓取）
                # 的指纹：若另一进程在此期间已写入健康文件，quarantine 会放弃
                # 隔离，避免误伤（Task 33 TOCTOU 守卫；Task 72 修复"释放锁后现
                # 抓指纹"架空守卫的回归）。
                bad = appcommon.quarantine_corrupt(self.state_path, read_fp)
                if bad is None:
                    # 挪不动（如杀毒软件占用）：本次不落盘，免得下面的
                    # _save_state 把仅存的坏档覆盖掉
                    LOG.warning("坏档挪移失败（文件被占用？），本次不落盘以保留证据")
                else:
                    LOG.warning(
                        "坏档已挪为 %s，从空状态重建。其它任务的运行状态与"
                        "防重记录都在坏档里——请尽快到 12306「未支付订单」"
                        "核对在途行程，避免重复下单", bad)
                state = {}
        # 防重（dedup）已下线：旧 state 的 dedup 节与平铺防重键在加载时丢弃，
        # 不再参与判断，也不再写回（见 _drop_dedup）。
        _drop_dedup(state)
        state.setdefault("tasks", {})
        state.setdefault("retry", {})
        state = self._sanitize_state_tasks(state)
        if state_ok:
            self._save_state(state)
        return state

    def _sanitize_state_tasks(self, state):
        """state.json 节级形状校验（Task 93a）：tasks 节被手改成非 dict
        （如 []）时，setdefault 只补缺键、损坏形状原样透过 → 后续
        self.state["tasks"].setdefault(...) 直接 AttributeError：启动崩
        （__init__→_resume_or_init_status）或运行中 _sync_state 重载后
        线程死亡。记 error 并按空任务集安全降级，线程不死。
        _load_state 与 _reload_state 共用（两条独立漏斗）。"""
        if not isinstance(state.get("tasks"), dict):
            LOG.error("[状态] %s 的 tasks 节不是对象（%s），已按空任务集降级；"
                      "请检查文件是否被手改损坏",
                      self.state_path, type(state.get("tasks")).__name__)
            state["tasks"] = {}
        return state

    def _save_state(self, state=None):
        if state is None:
            state = self.state
        self.state = state
        lock = getattr(self, "_save_lock", None)
        if lock is None:  # 兼容未初始化锁的旧实例
            lock = self._save_lock = threading.Lock()
        with lock:  # 同一实例内跨线程（GUI/引擎）串行化写入
            # Task 57：读-改-写全程持 file_lock。旧代码在拿锁前已从内存
            # deepcopy 出快照 → 写回时覆盖 launcher/gui 并发写入的变更
            # （丢任务/状态）。现锁内重读文件 → 合并内存变更 → 写回。
            try:
                with filelock.file_lock(self.state_path + ".lock"):
                    # 锁内重读：读到的一定是其它持锁写方已落盘的最新内容
                    disk_state = load_state_file(self.state_path)
                    snapshot = None
                    for _ in range(3):
                        try:
                            # 用副本序列化：避免跨线程（GUI 操作与引擎线程）
                            # 修改同一字典导致异常；tombstoned 的 set() 拷贝
                            # 同样可能撞上 note_task_deleted 的并发 add，
                            # 一并放在重试循环内
                            tombstoned = set(
                                getattr(self, "_deleted_names", None) or ())
                            snapshot = copy.deepcopy(
                                _merge_state_for_save(
                                    disk_state, state, tombstoned,
                                    getattr(self, "_status_seen", None)))
                            break
                        except RuntimeError:  # 字典/集合并发修改导致的迭代异常
                            time.sleep(0.02)
                    if snapshot is None:
                        # Task 72：兜底浅拷贝仍可能撞上并发修改 → 捕获后告警
                        # 并跳过本次落盘（内存态保留完好，下次 _save_state 重试），
                        # 绝不能让 RuntimeError 逃出主循环杀死引擎。
                        try:
                            snapshot = copy.deepcopy(dict(state))
                        except RuntimeError as e:
                            LOG.error("state.json 快照失败（并发修改），"
                                      "本次跳过落盘: %s", e)
                            return self.state
                    # 原子写入：先写临时文件再替换，避免两线程同时写坏 state.json
                    # 临时名/重试/直写兜底语义由 appcommon 参数化保留；
                    # 跨进程锁与 grabber.append_monitor_task 的 state 段互斥
                    try:
                        # 不用 fallback_direct：replace 重试耗尽时宁丢本轮落盘，
                        # 绝不直写——直写被强杀/打断会撕裂 state.json（单字符截断），
                        # 下一次 launcher 读到即挪档，防重记录全丢。
                        appcommon.atomic_write_json(self.state_path, snapshot,
                                                    fallback_direct=False)
                    except OSError as e:
                        # Windows 下目标被其它句柄占用：跳过本次落盘，内存态保留，
                        # 下次 _save_state 重试。
                        LOG.warning("state.json 替换失败，本次跳过落盘: %s", e)
                        return self.state
                    except RuntimeError as e:
                        # Task 72：序列化期间被并发修改（防御性：快照本已是独立
                        # 深拷贝，正常到不了；若到，同样跳过落盘不逃出主循环）
                        LOG.error("state.json 序列化期间被并发修改，"
                                  "本次跳过落盘: %s", e)
                        return self.state
            except TimeoutError as e:
                # 锁争用超时：本次跳过落盘，内存态保留完好，下次 _save_state
                # 重试。绝不能让异常杀死引擎监控线程（→ 漏单）。
                LOG.warning("state.json 锁争用超时，本次跳过落盘，稍后重试: %s",
                            e)
                return self.state
        self._status_seen = _task_status_map(snapshot)
        self._apply_merged_status(snapshot)
        try:
            self._state_mtime = os.path.getmtime(self.state_path)
        except OSError:
            pass
        # 已实际落盘：例行字段的脏标随之清空，冲刷基准时间推进。
        # 仅成功路径走到此处；锁争用/序列化失败的 return 在更早，脏标保留待重试。
        self._state_dirty = False  # 兼容绕过 __init__ 的测试实例
        self._last_state_flush = time.time()
        return self.state

    def _apply_merged_status(self, snapshot):
        """把合并结果的 status/message 同步回内存条目（就地改，保引用）。

        外部写入（用户暂停/取消）已写盘：若内存不同步，下一轮 _save_state
        会拿旧内存值再覆盖回去，暂停变成「闪一下又跑」。
        """
        snap_tasks = snapshot.get("tasks") if isinstance(snapshot, dict) else None
        live_tasks = self.state.get("tasks") if isinstance(self.state, dict) else None
        if not isinstance(snap_tasks, dict) or not isinstance(live_tasks, dict):
            return
        for name, snap in list(snap_tasks.items()):
            live = live_tasks.get(name)
            if isinstance(live, dict) and isinstance(snap, dict):
                live["status"] = snap.get("status", live.get("status"))
                live["message"] = snap.get("message", live.get("message"))

    def _mark_state_dirty(self):
        """例行字段（last_poll/message 等）变更：只置脏标，不立即落盘。

        与直接 _save_state() 的区别仅在于"写盘时机"：交由主循环在
        _STATE_FLUSH_INTERVAL 内合并写一次。调用点必须确认这些字段属于
        "每轮必写、丢了也无关正确性"的例行信息；凡涉及 retry/任务
        状态转移等落盘后才安全的语义，仍直接调 _save_state()。"""
        self._state_dirty = True  # 兼容绕过 __init__ 的测试实例

    def _flush_state_if_dirty(self):
        """主循环统一冲刷例行字段脏标：距上次落盘 ≥ _STATE_FLUSH_INTERVAL 才写。

        返回 True 表示本轮已实际落盘。若仍在节流窗口内则只保留脏标，等到期后
        由下一轮冲刷兜底（期间任何业务 _save_state 都会顺带清标）。"""
        if not getattr(self, "_state_dirty", False):
            return False
        now = time.time()
        if now - getattr(self, "_last_state_flush", 0.0) < _STATE_FLUSH_INTERVAL:
            return False
        self._save_state()
        return True

    def _reload_state(self):
        """仅重新读取 state.json（供运行中的引擎同步外部修改，不触发写入）。

        锁争用超时返回 None：调用方保留旧状态、稍后重试；绝不能回退成 {}
        覆盖内存里的任务运行状态。
        内容损坏同样返回 None（Task 72）：先挪档留证 + 醒目告警（与 _load_state
        同级），绝不静默吞成 {}——否则 _sync_state 会用空状态覆盖内存态，
        随后 _save_state 经合并把空状态写回磁盘，丢任务状态与冷却计数。"""
        if not os.path.exists(self.state_path):
            state = {}
        else:
            try:
                # 与 _load_state 同理：读与写侧持同一把 file_lock，
                # 避免撞上 _save_state fallback_direct 直写的撕裂文件
                # → json 误判损坏 → self.state = {} → 空状态被落盘。
                with filelock.file_lock(self.state_path + ".lock"):
                    state, err, read_fp = appcommon.read_state_or_none(
                        self.state_path)
            except TimeoutError as e:
                LOG.warning("state.json 锁争用超时，本次跳过重载，稍后重试: %s",
                            e)
                return None
            if err is not None:
                if isinstance(err, OSError):
                    # 瞬时占用（另一进程正在写）：本次跳过重载，不挪档；
                    # _sync_state 会在文件变化后重试（Task 40 口径）。
                    LOG.warning("state.json 被占用，本次跳过重载，稍后重试: %s",
                                err)
                    return None
                LOG.warning("state.json 重载失败: %s", err)
                # 读不出来 ≠ 空状态：挪档留证（时间戳名），保留旧内存态。
                # 传入读失败瞬间（持锁内）的指纹，避免误伤健康文件。
                bad = appcommon.quarantine_corrupt(self.state_path, read_fp)
                if bad is None:
                    LOG.warning("坏档挪移失败（文件被占用？），保留旧内存态")
                else:
                    LOG.warning(
                        "坏档已挪为 %s，保留旧内存态。其它任务的运行状态与"
                        "冷却/连击记录都在坏档里——请到 12306「未支付订单」"
                        "核对在途行程", bad)
                return None
        _drop_dedup(state)
        state.setdefault("tasks", {})
        state.setdefault("retry", {})
        state = self._sanitize_state_tasks(state)
        return state

    def _adopt_state(self, new_state):
        """接管一份新 state，但保持 tasks[name] 的对象同一性。

        worker 线程握着 entry = state["tasks"][name] 的引用（见 _run_task），
        下单结果写回 busy_count / fail_streak / message 全走它。直接把
        self.state 换成新 dict，那些写入就落进脱管的老字典——不报错、不落盘、
        静默丢失。这里把新内容合并进旧 dict，引用保持有效。"""
        old_tasks = self.state.get("tasks") if isinstance(self.state, dict) else None
        new_tasks = new_state.get("tasks") if isinstance(new_state, dict) else None
        if isinstance(old_tasks, dict) and isinstance(new_tasks, dict):
            for name, new_task in list(new_tasks.items()):
                cur = old_tasks.get(name)
                if isinstance(cur, dict) and isinstance(new_task, dict):
                    cur.clear()
                    cur.update(new_task)
                    new_tasks[name] = cur
        self.state = new_state

    def _sync_state(self):
        """检测 state.json 是否被外部（GUI/其他进程）修改，有则重新加载。"""
        try:
            m = os.path.getmtime(self.state_path)
        except OSError:
            return
        if m != self._state_mtime:
            new_state = self._reload_state()
            if new_state is None:
                # 锁争用超时：保留旧内存态且不推进 mtime，下轮继续尝试重载
                return
            self._adopt_state(new_state)
            self._state_mtime = m
            self._status_seen = _task_status_map(self.state)

    def _sync_config(self):
        """检测 config.json 是否被修改（GUI 增删任务）：有则热更新任务列表。
        返回 True 表示本次同步已应用（配置/任务列表已刷新）；任务集合
        （名+内容指纹）是否实际变化另记于 self._tasks_changed，主循环
        仅在其为 True 时重建调度表——仅设置类变更（通知/预设等）不得
        重置各任务的 next_due（含失败退避）（R3）。"""
        try:
            m = os.path.getmtime(self.config_path)
        except OSError:
            return False
        if m == getattr(self, "_config_mtime", None):
            return False
        try:
            with open(self.config_path, encoding="utf-8-sig") as f:
                new_config = json.load(f)
        except Exception as e:
            # Task 72：解析失败不消费 mtime——否则本次配置变更永久被忽略，
            # 需再改一次文件才重同步。下次 _sync_config 会重试本次变更。
            LOG.warning("[配置] config.json 重新读取失败：%s", e)
            return False
        if not isinstance(new_config, dict):
            # Task 91：热更新读到顶层非 dict——记 error，保留旧配置继续；
            # 消费 mtime 避免每次轮询重复报错（修好文件后 mtime 变化会再次同步）。
            LOG.error("[配置] %s 顶层不是对象（%s），已忽略本次变更",
                      self.config_path, type(new_config).__name__)
            self._config_mtime = m
            return False
        self._config_mtime = m
        self.config = new_config
        self.base_interval = _safe_config_int(
            self.config.get("poll_interval_seconds", 45), 45,
            "poll_interval_seconds")
        self.min_interval = max(MIN_INTERVAL_FLOOR,
                                _safe_config_int(
                                    self.config.get("min_interval_seconds", 30),
                                    30, "min_interval_seconds"))
        raw_tasks = self.config.get("tasks")
        old_fp = _tasks_fingerprint(self.tasks)
        self.tasks = _sanitize_tasks(raw_tasks)
        current_names = {t.get("name") or "" for t in self.tasks}
        # Task 72：清孤儿 state 条目——config 已无此任务，state 残留不再需要，
        # 否则 state.json 缓慢膨胀（删任务只清内存条目时亦然）。
        # 形状损坏的 tasks（如手误写成 dict）不触发清理：_sanitize_tasks 已记
        # error 并视为空，此时清条目会误删"修好配置后还会回来"的任务状态。
        state_tasks = (self.state.get("tasks")
                       if isinstance(self.state, dict) else None)
        if isinstance(state_tasks, dict) and (
                raw_tasks is None or isinstance(raw_tasks, list)):
            pruned = [n for n in state_tasks if n not in current_names]
            for n in pruned:
                del state_tasks[n]
            if pruned:
                # Task 72 rework：清理出的孤儿名一并落墓碑，否则
                # _merge_state_for_save 的 union 合并会在下次 _save_state
                # 把磁盘残留条目复活（内存已删、磁盘复活）。
                # 墓碑清除步在后：pruned 不在 current_names 内，墓碑被保留；
                # 同名任务回到配置时清除步会清掉该墓碑（语义不变）。
                deleted = getattr(self, "_deleted_names", None)
                if deleted is None:
                    deleted = self._deleted_names = set()
                deleted.update(pruned)
        # 同名任务重建后清墓碑：删任务时记的墓碑只拦"已删除"的在途写回，
        # 新任务必须正常轮询
        deleted = getattr(self, "_deleted_names", None)
        if deleted:
            self._deleted_names = {n for n in deleted
                                   if n not in current_names}
            # Task 72：墓碑上限防膨胀。只在极端情况下截断（反复删建大量任务）；
            # 被截掉的墓碑最坏导致一条在途写回短暂复活孤儿条目，下次同步即清。
            if len(self._deleted_names) > 500:
                self._deleted_names = set(
                    list(self._deleted_names)[:500])
        self._ensure_task_names()
        # 任务集合指纹须在补名后计算（与同步前的 self.tasks 同口径比对）
        self._tasks_changed = _tasks_fingerprint(self.tasks) != old_fp
        self._resume_or_init_status()  # 仅补缺省状态，不覆盖已有状态
        self._check_duplicate_task_names()
        LOG.info("[配置] 已同步任务列表，共 %d 个任务", len(self.tasks))
        return True

    def _prune_retry_map(self, retry_map, max_entries=200):
        """冷却表防膨胀：清除过期条目；仍过多则裁掉最旧的。

        retry_reason（冷却原因表，2026-10-26 防重硬防线）与 retry 同键，
        冷却键被清掉时原因键一并清，防残留 reason 让下一轮冷却误走回读分支。"""
        reason_map = (self.state or {}).get("retry_reason")
        if isinstance(reason_map, dict):
            for k in [k for k in reason_map if k not in retry_map]:
                del reason_map[k]
        if len(retry_map) <= max_entries:
            return
        now = time.time()
        for k in [k for k, v in retry_map.items() if v < now - 3600]:
            del retry_map[k]
        if len(retry_map) > max_entries:
            for k in sorted(retry_map, key=retry_map.get)[:len(retry_map) - max_entries]:
                del retry_map[k]

    def _ensure_task_names(self):
        for i, t in enumerate(self.tasks):
            if not t.get("name"):
                t["name"] = "任务{0}".format(i + 1)

    def _check_duplicate_task_names(self):
        """R1-14：重名任务检测。调度（next_due/inflight）与状态全按任务
        名为键，同名任务会互相遮蔽——只有一个能被调度、暂停/恢复互相
        串扰；旧代码既不去重也不告警，另一任务静默永不监控。发现重名
        即 LOG.error 明确列出；同一批重名只报一次（已告警集合去重，
        重名消失后移出集合、再次出现会重新告警）。"""
        counts = {}
        for t in self.tasks:
            n = t.get("name") or ""
            if n:
                counts[n] = counts.get(n, 0) + 1
        dups = {n for n, c in counts.items() if c > 1}
        warned = getattr(self, "_dup_warned_names", None)
        if warned is None:
            warned = self._dup_warned_names = set()
        new_dups = dups - warned
        if new_dups:
            LOG.error("[配置] 检测到重名监控任务：%s——引擎按任务名调度与"
                      "保存状态，同名任务会互相遮蔽（只有一个能被调度、"
                      "状态互相串扰），请改名区分（并入日期/乘车人）",
                      "、".join(sorted(new_dups)))
        self._dup_warned_names = dups

    def _resume_or_init_status(self):
        """重启后：保留上次状态；新任务默认"已暂停"（未启动）。
        只有用户在界面勾选启动/恢复后才进入监控，避免"未启动却还在监控"。"""
        for t in self.tasks:
            name = t["name"]
            entry = self.state["tasks"].setdefault(name, {})
            if "status" not in entry:
                entry["status"] = "paused"
                entry["fail_streak"] = 0
                entry["last_poll"] = 0
                entry["message"] = "新建任务，未启动"
        self._save_state()

    # ----------------------------- 状态读写（供 CLI 使用） -----------------------------

    def task_status(self, task):
        name = task["name"]
        return self.state["tasks"].get(name, {}).get("status", "paused")

    def set_task_status(self, task, status, message="", force=False):
        name = task["name"]
        # 墓碑守卫（Task 53 返工）：已删除任务的在途轮询写回不得复活 state
        # 条目——setdefault 会无声复活；GUI 显式动作（恢复/重置/新建）经
        # force=True 放行（删→同名重建流程不受影响）。
        if not force and name in getattr(self, "_deleted_names", ()):
            LOG.info("[状态] 任务 %s 已删除，忽略状态写入 %s %s",
                     name, STATUS_LABELS.get(status, status), message)
            return
        entry = self.state["tasks"].setdefault(name, {})
        cur = entry.get("status", "monitoring")
        # 用户主动暂停/取消的状态不允许被引擎例行写入覆盖：
        # 暂停可能在耗时 API 调用期间发生，调用返回后引擎如果把状态改回
        # retrying/monitoring 会导致"已暂停但仍在监控"且无法编辑。
        # GUI 的恢复/重置/取消等明确操作通过 force=True 显式覆盖。
        if not force and cur in ("paused", "cancelled") \
                and status not in ("paused", "cancelled"):
            LOG.info("[状态] 任务 %s 已 %s，忽略覆盖为 %s %s",
                     name, STATUS_LABELS.get(cur, cur),
                     STATUS_LABELS.get(status, status), message)
            return
        entry["status"] = status
        if message:
            entry["message"] = message
        self._save_state()
        LOG.info("[状态] 任务 %s -> %s %s", name, STATUS_LABELS.get(status, status), message)

    def note_task_deleted(self, name):
        """GUI 删除任务时调用：立即从内存状态中清除该任务条目并落盘。

        不等下一次 _sync_state 的 mtime 检查——否则删任务后、引擎下次同步前
        （≤一个轮询间隔）该任务仍会被调度（幽灵监控），且内存里的旧条目可能
        被后续 _save_state 写回文件、复活成孤儿 state。同名重建任务也不会再
        继承陈旧状态。

        另记墓碑：删任务若恰撞上该任务的在途轮询，_note_failure、轮询后的
        setdefault 与 set_task_status 都会把条目复活——墓碑拦住这三处写回
        （_sync_config 见到同名重建即清墓碑）。
        """
        tasks = self.state.get("tasks")
        if isinstance(tasks, dict):
            tasks.pop(name, None)
        if name:
            # 兼容绕过 __init__ 构造的旧实例（测试的 make_engine 等）
            deleted = getattr(self, "_deleted_names", None)
            if deleted is None:
                deleted = self._deleted_names = set()
            deleted.add(name)
        self._save_state()

    # ----------------------------- 自适应频率 -----------------------------

    @staticmethod
    def _soonest_date(task):
        dates = expand_dates(task)
        return min(dates) if dates else None

    def task_interval(self, task):
        """计算任务的有效轮询间隔（秒）。"""
        ad = self.config.get("adaptive") or {}
        if not isinstance(ad, dict):
            LOG.warning("[配置] adaptive 字段非字典，已禁用自适应频率：%r", ad)
            ad = {}
        iv = float(self.base_interval)
        if ad.get("enabled", True):
            soon = self._soonest_date(task)
            if soon is None:
                # 无有效监控日期：日期配置非法或为空，用兜底长间隔并告警，
                # 避免无效高频轮询（_run_task 会把该任务标为失败并停止）
                LOG.warning("[配置] 任务「%s」没有有效监控日期（date_range/dates 非法或为空），"
                            "使用兜底间隔 %ss", task.get("name"), NO_DATES_FALLBACK_INTERVAL)
                return max(self.base_interval, NO_DATES_FALLBACK_INTERVAL)
            hour = datetime.datetime.now().hour
            peak = ad.get("peak_hours") or [6, 23]
            if (isinstance(peak, (list, tuple)) and len(peak) == 2
                    and all(isinstance(x, (int, float)) for x in peak)):
                in_peak = peak[0] <= hour < peak[1]
            else:
                # 非法形状（单元素列表/字符串等）：记警告后禁用自适应频率，
                # 绝不让手改配置崩掉引擎进程（Task 68a）
                LOG.warning("[配置] adaptive.peak_hours 形状非法 %r，已禁用自适应频率",
                            peak)
                return max(self.min_interval, iv)
            mult = (_safe_config_float(ad.get("peak_multiplier", 1.0), 1.0,
                                       "adaptive.peak_multiplier")
                    if in_peak else
                    _safe_config_float(ad.get("offpeak_multiplier", 1.6), 1.6,
                                       "adaptive.offpeak_multiplier"))
            rush_hours = _safe_config_float(ad.get("rush_within_hours", 24), 24,
                                            "adaptive.rush_within_hours")
            if rush_hours:
                try:
                    delta_h = (datetime.datetime.fromisoformat(soon)
                               - datetime.datetime.now()).total_seconds() / 3600.0
                    if 0 <= delta_h <= rush_hours:
                        mult = min(mult, _safe_config_float(
                            ad.get("rush_multiplier", 0.75), 0.75,
                            "adaptive.rush_multiplier"))
                except (ValueError, TypeError):
                    pass
            prio = _safe_priority(task)
            prio = min(max(prio, 1), 10)
            prio_factor = 1.15 - 0.03 * prio  # 优先级越高因子越小 => 轮询越勤
            iv = iv * mult * prio_factor
        return max(self.min_interval, iv)

    # ----------------------------- 通知与历史 -----------------------------

    def _notify(self, task, subject, body):
        channels = task.get("notify_channels") or ["email"]
        results = {}
        if "email" in channels:
            email_cfg = (self.config.get("notify") or {}).get("email")
            if email_cfg and email_cfg.get("enabled"):
                ok, msg = notify_mod.send_email(email_cfg, subject, body)
                results["email"] = (ok, msg)
                if not ok:
                    LOG.error("[通知失败] %s", msg)
        return results

    # ----------------------------- 单任务扫描 -----------------------------

    def _run_task(self, task):
        """执行一个任务的一轮扫描。返回 (退出循环标志, 是否发生可恢复异常)。"""
        if (task.get("name") or "") in getattr(self, "_deleted_names", ()):
            # 任务已被 GUI 删除：本轮不再执行（立即停），也不重建 state 条目
            return True, False
        name = task["name"]
        entry = self.state["tasks"].setdefault(name, {})
        entry["fail_streak"] = entry.get("fail_streak", 0)
        entry["last_poll"] = time.time()
        # last_poll 属每轮必写的例行字段：置脏标合并写，避免高频轮询下
        # 每个任务每轮都做一次全量序列化+文件锁+原子替换（IO 与锁争用）。
        # 后续任何业务 _save_state 会顺带落盘；中断丢失的仅是展示时间，无正确性影响。
        self._mark_state_dirty()

        if self.task_status(task) not in ACTIVE_STATUSES:
            return False, False

        from_code = self.name2code.get(task["from"])
        to_code = self.name2code.get(task["to"])
        if not from_code or not to_code:
            self.set_task_status(task, "failed", "车站名称无法识别: %s -> %s" % (task["from"], task["to"]))
            return False, False

        dates, expired = future_dates(task)
        if not dates:
            self.set_task_status(task, "failed", "监控日期已全部过期，任务自动停止")
            return False, False

        trains = normalize_trains(task)
        seats_want_all = normalize_seat_types(task)
        seats_by_date = task.get("seats_by_date") or {}
        if not isinstance(seats_by_date, dict):
            # R3：与 trains/seat_types/dates 的 Task 68/93 消毒口径对齐。
            # 手改成 list/str 时旧代码在下方 seats_by_date.get(date) 抛
            # AttributeError 穿出本轮、被结算层当「内部异常」退避且每轮
            # 原样重演，任务永不恢复；记警告后按无按日席别处理。
            LOG.warning("[配置] 任务「%s」的 seats_by_date 形状非法 %r，"
                        "已按无按日席别处理", name, seats_by_date)
            seats_by_date = {}
        auto_order = bool(task.get("auto_order", True))
        stop_after = bool(task.get("stop_after_order", True))

        # 停止感知：run() 退出后线程池里的在途 _run_task 仍会跑完，
        # 不查 stop_event 就会出现「点了停止，日志还在刷」的假象。
        stop = getattr(self, "_stop_event", None)

        hit_any = False
        for date in dates:
            if stop is not None and stop.is_set():
                return True, False
            # 按日独立席别：seats_by_date 里有的日期用当天的列表；没有的用全局 seat_types
            seats_want = (seats_by_date[date] if date in seats_by_date
                          and isinstance(seats_by_date.get(date), list)
                          else seats_want_all)
            if date in seats_by_date and not seats_want:
                # 该日未勾选任何席别：跳过（不查询不下单）
                continue
            try:
                rows = self._query_with_retry(from_code, to_code, date,
                                              task.get("purpose_code") or "ADULT")
            except Exception as e:
                self._note_failure(task, "查询异常(%s): %s" % (date, e))
                return True, True  # 网络类异常：本任务退避，实现自动恢复
            for row in rows:
                info = ticket.parse_row(row, self.code2name, date)
                train_code = info["train_code"]
                if trains and train_code not in trains:
                    continue
                avail = info["available_seats"]
                if not avail:
                    continue
                # 每趟车各自的席别候选（唯一口径 ticket.seat_candidates_for）：
                # 「车次=席别」专属规则 ∩ 当日勾选集，交集空=该车跳过（不回退
                # 全局）；无规则的车 = 首选在前 + 勾选顺序；两者皆空 = 不限席别。
                # 候选永远与该车实际有票求交。
                cand = ticket.seat_candidates_for(
                    train_code, seats_want, task.get("seat_priority") or [])
                hit_seats = [s for s in cand if s in avail]
                if not hit_seats:
                    continue
                for seat_name in hit_seats:
                    if stop is not None and stop.is_set():
                        return True, False
                    hit_any = True
                    LOG.info("[有票] 任务「%s」%s %s %s->%s %s 有余票(码%s)",
                             name, date, train_code, info["from_name"], info["to_name"],
                             seat_name, avail.get(seat_name))
                    # 先不查乘车人，直接用任务配置的乘车人组合做冷却/连击归因键
                    p_names = sorted(task.get("passenger_names") or []) or ["(账号默认)"]
                    key = dedup_key(task, date, train_code, seat_name,
                                    task.get("passenger_names") or [])
                    if not auto_order:
                        # 未开启自动下单：只报警不下单，供人工在 App/网页快速购买
                        # （防重已下线：同一趟车每次轮询命中余票都会再提醒一次）
                        subject = "[有票] {0} {1} {2}->{3} {4}".format(
                            train_code, date, info["from_name"], info["to_name"], seat_name)
                        body = (
                            "监控到余票（本任务未开启自动下单，请人工尽快购买）：\n\n"
                            "车次：{train}\n日期：{date}\n区间：{_from} -> {_to}\n"
                            "发车：{start}  到达：{arrive}\n席别：{seat}  余票：{num}\n\n"
                            "余票随时可能被抢走，请立即在 12306 App / 网页下单。\n"
                        ).format(train=train_code, date=date, _from=info["from_name"],
                                 _to=info["to_name"], start=info["start_time"],
                                 arrive=info["arrive_time"], seat=seat_name,
                                 num=avail.get(seat_name, ""))
                        try:
                            notify_results = self._notify(task, subject, body)
                        except Exception as e:
                            LOG.error("[通知异常] 发送通知时发生未捕获异常，已忽略：%s", e)
                            notify_results = {}
                        notify_txt = "; ".join("{0}:{1}".format(k, "成功" if nok else msg)
                                               for k, (nok, msg) in notify_results.items()) or "无通知渠道"
                        LOG.info("[有票] 任务「%s」%s 有余票，已通知：%s", name, seat_name, notify_txt)
                        appcommon.append_history(self.history_path, {
                            "time": self._now(), "task": name, "result": "hit_no_order",
                            "train": train_code, "date": date, "from": info["from_name"],
                            "to": info["to_name"], "seat": seat_name,
                            "passengers": p_names, "order_no": "",
                            "message": "余票命中（任务未开启自动下单）", "notify": notify_txt,
                        })
                        continue
                    # 系统忙冷却：避免对同一目标过于频繁地下单请求（防止 IP 被限）
                    retry_map = self.state.setdefault("retry", {})
                    due_at = retry_map.get(key, 0)
                    if due_at and time.time() < due_at:
                        LOG.info("[冷却] 任务「%s」上次下单未成需等待（系统忙/改判席别此刻不可售），%d 秒后自动重试",
                                 name, int(due_at - time.time()))
                        continue
                    if due_at:
                        # 冷却到期。系统忙/改判类冷却直接恢复下单；「未支付复查」
                        # 冷却（retry_reason[key]=="unpaid"）到期必须先回读官方
                        # 订单再决定——盲提会钻进 12306 未完成订单挡单的延迟窗口
                        # （2026-10-25 D290 实跑：600s 冷却间隙连出两个未支付订单）。
                        reason_map = self.state.setdefault("retry_reason", {})
                        reason = reason_map.pop(key, None)
                        if reason == "unpaid":
                            try:
                                ucls, uono, uraw, _ur = order_mod.classify_with_time(
                                    date, train_code, task.get("passenger_names") or [],
                                    not_before_ts=0,
                                    session=self._classify_session())
                            except Exception as _ue:
                                ucls, uono, uraw = "error", "", str(_ue)[:80]
                            if ucls == "paid":
                                retry_map.pop(key, None)
                                if stop_after:
                                    self.set_task_status(task, "success",
                                        "复查确认已支付，订单 %s" % (uono or "未知"))
                                    return True, False
                                if self.task_status(task) == "retrying":
                                    self.set_task_status(task, "monitoring",
                                        "复查确认已支付（订单 %s），继续监控其它日期" % (uono or "未知"))
                                LOG.info("[防重复查] 任务「%s」%s 冷却到期，官方确认已支付，不再下单", name, date)
                                continue
                            if ucls not in ("none", "cancelled"):
                                # unpaid（旧单仍在）/ blocked（他行程挡路）续满冷却；
                                # unknown/error 是查询没成，短冷却后再查，均不下单
                                wait = UNPAID_RECHECK_SECONDS if ucls in ("unpaid", "blocked") else 60
                                retry_map[key] = time.time() + wait
                                reason_map[key] = "unpaid"
                                self._save_state()
                                msg = ("待支付:复查仍有未支付订单，%d秒后再复查，请尽快支付" % wait
                                       if ucls != "error" else "复查官方订单失败，%d秒后重试" % wait)
                                self.set_task_status(task, "retrying", msg)
                                LOG.info("[防重复查] 任务「%s」%s 冷却到期，官方回读=%s，%d秒后再查（不下单）",
                                         name, date, ucls, wait)
                                continue
                            LOG.info("[防重复查] 任务「%s」%s 冷却到期，官方确认无未支付订单（%s），恢复下单尝试",
                                     name, date, ucls)
                            # none / cancelled：防线解除，落到下方正常提交
                        retry_map.pop(key, None)
                        if self.task_status(task) == "retrying":
                            self.set_task_status(task, "monitoring", "冷却结束，恢复下单尝试")
                    # 暂停再检：轮询/冷却期间用户可能刚点暂停。开跑下单前
                    # 必须复查任务状态——否则在途轮次仍会提交下单（问题二）
                    if self.task_status(task) not in ACTIVE_STATUSES:
                        return False, False
                    # 自动下单（记录本次发起时刻，供提交后结果未知/防重复时做时间戳归因）
                    attempt_ts = time.time()
                    result_msg, extra = self._order_once(task, info, date, seat_name)
                    if result_msg == "ok":
                        retry_map.pop(key, None)
                        (self.state.get("retry_reason") or {}).pop(key, None)
                        self.state.setdefault("dup_streak", {}).pop(key, None)
                        self._save_state()
                        self._record_success(task, info, date, seat_name, extra)
                        # 下单已真实提交：无论 stop_after_order 都不能继续监控，
                        # 否则下一轮会再次提交同一行程（2026-10-31 实测：订单
                        # EC72599319 已生成后任务仍监控，连续触发 12306
                        #「您还有未处理的订单」并尝试 D114）。
                        self.set_task_status(task, "success",
                            "已成功下单 %s %s %s %s" % (date, train_code, seat_name,
                            extra.get("passengers") if extra else ""))
                        return True, False  # 本轮不再继续（避免同轮重复下单）
                    elif result_msg == "dup":
                        # 本地记录仅作线索:以 12306 官方接口的订单状态为准决策
                        cls, ono, raw, recent = order_mod.classify_with_time(
                            date, train_code, task.get("passenger_names") or [],
                            not_before_ts=attempt_ts,
                            session=self._classify_session())
                        okey = "%s|%s" % (date, train_code)
                        LOG.info("[防重核查] 任务「%s」%s %s 官方查询结果=%s %s",
                                 name, date, train_code, cls,
                                 ("订单号 %s,官方状态「%s」" % (_mask_order_no(ono), raw)) if ono else raw)
                        decision = {"unpaid": ("待支付:任务停止,请尽快支付" if stop_after else
                                               "待支付:本行程暂缓下单,%d秒后自动复查,请尽快支付"
                                               % UNPAID_RECHECK_SECONDS),
                                    "paid": "已支付:判定为已购得,任务停止",
                                    "cancelled": "已取消:清除本地防重记录,允许重新下单",
                                    "none": "官方无此订单:清除本地记录,允许重新下单",
                                    "blocked": "存在其它行程未支付订单挡路:请到 12306「未完成订单」支付或取消后恢复任务",
                                    "unknown": "官方状态不明确:保留本地记录,下轮再核",
                                    "error": "官方查询失败:保留本地记录,下轮再核"}[cls]
                        # P1 影子比对：新判定内核与现网 dup 决策对比（不改变现网行为）
                        # _legacy_* 是旧分类按内核 postconfirm 决策表的翻译（比对
                        # 的是「内核流水线对同一快照的结论」，不是引擎下游动作）：
                        # paid→SUCCESS、旧单 unpaid→BLOCK_UNPAID；旧口径 paid 错
                        # 写 block_paid（BLOCK_PAID 属下单前相，与 postconfirm
                        # 的 PAID→SUCCESS 不符）、旧单错写 halt_manual，都会
                        # 在影子报告里造出假分歧（2026-10-25 审）。
                        _legacy_dup = {"paid": "success",
                                       "unpaid": "success" if recent else "block_unpaid",
                                       "cancelled": "retry_safe", "none": "retry_safe",
                                       "blocked": "block_conflict",
                                       "unknown": "halt_manual", "error": "halt_manual"}[cls]
                        self._shadow_compare(date, train_code, p_names, attempt_ts,
                                             "dup", _legacy_dup,
                                             from_station=info["from_name"],
                                             to_station=info["to_name"])
                        appcommon.upsert_order(
                            self.orders_path, okey,
                            {"order_no": ono, "train": train_code, "date": date,
                             "from": info["from_name"], "to": info["to_name"],
                             "seat": seat_name, "passengers": p_names,
                             "official_status": raw, "classify": cls,
                             "decision": decision, "source": "engine"})
                        appcommon.append_history(self.history_path, {
                            "time": self._now(), "task": name, "result": "dup",
                            "train": train_code, "date": date, "from": info["from_name"],
                            "to": info["to_name"], "seat": seat_name,
                            "passengers": p_names, "order_no": ono,
                            "screenshot": (extra or {}).get("screenshot") or "",
                            "message": "官方核验:%s(%s)。决策:%s" % (raw or cls, cls, decision),
                            "notify": "未通知",
                        })
                        LOG.info("[防重决策] 任务「%s」%s", name, decision)
                        if cls not in ("none", "cancelled"):
                            # 官方能看到单（或查询失败）：连击态中断，下次从零计
                            self.state.setdefault("dup_streak", {}).pop(key, None)
                        if cls == "paid":
                            # 上行可能刚弹出 dup_streak：落盘保留该变更
                            self._save_state()
                            if stop_after:
                                self.set_task_status(task, "success",
                                                     "官方确认已支付,订单 %s" % (ono or "未知"))
                                return True, False
                            if self.task_status(task) == "retrying":
                                self.set_task_status(task, "monitoring",
                                    "官方确认已支付（订单 %s），继续监控其它日期" % (ono or "未知"))
                            return True, False  # 本轮不再继续（避免同轮重复下单）；任务保持 monitoring
                        if cls == "unpaid":
                            if recent:
                                # 下单时间落在本次提交窗口内 → 本次已提交成功
                                if bool(task.get("stop_after_order", True)):
                                    self.set_task_status(task, "success",
                                        "本次已提交订单（未支付），下单时间 %s——请尽快支付"
                                        % (recent.get("order_time") or "未知"))
                                    return True, False
                            else:
                                # 有该行程未支付订单但下单时间更早 → 更早遗留订单
                                if bool(task.get("stop_after_order", True)):
                                    self.set_task_status(task, "success",
                                        "账号存在该行程更早的未支付订单 %s——请核对后尽快支付"
                                        % (ono or "未知"))
                                    return True, False
                            # R3：stop_after_order=False 时比照 paid 分支收尾。
                            # 本行程已有未支付订单，同车次换席别再下单只会被
                            # 判 dup 白耗一轮提交（旧代码 continue 到下一席别
                            # 逐个重走完整浏览器下单）。结束本车次本轮处理
                            # （break 出席别循环），其它日期仍可继续。
                            # 2026-10-24 补：仅 break 挡不住下一轮轮询——单日
                            # 期任务 8 秒后即重走完整下单（D290 实跑）。本行程
                            # 各席别进入复查冷却，到期自动复查；其它日期不受影响。
                            retry_map = self.state.setdefault("retry", {})
                            reason_map = self.state.setdefault("retry_reason", {})
                            recheck_due = time.time() + UNPAID_RECHECK_SECONDS
                            for s in (cand or [seat_name]):
                                k = dedup_key(task, date, train_code, s,
                                              task.get("passenger_names") or [])
                                retry_map[k] = recheck_due
                                reason_map[k] = "unpaid"
                            self._save_state()
                            # 冷却期内任务列表应如实显示「暂缓下单、X 秒后复查」，
                            # 而不是旧文案（2026-10-25 审）。轮次起点检查点到期
                            # 后会把 retrying 恢复为 monitoring，与此配对。
                            self.set_task_status(task, "retrying",
                                "待支付:本行程暂缓下单,%d秒后自动复查,请尽快支付"
                                % UNPAID_RECHECK_SECONDS)
                            break
                        if cls in ("cancelled", "none"):
                            # 连击退避：官方反复说无单但网页端反复判 dup，说明存在
                            # 官方接口看不见的挡单（如「取消次数过多」当日封禁）。
                            # 连发 3 次后停止自动重试，防刷封禁/烧账号信用。
                            streaks = self.state.setdefault("dup_streak", {})
                            streak = streaks.get(key, 0) + 1
                            streaks[key] = streak
                            self._save_state()
                            if streak >= 3:
                                streaks.pop(key, None)
                                self._save_state()
                                _fail_msg = ("网页端连续 %d 次判重复下单但官方查无此单：疑似账号被限"
                                             "（如取消次数过多），请到 12306 核对后恢复任务" % streak)
                                self.set_task_status(task, "failed", _fail_msg)
                                LOG.error("[警告] 任务「%s」%s 连续 %d 次 dup 且官方无单，"
                                          "停止自动重试", name, date, streak)
                                # 其它终态（browser_dead/ambiguous）均有历史，dup 连击
                                # 终态旧口径只写状态不写历史，用户查历史看不到失败原因。
                                appcommon.append_history(self.history_path, {
                                    "time": self._now(), "task": name, "result": "failed",
                                    "train": train_code, "date": date, "from": info["from_name"],
                                    "to": info["to_name"], "seat": seat_name,
                                    "passengers": p_names, "order_no": ono,
                                    "screenshot": (extra or {}).get("screenshot") or "",
                                    "message": _fail_msg, "notify": "",
                                })
                                return True, False
                            continue
                        if cls == "blocked":
                            self.set_task_status(task, "failed", "%s——处理后恢复本任务" % raw)
                            return True, False
                        continue  # unknown/error:保留本地记录,下轮再核
                    else:
                        msg = (extra or {}).get("msg", "")
                        if (extra or {}).get("reason") == "ambiguous":
                            # 提交确认后结果未知：先回读官方订单接口做时间戳归因。
                            # 订单已生成且下单时间对得上=本次成功；确认无订单=安全重试；
                            # 其余（查不到/更早旧单/其它行程挡路）=保守停任务，防重复下单。
                            cls, ono, raw, recent = order_mod.classify_with_time(
                                date, train_code, task.get("passenger_names") or [],
                                not_before_ts=attempt_ts,
                                session=self._classify_session())
                            # P1 影子比对：新判定内核与现网 ambiguous 决策对比。
                            # 与 dup 期同口径：旧分类按 postconfirm 决策表翻译；
                            # 旧口径把 blocked 一并归入 halt_manual（else 兜底），
                            # 与内核的 BLOCKED→BLOCK_CONFLICT 错位，造假分歧。
                            if cls == "unpaid" and recent:
                                _legacy_amb = "success"
                            elif cls == "paid":
                                _legacy_amb = "success"
                            elif cls in ("none", "cancelled"):
                                _legacy_amb = "retry_safe"
                            elif cls == "unpaid":
                                _legacy_amb = "block_unpaid"
                            elif cls == "blocked":
                                _legacy_amb = "block_conflict"
                            else:
                                _legacy_amb = "halt_manual"
                            self._shadow_compare(date, train_code, p_names,
                                                 attempt_ts, "ambiguous",
                                                 _legacy_amb,
                                                 from_station=info["from_name"],
                                                 to_station=info["to_name"])
                            if cls == "unpaid" and recent:
                                self._record_success(
                                    task, info, date, seat_name,
                                    {"passengers": "、".join(p_names), "order_no": ono})
                                LOG.info("[结果回读] 任务「%s」%s 官方已生成订单 %s（下单时间 %s），判定本次成功",
                                         name, date, _mask_order_no(ono), recent.get("order_time") or "未知")
                                if stop_after:
                                    self.set_task_status(
                                        task, "success",
                                        "本次已提交订单（未支付），下单时间 %s" % (
                                            recent.get("order_time") or "未知"))
                                    return True, False
                                if self.task_status(task) == "retrying":
                                    self.set_task_status(task, "monitoring", "下单成功，恢复正常监控")
                                return True, False  # 本轮不再继续（避免同轮重复下单）
                            if cls in ("none", "cancelled"):
                                LOG.info("[结果回读] 任务「%s」%s 官方确认无此订单（%s），安全重试",
                                         name, date, cls)
                                continue
                            if cls == "paid":
                                # 用户已在别处付款：已购得，不是待核对。旧口径落
                                # ambiguous 停任务，用户可能误以为没买到而重下
                                # （2026-10-25 审）。不发成功通知：通知文案是
                                # 「未支付请尽快支付」，对已支付单是错误信息；
                                # 状态与历史已足够说明结论（与 dup paid 分支同口径）。
                                LOG.info("[结果回读] 任务「%s」%s 官方确认已支付 %s，判定已购得",
                                         name, date, _mask_order_no(ono))
                                appcommon.append_history(self.history_path, {
                                    "time": self._now(), "task": name, "result": "success",
                                    "train": train_code, "date": date, "from": info["from_name"],
                                    "to": info["to_name"], "seat": seat_name,
                                    "passengers": p_names, "order_no": ono,
                                    "screenshot": (extra or {}).get("screenshot") or "",
                                    "message": "官方确认已支付，订单 %s" % (ono or "未知"),
                                    "notify": "",
                                })
                                if stop_after:
                                    self.set_task_status(task, "success",
                                                         "官方确认已支付,订单 %s" % (ono or "未知"))
                                    return True, False
                                if self.task_status(task) == "retrying":
                                    self.set_task_status(task, "monitoring",
                                        "官方确认已支付（订单 %s），继续监控其它日期" % (ono or "未知"))
                                return True, False
                            # unpaid 但时间对不上 / blocked / error / unknown：保守停。
                            # B2：落独立终态「待核对」（ambiguous），不再记 failed——
                            # 订单可能已生成待付款，误报失败会诱导用户重复下单。
                            self.set_task_status(task, "ambiguous",
                                "订单提交后结果未知待核对——请先到 12306「未支付订单」核对："
                                "有单就支付/取消，确认无单后再恢复本任务（勿重复下单）")
                            LOG.error("[警告] 任务「%s」%s %s 提交后结果未知，已停止自动重试",
                                      name, date, train_code)
                            appcommon.append_history(self.history_path, {
                                "time": self._now(), "task": name, "result": "ambiguous",
                                "train": train_code, "date": date, "from": info["from_name"],
                                "to": info["to_name"], "seat": seat_name,
                                "passengers": p_names, "order_no": ono,
                                "screenshot": (extra or {}).get("screenshot") or "",
                                "message": msg, "notify": "",
                            })
                            return True, False
                        if (extra or {}).get("reason") == "seat_unavailable":
                            # 确认页可售席别由 12306 服务端下发（普速车常常没有「无座」）：
                            # 本席别本次跳过。防重已下线，下一轮仍会重试（不再永久跳过）
                            appcommon.append_history(self.history_path, {
                                "time": self._now(), "task": name, "result": "seat_unavailable",
                                "train": train_code, "date": date, "from": info["from_name"],
                                "to": info["to_name"], "seat": seat_name,
                                "passengers": p_names, "order_no": "",
                                "message": msg, "notify": "",
                            })
                            that = (extra or {}).get("seat_options") or "未知"
                            entry["message"] = "席别不可选：%s %s（服务端只下发 %s）" % (
                                train_code, seat_name, that)
                            LOG.warning("[跳过] 任务「%s」%s %s %s 在网页端下单页不可选"
                                        "（服务端只下发：%s），已加入跳过名单；"
                                        "如需该席位请改勾其他席别或换车次",
                                        name, date, train_code, seat_name, that)
                            continue
                        if (extra or {}).get("reason") == "alias_no_stock":
                            # 勾选无座→同价改判硬座，但硬座此刻不可售：属车次状态问题，
                            # 冷确一段时间再试，别按普通失败每轮刷提交请求
                            try:
                                cooldown = max(5, int(self.config.get(
                                    "order_retry_cooldown_seconds", 7)))
                            except (TypeError, ValueError):
                                cooldown = 7
                            retry_map[key] = time.time() + cooldown
                            self._prune_retry_map(retry_map)
                            LOG.info("[等待] 任务「%s」%s %s 勾选 %s、改判 %s 此刻不可售，%d 秒后重试",
                                     name, date, train_code, seat_name,
                                     (extra or {}).get("alias_seat") or "?", cooldown)
                            continue
                        # 会话失效判据与 check_session_if_needed 同源：http 模式看
                        # order.py 的文案，browser 模式看 browser_order 的确认失效白名单
                        # （跳登录门户 / status=false）。否则「浏览器会话不可用」会落到
                        # 下面的兜底 continue —— 每趟车重试一次、永不 failed、停止也停不住。
                        if ("会话已失效" in msg or "未找到会话文件" in msg
                                or browser_order.session_failure_is_permanent(msg)):
                            hint = ("请点界面上的「重新登录」后恢复任务"
                                    if (self.config.get("order_mode") or "browser") == "browser"
                                    else "请重新运行 capture_session.py 登录后恢复任务")
                            # 文案带「登录会话失效」：check_session_if_needed 靠它做
                            # 会话恢复后的自动重启监控
                            self.set_task_status(task, "failed", "登录会话失效，" + hint)
                            LOG.error("[错误] 任务「%s」抢票失败：%s", name, msg)
                            return True, False
                        if (extra or {}).get("reason") == "browser_dead":
                            # 浏览器窗口/上下文异常关闭：结果不可知。绝不盲重试
                            # （重开窗口循环下单有重复下单风险），先回读官方订单
                            # 接口定生死（问题一）。
                            try:
                                cls, ono, raw, recent = order_mod.classify_with_time(
                                    date, train_code, task.get("passenger_names") or [],
                                    not_before_ts=attempt_ts,
                                    session=self._classify_session())
                            except Exception as _e:
                                cls, ono, raw, recent = "error", "", "", None
                                LOG.error("[窗口异常] 任务「%s」官方订单回读失败：%s", name, _e)
                            if cls == "unpaid" and recent:
                                # 窗口虽然死了，官方接口显示本次已生成未支付订单：
                                # 如实捞回来报成功，防用户以为没下成又去重复下单
                                self._record_success(
                                    task, info, date, seat_name,
                                    {"passengers": "、".join(p_names), "order_no": ono})
                                LOG.info("[窗口异常] 任务「%s」%s 浏览器窗口关闭，但官方已生成订单 %s，判定本次成功",
                                         name, date, _mask_order_no(ono))
                                if stop_after:
                                    self.set_task_status(
                                        task, "success",
                                        "本次已提交订单（未支付），下单时间 %s" % (
                                            recent.get("order_time") or "未知"))
                                    return True, False
                                if self.task_status(task) == "retrying":
                                    self.set_task_status(task, "monitoring", "下单成功，恢复正常监控")
                                return True, False
                            if cls in ("none", "cancelled"):
                                # 官方确认无本次订单：停止自动重试，交人工（可能
                                # 是浏览器崩溃导致的脏状态，人工重启最稳）
                                self.set_task_status(
                                    task, "failed",
                                    "浏览器窗口异常关闭，官方确认无此订单，已停止自动重试"
                                    "（如仍要抢票请恢复任务）")
                                appcommon.append_history(self.history_path, {
                                    "time": self._now(), "task": name,
                                    "result": "browser_dead",
                                    "train": train_code, "date": date,
                                    "from": info["from_name"], "to": info["to_name"],
                                    "seat": seat_name, "passengers": p_names,
                                    "order_no": ono,
                                    "message": "浏览器窗口异常关闭；官方回读=%s，已停止自动重试" % cls,
                                    "notify": "",
                                })
                                LOG.error("[窗口异常] 任务「%s」浏览器窗口关闭，官方回读=%s，停止自动重试",
                                          name, cls)
                                return True, False
                            if cls == "paid":
                                # 窗口虽死，官方确认已支付：与 ambiguous 分支同口径
                                # 判已购得，不发未支付口径的成功通知（2026-10-25 审）。
                                LOG.info("[窗口异常] 任务「%s」浏览器窗口关闭，但官方确认已支付 %s，判定已购得",
                                         name, _mask_order_no(ono))
                                appcommon.append_history(self.history_path, {
                                    "time": self._now(), "task": name, "result": "success",
                                    "train": train_code, "date": date, "from": info["from_name"],
                                    "to": info["to_name"], "seat": seat_name,
                                    "passengers": p_names, "order_no": ono,
                                    "screenshot": (extra or {}).get("screenshot") or "",
                                    "message": "官方确认已支付，订单 %s" % (ono or "未知"),
                                    "notify": "",
                                })
                                if stop_after:
                                    self.set_task_status(task, "success",
                                                         "官方确认已支付,订单 %s" % (ono or "未知"))
                                    return True, False
                                if self.task_status(task) == "retrying":
                                    self.set_task_status(task, "monitoring",
                                        "官方确认已支付（订单 %s），继续监控其它日期" % (ono or "未知"))
                                return True, False
                            # unpaid 但时间对不上 / blocked / unknown / error：保守停
                            self.set_task_status(
                                task, "failed",
                                "浏览器窗口异常关闭，官方订单状态无法确认——"
                                "请先到 12306「未支付订单」核对后再恢复任务")
                            appcommon.append_history(self.history_path, {
                                "time": self._now(), "task": name,
                                "result": "browser_dead",
                                "train": train_code, "date": date,
                                "from": info["from_name"], "to": info["to_name"],
                                "seat": seat_name, "passengers": p_names,
                                "order_no": ono,
                                "message": "浏览器窗口异常关闭；官方回读=%s，无法确认" % cls,
                                "notify": "",
                            })
                            LOG.error("[窗口异常] 任务「%s」浏览器窗口关闭，官方回读=%s，停止自动重试",
                                      name, cls)
                            return True, False
                        if (extra or {}).get("reason") == "user_stopped":
                            # 用户点了暂停/停止，下单链在浏览器侧已中止：
                            # 这是用户主动意图，不算失败——不记账、不通知、不重试，
                            # 本轮直接收尾（问题二：旧行为会当普通失败每轮重试下单）
                            LOG.info("[停止] 任务「%s」%s %s 下单已被用户停止：%s",
                                     name, date, train_code, msg)
                            return False, False
                        if order_mod.is_busy_error(msg):
                            # 系统忙：进入"等待重试"状态 + 冷却退避，避免刷请求与刷日志
                            try:
                                cooldown = max(3, int(self.config.get("order_retry_cooldown_seconds", 7)))
                            except (TypeError, ValueError):
                                cooldown = 7
                            retry_map[key] = time.time() + cooldown
                            entry["busy_count"] = entry.get("busy_count", 0) + 1
                            self._prune_retry_map(retry_map)
                            self.set_task_status(
                                task, "retrying",
                                "下单遇系统忙（累计 %d 次），%d 秒后自动重试"
                                % (entry["busy_count"], cooldown))
                            continue
                        # 兜底：能走到这里的都是"下轮继续"的临时失败（无票/排队/
                        # 下单页状态变化）。文案不能复用会话失效分支的「抢票失败」
                        # 前缀——用户会以为任务已经终止，其实它每轮都在重试。
                        LOG.warning("[重试] 任务「%s」本轮未成功：%s", name, msg)
                        appcommon.append_history(self.history_path, {
                            "time": self._now(), "task": name, "result": "failed",
                            "train": train_code, "date": date, "from": info["from_name"],
                            "to": info["to_name"], "seat": seat_name,
                            "passengers": p_names, "order_no": "",
                            "screenshot": (extra or {}).get("screenshot") or "",
                            "message": msg, "notify": "",
                        })
                        continue  # 临时性失败（无票/排队失败），下轮继续

        # 本轮扫完：正常则清零失败计数
        if not hit_any:
            entry["fail_streak"] = 0
            entry["message"] = "上次查询 {0}：无余票".format(time.strftime("%H:%M:%S"))
            # 与开头 last_poll 同理：例行字段脏标合并写；真正落盘由主循环
            # 冲刷兜底（业务分支里的 status 变更仍走立即 _save_state）
            self._mark_state_dirty()
        return False, False

    def _order_once(self, task, info, date, seat_name):
        """调用 order_ticket，把返回统一成 (结果标识, extra)。"""
        try:
            ev = getattr(self, "_stop_event", None)
            task_name = task.get("name") or ""

            def _should_stop():
                # 传可调用对象：Event 本身不可调用（曾把 Event 直接当回调，
                # 下单链启动即 TypeError: 'Event' object is not callable）
                if ev is not None and ev.is_set():
                    return True
                # R1-13：任务在下单途中被删除（墓碑）也视为应停——否则
                # 删除拦不住一张正在提交的订单，与删除意图完全相反。
                if task_name in (getattr(self, "_deleted_names", None) or ()):
                    return True
                # 2026-10-25 审：暂停也要中断在途下单——HOLD 等锁定页可达
                # 数分钟，旧口径只查 stop_event 与墓碑，暂停期间下单仍走完
                # 并记成功历史，与「暂停即不买」相违。注意 task_status 对
                # state 里没有的任务默认返回 paused，故这里直接读 state，
                # 缺条目按「在途」（不停）处理，不误伤未建条目的任务。
                # 后续 ambiguous 分支的状态写入会被 paused 防覆盖守卫拦下
                # （任务保持 paused），历史记录仍会落盘留证。
                cur = self.state.get("tasks", {}).get(task_name, {}).get("status")
                return cur is not None and cur not in ACTIVE_STATUSES

            ok, msg, extra = order_mod.order_ticket(
                self.config, task, info, seat_name,
                should_stop=_should_stop)
        except Exception as e:
            return "fail", {"msg": "下单异常: {0}".format(e)}
        if ok:
            return "ok", extra or {}
        if extra and extra.get("reason") == "dup":
            return "dup", extra
        # 保留下单层返回的机器可读信息（reason / seat_codes / seat_options / need_captcha…），
        # 否则这些线索在上层被丢掉，只剩一句人类文案，无法做分类处理
        packed = dict(extra) if isinstance(extra, dict) else {}
        packed["msg"] = msg
        return "fail", packed

    # ------------------------- P1 影子比对（判定内核验证期，只记不改） -------------------------
    def _shadow_compare(self, date, train_code, passenger_names,
                        not_before_ts, phase, legacy_decision,
                        from_station="", to_station=""):
        """新判定内核（core/verdict）与现网旧分支的结果比对（影子模式）。

        只写结构化日志（[影子比对]），不改任何现有决策路径——验证期内系统
        行为与现状完全一致。结论一致率由 tools/shadow_report.py 聚合，
        连续 7 天零分歧后（P3）才切换为真决策。
        """
        try:
            from adapters.railway.snapshot import SnapshotProvider
            from core.domain.tripkey import TripKey
            from core.verdict import engine as vcore_engine
            from core.verdict import snapshot_view as vsv
            sess = self._classify_session()
            if sess is None:
                # browser 模式下 HTTP 会话可能不存在：旧口径直接
                # SnapshotProvider(None) 抛 TypeError，被宽泛 except
                # 吞成一行 warning，影子静默失效（2026-10-25 审）。
                # 先试浏览器存档会话，仍无则明说跳过，不记假分歧。
                try:
                    sess = order_mod.session_from_browser_state()
                except Exception:
                    sess = None
            if sess is None:
                LOG.error("[影子比对] %s %s %s 无可用会话，影子比对跳过",
                          phase, date, train_code)
                return None
            prov = SnapshotProvider(sess)
            orders = prov.fetch(date)
            trip = TripKey.from_task(date, train_code, passenger_names,
                                     from_station=from_station,
                                     to_station=to_station)
            v = vcore_engine.postconfirm(
                trip, orders, passenger_names, not_before_ts)
            agree = legacy_decision == v.decision.value
            # 窗口边沿 triage（建议清单④）：分歧时用现网宽窗重算，
            # 宽窗结论与现网一致才标边沿；重算失败则按真实分歧记，
            # 绝不因 triage 本身丢掉一次比对。
            window_edge = False
            if not agree:
                try:
                    window_edge = vcore_engine.is_window_edge_divergence(
                        v, trip, orders, passenger_names, not_before_ts,
                        legacy_decision)
                except Exception:
                    window_edge = False
            edge_mark = " 窗口边沿" if window_edge else ""
            LOG.info("[影子比对] %s %s %s 旧=%s 新=%s 一致=%s%s 快照=%s",
                     phase, date, train_code, legacy_decision,
                     v.decision.value, agree, edge_mark, vsv.summarize(orders))
            if not agree:
                LOG.warning("[影子比对·分歧] %s %s %s 旧=%s 新=%s%s 新理由=%s",
                            phase, date, train_code, legacy_decision,
                            v.decision.value, edge_mark, v.reason)
            return v
        except Exception as e:  # noqa: BLE001 影子比对绝不影响现网决策
            LOG.warning("[影子比对] %s %s %s 异常(不阻断现网决策): %s",
                        phase, date, train_code, e)
            return None

    def _record_success(self, task, info, date, seat_name, extra):
        name = task["name"]
        if (name or "") in getattr(self, "_deleted_names", ()):
            # R1-13：任务在下单途中被删除。订单可能已经在 12306 生成
            # （删除无法撤销已提交的订单），但成功历史与成功通知不再
            # 补记——否则用户删完任务还会收到「购票成功」，与删除
            # 意图完全相反。
            LOG.warning("[删除] 任务「%s」已在下单途中被删除：订单可能已在 "
                        "12306 生成（无法撤销），跳过成功历史与通知记录",
                        name)
            return
        order_no = extra.get("order_no") or ""
        alias_seat = extra.get("alias_seat") or ""
        pay_evidence = extra.get("pay_evidence") or ""
        page_kind = extra.get("page_kind") or ""
        # 勾选无座→网页端同价按硬座出票：通知与历史里要如实写清楚
        seat_display = seat_name + ("（勾选 %s，网页端同价按 %s 出票）" % (
            extra.get("selected_seat") or seat_name, alias_seat) if alias_seat else "")
        subject = "[购票成功] {0} {1} 有余票且已提交订单".format(info["train_code"], date)
        body = (
            "已自动提交订单（未支付，请在 12306 30 分钟内完成支付）：\n\n"
            "车次：{train}\n日期：{date}\n区间：{_from} -> {_to}\n"
            "发车：{start}  到达：{arrive}\n席别/座位类型：{seat}\n（座位号以出票后为准）\n"
            "乘车人：{passengers}\n"
        ).format(train=info["train_code"], date=date, _from=info["from_name"],
                 _to=info["to_name"], start=info["start_time"],
                 arrive=info["arrive_time"], seat=seat_display,
                 passengers=extra.get("passengers", ""))
        if order_no:
            body += "订单号：{0}\n".format(order_no)
        if pay_evidence:
            body += "付款页证据：{0}\n".format(pay_evidence)
        body += "\n（本条由监控系统自动发送）"
        try:
            notify_results = self._notify(task, subject, body)
        except Exception as e:
            LOG.error("[通知异常] 发送通知时发生未捕获异常，已忽略：%s", e)
            notify_results = {}
        notify_txt = "; ".join("{0}:{1}".format(k, "成功" if ok else msg)
                               for k, (ok, msg) in notify_results.items()) or "无通知渠道"
        appcommon.append_history(self.history_path, {
            "time": self._now(), "task": name, "result": "success",
            "train": info["train_code"], "date": date, "from": info["from_name"],
            "to": info["to_name"], "seat": seat_name,
            "passengers": (extra.get("passengers") or "").split("、") if extra else [],
            "order_no": order_no,
            "pay_evidence": pay_evidence,
            "page_kind": page_kind,
            "screenshot": (extra.get("screenshot") or "") if extra else "",
            "message": "订单提交成功（未支付）" + ("，勾选 %s 同价按 %s 出票" % (
                extra.get("selected_seat") or seat_name, alias_seat) if alias_seat else ""),
            "notify": notify_txt,
        })
        LOG.info("[抢到] 任务「%s」已提交订单：%s %s %s 乘车人:%s 订单号:%s 付款页证据:%s",
                 name, date, info["train_code"], seat_display,
                 _mask_names((extra.get("passengers", "") or "").split("、")),
                 _mask_order_no(order_no) if order_no else "未知",
                 pay_evidence or "无")

    def _note_failure(self, task, message):
        name = task["name"]
        if (name or "") in getattr(self, "_deleted_names", ()):
            # 任务在本轮询中途被 GUI 删除：在途失败不再写回 state，
            # 不复活已清掉的条目（删任务后 state 无残留）
            return
        entry = self.state["tasks"].setdefault(name, {})
        entry["fail_streak"] = entry.get("fail_streak", 0) + 1
        entry["message"] = "{0}（连续失败 {1} 次，将自动退避重试）".format(message, entry["fail_streak"])
        self._save_state()
        LOG.warning("[错误] 任务「%s」%s", name, entry["message"])

    def _query_with_retry(self, from_code, to_code, date, purpose="ADULT",
                          tries=3, backoff=2.0):
        """查询余票，网络异常自动重试（指数退避），全部失败抛异常。"""
        last = None
        for i in range(tries):
            try:
                return ticket.query_tickets(from_code, to_code, date, purpose)
            except Exception as e:
                last = e
                if i < tries - 1:
                    wait = backoff * (i + 1)
                    LOG.warning("    [查询重试 %d/%d] %s，%ss 后重试", i + 1, tries - 1, e, wait)
                    time.sleep(wait)
        raise last

    @staticmethod
    def _now():
        return time.strftime("%Y-%m-%d %H:%M:%S")

    # ----------------------------- 会话体检 -----------------------------

    def _classify_session(self):
        """返回当前模式下供 classify_order_status / classify_with_time 复用的会话。

        browser 模式返回 None——classify 内部默认回退到 session_from_browser_state()
        读 .browser_state.json，与 browser_order 写盘的载体一致。
        http 模式显式 load_session(session_cookies.json)，修正旧代码中 classify
        无条件回退 .browser_state.json 导致的载体错配（http 下单写 session_cookies
        但分类读 .browser_state → 防重核查误判 error）。"""
        if (self.config.get("order_mode") or "browser") == "browser":
            return None
        try:
            return order_mod.load_session(
                appcommon.data_path(
                    self.config.get("session_cookies_file", "session_cookies.json")))
        except Exception:
            return None

    def check_session_if_needed(self):
        """定期检查登录会话；确认失效时把开启自动下单的监控中任务标记为失败。
        临时故障（网络异常/系统繁忙页/浏览器校验异常）只告警不杀任务，稍后自动重试。
        浏览器分支中，「校验异常」开头的校验结果视为临时故障，不标记任务失败。"""
        now = time.time()
        mark = getattr(self, "_last_session_check", 0)
        if now - mark < 1200:  # 20 分钟一次
            return
        self._last_session_check = now
        auto_tasks = [t for t in self.tasks if t.get("auto_order", True)
                      and self.task_status(t) in ACTIVE_STATUSES]
        browser_mode = (self.config.get("order_mode") or "browser") == "browser"
        if not auto_tasks and not browser_mode:
            # http 模式待命时不体检（该模式已弃用）；浏览器模式待命也要保活，
            # 登录失效才能被及时发现并弹窗提醒（api 会话看门狗同步在跑）。
            return
        if browser_mode:
            # 浏览器模式下会话由 .browser_profile 承载，必须用真实页面校验；
            # 继续验 session_cookies.json 只会得到已失效的旧结果。
            try:
                import browser_order
                if browser_order.busy():
                    # 登录窗口/下单正在跑：这一轮不抢锁，1 分钟后再体检
                    self._last_session_check = now - 1140
                    return
                ok, who = browser_order.check_session(timeout=6)
                # goto 超时等一律返回 (False, "校验异常: ...")，属 12306 偶发卡顿的
                # 瞬时故障，只走冷却重试；只有 browser_order 认定的"确认失效"
                # （跳登录门户 / 接口 status=false）才把任务标失败。
                permanent = (not ok) and browser_order.session_failure_is_permanent(who)
            except Exception as e:
                ok, who, permanent = False, "浏览器会话校验异常: %s" % str(e)[:100], False
        else:
            cookie_path = appcommon.data_path(
                self.config.get("session_cookies_file", "session_cookies.json"))
            try:
                s = order_mod.load_session(cookie_path)
                ok, who, permanent = order_mod.verify_session(s)
            except Exception as e:
                ok, who, permanent = False, str(e), False
        if ok:
            if not browser_mode:
                # 浏览器模式的会话在 profile 里，没有 cookie 需要回写
                try:
                    order_mod.save_session(s, cookie_path)  # 回写轮换后的 Cookie，延长有效期
                except Exception:
                    pass
            LOG.info("[会话] 登录状态正常：%s", who)
            # 会话恢复：自动把因会话失效而失败的任务重新拉起
            for t in self.tasks:
                st = self.state["tasks"].get(t["name"], {})
                if st.get("status") == "failed" and "登录会话失效" in st.get("message", ""):
                    self.set_task_status(t, "monitoring", "会话已恢复，自动重新监控")
        elif permanent:
            if not auto_tasks:
                # 没有活动任务就不标任务；界面弹窗（api 会话看门狗）负责提醒。
                # 正常待命不是故障，写「提示」而不是红色错误。
                LOG.info("[提示] 登录会话已失效：%s（当前无活动任务，等待重新登录）", who)
            else:
                LOG.error("[错误] 登录会话已失效：%s", who)
                LOG.error("[错误] 以下任务的抢票已停止：%s",
                          "、".join("「%s」" % t["name"] for t in auto_tasks))
                LOG.error("[错误] 请重新登录后再恢复任务")
                for t in auto_tasks:
                    self.set_task_status(t, "failed", "登录会话失效，请重新登录后恢复任务")
        else:
            # 临时故障：不标记失败，5 分钟后再校验，监控继续
            self._last_session_check = now - 900
            LOG.warning("[会话] 登录校验临时失败（非登录失效）：%s；监控继续，5 分钟后自动重试" % who)

    def _submit_session_check_if_needed(self, executor, state):
        """把到期的会话体检投递到独立线程，不让调度主循环等浏览器。

        会话体检每 20 分钟一次，但浏览器模式下 ``check_session`` 需要真实
        打开页面，网络慢时能阻塞数秒。主循环同时承担任务到期调度，不能在这
        段时间漏掉整点放票或其它任务的轮询。这里只负责去重/投递，实际检查
        仍复用 ``check_session_if_needed`` 的冷却、临时故障和永久失效语义。
        """
        future = state.get("future")
        if future is not None and not future.done():
            return future
        now = time.time()
        if now - getattr(self, "_last_session_check", 0) < 1200:
            return future
        future = executor.submit(self.check_session_if_needed)
        state["future"] = future
        return future

    # ----------------------------- 主循环 -----------------------------

    def _cleanup_old_snaps(self):
        """每天首次启动清理超过 30 天的下单截图/失败现场（2026-10-25 用户
        口径：一天开关几次软件只清一次）。闸门落 state.json 的
        snap_cleanup_last（跨重启持久）；范围：logs/order_*.png（下单关键页
        留证）与 logs/booking_fail_*.png/.json（预订按钮失败现场）。
        单个文件被占用/消失按跳过处理，下个周期再清。"""
        today = time.strftime("%Y-%m-%d")
        if (self.state or {}).get("snap_cleanup_last") == today:
            return
        self.state["snap_cleanup_last"] = today
        self._save_state()
        d = getattr(self, "log_dir", None) or appcommon.logs_dir(
            HERE, getattr(self, "config", None))
        try:
            names = os.listdir(d)
        except Exception:
            return
        cutoff = time.time() - 30 * 86400
        removed = 0
        for n in names:
            is_snap = n.startswith("order_") and n.endswith(".png")
            is_fail_scene = (n.startswith("booking_fail_")
                             and (n.endswith(".png") or n.endswith(".json")))
            if not (is_snap or is_fail_scene):
                continue
            try:
                if os.path.getmtime(os.path.join(d, n)) < cutoff:
                    os.remove(os.path.join(d, n))
                    removed += 1
            except Exception:
                pass
        LOG.info("[清理] 截图留存检查完成（30 天）：本次清除 %d 个过期文件", removed)

    def _cleanup_browser_profile(self):
        """每天首次启动清理专属浏览器的诊断垃圾（2026-10-25 专属浏览器优化）。

        BrowserMetrics（UMA 遥测，实测 81MB）与 Crashpad 崩溃报告（39MB）在
        自动化场景只增不减、与抢票无关；old_* 是崩溃后遗留的改名目录。
        只动诊断目录，不碰 Default/（cookies、Local Storage、会话数据）。
        浏览器正忙（登录/下单在跑）则本轮不清、也不写闸门，明天再试。"""
        today = time.strftime("%Y-%m-%d")
        if (self.state or {}).get("profile_cleanup_last") == today:
            return
        try:
            import browser_order
            if browser_order.busy():
                return
        except Exception:
            pass
        self.state["profile_cleanup_last"] = today
        self._save_state()
        prof = browser_order.PROFILE_DIR
        targets = [os.path.join(prof, "BrowserMetrics"),
                   os.path.join(prof, "Crashpad", "reports"),
                   os.path.join(prof, "Crashpad", "completed"),
                   os.path.join(prof, "Crashpad", "pending")]
        freed = 0
        for t in targets:
            if not os.path.isdir(t):
                continue
            for n in os.listdir(t):
                p = os.path.join(t, n)
                try:
                    if os.path.isfile(p):
                        freed += os.path.getsize(p)
                        os.remove(p)
                except Exception:
                    pass    # 文件被占用/已消失：跳过，下个周期再清
        try:
            for n in os.listdir(prof):
                if n.startswith("old_"):
                    shutil.rmtree(os.path.join(prof, n), ignore_errors=True)
        except Exception:
            pass
        LOG.info("[清理] 专属浏览器诊断文件：释放 %.1f MB", freed / 1048576)

    def run(self, stop_event=None):
        """主循环。stop_event: threading.Event，置位后本轮结束即优雅退出（GUI 内嵌用）。"""
        LOG.info("=" * 64)
        LOG.info("监控引擎启动")
        # 截图留存：每天第一次启动检查一次，清掉超 30 天的截图/失败现场
        self._cleanup_old_snaps()
        # 专属浏览器：每天首次启动清一次诊断垃圾（BrowserMetrics/Crashpad）
        self._cleanup_browser_profile()
        # 暴露给在途任务线程：_run_task 每轮查一次，停止后尽快收手
        self._stop_event = stop_event
        # 启动恢复:从 orders.json 载入未完成订单上下文,并逐一用官方接口复核
        try:
            op = self.orders_path
            odb = appcommon.load_orders(op)
            for okey, rec in (odb.get("orders") or {}).items():
                if rec.get("classify") != "unpaid":
                    continue
                LOG.info("[订单恢复] 待支付订单 %s %s %s(订单号 %s)——重新核验官方状态",
                         rec.get("train"), rec.get("date"), rec.get("seat"),
                         _mask_order_no(rec.get("order_no") or ""))
                cls, ono, raw = order_mod.classify_order_status(
                    rec.get("date"), rec.get("train"), rec.get("passengers"),
                    session=self._classify_session())
                rec.update({"classify": cls, "official_status": raw,
                            "order_no": ono or rec.get("order_no"),
                            "decision": "启动复核:%s" % cls})
                appcommon.upsert_order(op, okey, rec)
                LOG.info("[订单恢复] %s 官方状态=%s(%s)", okey, cls, raw)
                if cls == "cancelled":
                    # 防重已下线：取消订单无需再清本地记录（本来也没有），留日志备查
                    LOG.info("[订单恢复] %s 官方已取消，可重新抢票", okey)
        except Exception as e:
            LOG.warning("[订单恢复] 未完成订单上下文恢复失败(不影响监控): %s", e)
        active_tasks = [t for t in self.tasks
                        if self.task_status(t) in ACTIVE_STATUSES]
        for t in self.tasks:
            LOG.info("[运行] 任务「%s」%s %s", t["name"],
                     STATUS_LABELS.get(self.task_status(t), self.task_status(t)),
                     "启用（优先级 %s，间隔约 %.0fs）" % (t.get("priority", 5), self.task_interval(t))
                     if t in active_tasks else "")
        if not active_tasks:
            # 启动即暂停是产品设定；没有活动任务属于正常待命，不是故障。
            LOG.info("[提示] 没有处于「监控中/等待重试」状态的任务：引擎待命（请在界面选择要启动的任务）")
        LOG.info("基准间隔 %ss / 最小间隔 %ss / 日志目录 %s",
                 self.base_interval, self.min_interval, self.config.get("log_dir", "logs"))
        LOG.info("按 Ctrl+C 停止监控")
        next_due = {}
        for i, t in enumerate(self.tasks):
            if self.task_status(t) in ACTIVE_STATUSES:
                next_due[t["name"]] = time.time()  # 重启后立即恢复轮询

        # 任务并发执行：每个到期任务丢给线程池跑 _run_task，主循环只做调度与
        # 结果回收。这样单个任务在下单/网络退避期间,其它到期任务照常执行,
        # 不再串行排队。线程池 worker 数上限 MAX_TASK_WORKERS。
        # 调度键用任务名而非列表索引：_sync_config 热更新会重建 self.tasks
        # （替换对象），索引会错位，任务名在任务生命周期内稳定。
        # 并发正确性：不同任务写 state 的不同 entry / retry key 由 GIL 保证
        # dict 操作原子；同一 key 的并发下单（重复任务/交叉任务）被浏览器侧
        # exclusive 文件锁（browser_order）与 12306 服务端行程冲突挡路兜底，
        # order.py 归因会判 dup/blocked 并停止任务，不会真的下成两单。
        executor = ThreadPoolExecutor(
            max_workers=max(1, min(MAX_TASK_WORKERS, len(self.tasks))),
            thread_name_prefix="task-runner")
        # 会话体检单线程排队，避免重复开浏览器，也绝不阻塞调度主循环。
        session_executor = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="session-check")
        session_check_state = {}
        self._submit_session_check_if_needed(session_executor, session_check_state)
        inflight = {}   # 任务名 -> (Future, task)
        inflight_lock = threading.Lock()

        def _settle_done():
            """回收已完成的在途任务，把结果写入 next_due。返回 True 表示本次有回收。"""
            settled = False
            with inflight_lock:
                done = [(name, fut, task) for name, (fut, task) in inflight.items()
                        if fut.done()]
                for name, fut, task in done:
                    del inflight[name]
            for name, fut, task in done:
                settled = True
                try:
                    interval = self.task_interval(task)
                except Exception as e:
                    # 兜底：task_interval 已做形状校验，此处只防未知异常崩进程
                    LOG.error("[配置] 任务「%s」计算轮询间隔异常，"
                              "已用兜底间隔 %ss：%s",
                              task.get("name"), self.base_interval, e)
                    interval = self.base_interval
                try:
                    broke, recoverable = fut.result()
                except Exception as e:
                    LOG.error("[错误] 任务「%s」内部异常: %s", task["name"], e)
                    self._note_failure(task, "内部异常: {0}".format(e))
                    broke, recoverable = True, True
                if (task.get("name") or "") in getattr(self, "_deleted_names", ()):
                    # 任务在本轮询中途被 GUI 删除：在途结果不再写回 state，
                    # 不重建条目；丢弃本轮调度记录（删任务后 state 无残留）
                    next_due.pop(name, None)
                    continue
                entry = self.state["tasks"].setdefault(name, {})
                streak = entry.get("fail_streak", 0)
                if recoverable and streak:
                    # 连续失败退避：间隔按失败次数拉长（上限 5 分钟），实现自动恢复
                    backoff_iv = min(max(interval, interval * min(streak, 10) * 0.5), 300)
                    LOG.info("[运行] 任务「%s」连续失败 %s 次，下次轮询退避到 %.0fs 后",
                             name, streak, backoff_iv)
                    next_due[name] = time.time() + backoff_iv
                else:
                    next_due[name] = time.time() + interval
                if broke and self.task_status(task) not in ACTIVE_STATUSES:
                    next_due.pop(name, None)
            return settled

        try:
            while True:
                if stop_event is not None and stop_event.is_set():
                    break
                # 截图留存不只挂启动：引擎连续跑数周不重启时，首日的清理
                # 后过期截图会一直滞留（2026-10-25 审）。每轮顺带调一次，
                # 闸门（snap_cleanup_last == 今天）使非清理日直接返回，
                # 成本一次 state 查表。
                self._cleanup_old_snaps()
                self._sync_state()  # 同步外部（GUI）对状态文件的修改
                if self._sync_config() and getattr(self, "_tasks_changed", True):
                    # 任务集合实际变化（增/删/改内容）：按最新列表重建调度
                    # 表，避免旧索引错位。仅设置类变更时 _tasks_changed 为
                    # False，保留各任务原 next_due（含失败退避），不再让
                    # 全部活动任务无条件立即提前轮询一轮（R3）。
                    next_due = {t["name"]: time.time()
                                for t in self.tasks
                                if self.task_status(t) in ACTIVE_STATUSES}
                self._submit_session_check_if_needed(
                    session_executor, session_check_state)
                now = time.time()
                # 运行中新增/恢复的任务自动纳入调度
                for t in self.tasks:
                    if (t["name"] not in next_due
                            and self.task_status(t) in ACTIVE_STATUSES):
                        next_due[t["name"]] = now
                due = [(name, t) for name, t in
                       ((t["name"], t) for t in self.tasks)
                       if name in next_due
                       and self.task_status(t) in ACTIVE_STATUSES
                       and now >= next_due[name]]
                due.sort(key=lambda x: -_safe_priority(x[1]))
                for name, task in due:
                    if stop_event is not None and stop_event.is_set():
                        break
                    # 同一任务在途未完成时不重复投递（防并发同任务重复下单）
                    inflight_lock.acquire()
                    try:
                        if name in inflight:
                            continue
                    finally:
                        inflight_lock.release()
                    fut = executor.submit(self._run_task, task)
                    inflight_lock.acquire()
                    try:
                        inflight[name] = (fut, task)
                    finally:
                        inflight_lock.release()
                # 本轮回收已完成任务的结果；若在途仍有长任务（下单/退避），
                # _settle_done 只收已经 done 的，不阻塞主循环调度其它任务
                _settle_done()
                # 例行字段脏标统一落盘（见 _STATE_FLUSH_INTERVAL 注释）：放在
                # 本轮任务执行完之后,利用任务间的空档吞掉 2 秒节流窗口。
                self._flush_state_if_dirty()
                if stop_event is not None:
                    if stop_event.wait(1):
                        break
                else:
                    time.sleep(1)
        except KeyboardInterrupt:
            pass
        finally:
            # 停止时不再接收新任务；在途 worker 线程非 daemon，但主循环退出后
            # shutdown(wait=False) 立即返回（不等长下单），浏览器下单有独立
            # 文件锁，进程退出后锁自动释放，不会残留跨进程死锁。
            executor.shutdown(wait=False)
            session_executor.shutdown(wait=False)
        LOG.info("监控已停止。状态已保存到 %s", self.state_path)


def load_state_file(path):
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8-sig") as f:
                # 防重已下线：GUI/launcher 这条读路径也一并丢弃旧 dedup 节，
                # 否则它们在引擎未运行时写回会把死数据又带进文件。
                return _drop_dedup(json.load(f))
        except Exception:
            return {}
    return {}


def _task_status_map(state):
    """{任务名: (status, message)}：识别外部写入用的基线快照。"""
    tasks = state.get("tasks") if isinstance(state, dict) else None
    if not isinstance(tasks, dict):
        return {}
    return {n: (t.get("status"), t.get("message"))
            for n, t in tasks.items() if isinstance(t, dict)}


def _merge_state_for_save(disk_state, mem_state, tombstoned, status_seen=None):
    """Task 57 锁内合并：磁盘为底、内存覆盖、墓碑剔除。返回新 dict。

    背景：_save_state 旧代码在拿 file_lock 之前已从内存 deepcopy 出快照，
    写回时覆盖其它进程（launcher/gui）在竞态窗口内并发写入的变更 →
    丢任务/状态。改为锁内重读文件后按本规则合并再写回。

    - tasks：并发写方只增删任务条目 → 取并集；同一任务两边不一致时
      内存（引擎最新一轮的调度结果）获胜；tombstoned 中的名字一律剔除
      （内存已删，磁盘残留不得复活——Task 53 墓碑语义）。
    - retry/dup_streak：只有引擎写这两节 → 内存为准，不能用磁盘旧值复活。
    - dedup：功能已下线，本函数不再输出该节；磁盘上的旧数据随之自然消失。

    返回的是新 dict，但 tasks 条目值仍引用 mem/disk 的 live 对象——
    调用方必须 deepcopy 后再序列化（见 _save_state 的重试循环）。
    """
    disk_state = disk_state if isinstance(disk_state, dict) else {}
    mem_state = mem_state if isinstance(mem_state, dict) else {}
    tombstoned = tombstoned or ()
    disk_tasks = disk_state.get("tasks")
    if not isinstance(disk_tasks, dict):
        disk_tasks = {}
    mem_tasks = mem_state.get("tasks")
    if not isinstance(mem_tasks, dict):
        mem_tasks = {}
    merged_tasks = dict(disk_tasks)
    merged_tasks.update(mem_tasks)
    # 外部写入优先：磁盘 status/message 与「上次见到的基线」不同，说明有
    # 其它进程在引擎内存之外改过（GUI 暂停/取消、launcher 写入）。这两个
    # 字段保留磁盘值，其余字段仍按内存合并（2026-10-19 审查）。
    if status_seen:
        for name, disk_task in disk_tasks.items():
            if not isinstance(disk_task, dict):
                continue
            seen = status_seen.get(name)
            if seen is None or seen == (disk_task.get("status"),
                                        disk_task.get("message")):
                continue
            mem_task = merged_tasks.get(name)
            if not isinstance(mem_task, dict):
                continue
            fixed = dict(mem_task)
            fixed["status"] = disk_task.get("status", fixed.get("status"))
            fixed["message"] = disk_task.get("message", fixed.get("message"))
            merged_tasks[name] = fixed
    for name in tombstoned:
        merged_tasks.pop(name, None)
    mem_retry = mem_state.get("retry")
    mem_dup = mem_state.get("dup_streak")
    # 其余顶层字段（snap_cleanup_last / profile_cleanup_last / retry_reason 等）
    # 也要保留：旧实现只回这三个固定节，任何一次性闸门落盘后立刻被重载丢掉，
    # 导致 _cleanup_old_snaps 每轮都当天首次、日志刷屏。磁盘为底、内存覆盖；
    # 已下线的 dedup 永远不输出。
    out = {k: v for k, v in disk_state.items()
           if k not in ("tasks", "retry", "dup_streak", "dedup")}
    out.update({k: v for k, v in mem_state.items()
                if k not in ("tasks", "retry", "dup_streak", "dedup")})
    out.update({
        "retry": dict(mem_retry) if isinstance(mem_retry, dict) else {},
        # dup_streak 必须落盘：它是跨轮累加的「网页连续判 dup 而官方查无此单」
        # 计数，攒到 3 就判定账号被限流并停手。不落盘这个阈值永远攒不满，
        # 每次重启都清零，等于刹车片根本没装上。
        "dup_streak": dict(mem_dup) if isinstance(mem_dup, dict) else {},
        "tasks": merged_tasks,
    })
    return out


if __name__ == "__main__":
    eng = MonitorEngine()
    eng.run()
