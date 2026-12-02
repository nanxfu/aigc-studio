"""Allocator selection stays import-free and respects explicit deployment settings."""
import unittest

from support import DaemonUnitTest
from worker.infra.cuda_allocator import configure_cuda_allocator


class CudaAllocatorTest(DaemonUnitTest):
    def test_native_linux_keeps_expandable_segments(self):
        env = {}
        self.assertEqual(configure_cuda_allocator(env, release="6.8.0-generic"), "expandable_segments:True")
        self.assertEqual(env["PYTORCH_CUDA_ALLOC_CONF"], "expandable_segments:True")

    def test_wsl_uses_native_allocator(self):
        for release in ["5.15.167.4-microsoft-standard-WSL2", "6.6.87.2-microsoft-standard"]:
            env = {}
            self.assertEqual(configure_cuda_allocator(env, release=release), "expandable_segments:False")

    def test_explicit_allocator_options_win_for_both_aliases(self):
        for name in ["PYTORCH_CUDA_ALLOC_CONF", "PYTORCH_ALLOC_CONF"]:
            env = {name: "backend:cudaMallocAsync"}
            self.assertEqual(configure_cuda_allocator(env, release="microsoft-standard-WSL2"), "backend:cudaMallocAsync")
            self.assertEqual(env, {name: "backend:cudaMallocAsync"})


if __name__ == "__main__":
    unittest.main()
