# -*- coding: utf-8 -*-
"""抢票轮询节拍的隔离回归测试（不访问 12306）。"""

import contextlib
import math
import os
import queue
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import grabber  # noqa: E402
from rpc import grab as grab_rpc  # noqa: E402
from rpc import settings as settings_rpc  # noqa: E402


class TestGrabPacing(unittest.TestCase):
    def test_normalize_poll_seconds(self):
        self.assertEqual(grabber.normalize_poll_seconds(None), 1.0)
        self.assertEqual(grabber.normalize_poll_seconds("0.2"), 1.0)
        self.assertEqual(grabber.normalize_poll_seconds("-5"), 1.0)
        self.assertEqual(grabber.normalize_poll_seconds("bad"), 1.0)
        self.assertTrue(math.isnan(float("nan")))
        self.assertEqual(grabber.normalize_poll_seconds(float("nan")), 1.0)
        self.assertEqual(grabber.normalize_poll_seconds(2.5), 2.5)
        self.assertEqual(grabber.normalize_poll_seconds(10), 10.0)
        self.assertEqual(grabber.normalize_poll_seconds(300), 60.0)

    def test_wait_is_measured_from_round_start(self):
        self.assertAlmostEqual(grabber.poll_wait_seconds(10.0, 1.0, 10.6), 0.4)
        self.assertEqual(grabber.poll_wait_seconds(10.0, 1.0, 11.2), 0.0)
        self.assertAlmostEqual(grabber.poll_wait_seconds(10.0, 3.0, 12.4), 0.6)

    def test_query_failures_back_off_without_slowing_normal_polls(self):
        self.assertEqual(grabber.query_failure_wait_seconds(1.0, 1), 1.0)
        self.assertEqual(grabber.query_failure_wait_seconds(1.0, 2), 2.0)
        self.assertEqual(grabber.query_failure_wait_seconds(1.0, 4), 8.0)
        self.assertEqual(grabber.query_failure_wait_seconds(1.0, 9), 30.0)

    def test_main_loop_catches_up_without_adding_query_latency(self):
        """每轮查询耗时 0.6s，poll=1s 时应等 0.4s，而不是再等完整 1s。"""
        clock = [0.0]
        lc = {
            "from": "北京", "to": "上海", "date": "2026-12-22",
            "trains": ["G101"], "seat_types": ["二等座"],
            "passenger_names": ["张三"], "poll_seconds": 1,
        }
        g = grabber.Grabber(lc, logq=queue.Queue())
        g._log = lambda *_args, **_kwargs: None
        g.stop_event = mock.Mock()
        g.stop_event.is_set.return_value = False
        waits = []

        def fake_wait(seconds):
            waits.append(seconds)
            return len(waits) >= 2

        def fake_query(*_args, **_kwargs):
            clock[0] += 0.6
            return []

        g.stop_event.wait.side_effect = fake_wait
        with contextlib.ExitStack() as stack:
            patch = stack.enter_context
            patch(mock.patch.object(grabber.time, "monotonic", side_effect=lambda: clock[0]))
            patch(mock.patch.object(grabber.appcommon, "read_config_or_empty", return_value={}))
            patch(mock.patch.object(grabber.ticket, "load_station_map",
                                    return_value=({"北京": "BJP", "上海": "SHH"},
                                                  {"BJP": "北京", "SHH": "上海"})))
            patch(mock.patch.object(grabber.browser_order, "busy", return_value=False))
            patch(mock.patch.object(grabber.browser_order, "check_session",
                                    return_value=(True, "测试账号")))
            patch(mock.patch.object(grabber.ticket, "query_tickets", side_effect=fake_query))
            g._run()

        self.assertEqual(len(waits), 2, "stop_event 应在下一轮等待时中断，不得额外空转")
        self.assertAlmostEqual(waits[0], 0.4, places=6)
        self.assertAlmostEqual(waits[1], 0.4, places=6)

    def test_rpc_persists_the_effective_poll_floor(self):
        saved = []
        with mock.patch.object(grabber, "load_grab_tasks", return_value=[{"id": "task-1"}]):
            with mock.patch.object(grabber, "save_grab_tasks", side_effect=saved.append):
                result = grab_rpc.rpc_save_grab_task({"id": "task-1", "poll_seconds": "0.1"})
        self.assertEqual(result, {"ok": True})
        self.assertEqual(saved[0][0]["poll_seconds"], 1.0)

    def test_settings_poll_range_is_one_to_sixty(self):
        self.assertEqual(settings_rpc.normalize_poll_interval_seconds(1), 1)
        self.assertEqual(settings_rpc.normalize_poll_interval_seconds(60), 60)
        for invalid in (0, 61, 300):
            with self.subTest(invalid=invalid):
                with self.assertRaisesRegex(ValueError, "1–60"):
                    settings_rpc.normalize_poll_interval_seconds(invalid)


if __name__ == "__main__":
    unittest.main()
