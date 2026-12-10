"""权重下载测速上报：单样本时必须用真实跨度，避免固定 /0.5 的假峰值。"""

from __future__ import annotations

import unittest

from worker.inference.video_wan22 import _DownloadProgressTracker


class DownloadProgressTrackerTest(unittest.TestCase):
    def _tracker(self, *, total: int = 10 * 1024 * 1024) -> _DownloadProgressTracker:
        return _DownloadProgressTracker(filename="weights.safetensors", total_bytes=total)

    def test_single_very_fresh_sample_reports_zero(self) -> None:
        tracker = self._tracker()
        tracker._samples.append((10.0, 256 * 1024))
        payload = tracker._build_payload(10.1)
        self.assertEqual(payload["speed_bps"], 0.0)

    def test_single_sample_uses_real_span_not_fixed_half_second(self) -> None:
        tracker = self._tracker()
        tracker._samples.append((10.0, 300 * 1024))
        payload = tracker._build_payload(10.6)
        self.assertAlmostEqual(payload["speed_bps"], 300 * 1024 / 0.6, places=1)

    def test_single_sample_older_than_window_reports_zero(self) -> None:
        tracker = self._tracker()
        tracker._samples.append((10.0, 300 * 1024))
        payload = tracker._build_payload(14.0)
        self.assertEqual(payload["speed_bps"], 0.0)

    def test_two_samples_use_window_rate(self) -> None:
        tracker = self._tracker()
        tracker._samples.append((10.0, 100))
        tracker._samples.append((11.0, 200))
        payload = tracker._build_payload(11.0)
        self.assertAlmostEqual(payload["speed_bps"], 300.0, places=1)


if __name__ == "__main__":
    unittest.main()
