"""Integration checks for raw evidence retention and command semantics."""
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest

RUNNER = Path.home() / '.local/bin/mimo-check'


class RunnerIntegration(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='mimo-check-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.env = {**os.environ, 'MIMOCODE_CHECK_LOG_DIR': str(self.root / 'logs')}

    def invoke(self, *argv):
        return subprocess.run([str(RUNNER), *argv], cwd=self.root, env=self.env,
                              capture_output=True, timeout=15)

    def record(self):
        return json.loads(next((self.root / 'logs').glob('*.json')).read_text())

    def test_failing_check_runs_once_preserves_exit_and_complete_raw_output(self):
        program = self.root / 'pytest'
        program.write_text('#!/usr/bin/env python3\n'
                           'from pathlib import Path\n'
                           'p=Path("runs");p.write_text(p.read_text()+"x" if p.exists() else "x")\n'
                           'print("================ test session starts ================")\n'
                           'print("collected 100 items")\n'
                           'print("tests/test_many.py " + "."*10000)\n'
                           'print("FAILED tests/test_many.py::test_result - AssertionError: expected 42")\n'
                           'print("================ 1 failed, 99 passed in 1.24s ================")\n'
                           'raise SystemExit(7)\n')
        program.chmod(0o755)
        result = self.invoke('--', str(program))
        record = self.record()
        raw = Path(record['raw_log']).read_bytes()
        self.assertEqual(result.returncode, 7)
        self.assertEqual(record['exit_code'], 7)
        self.assertEqual((self.root / 'runs').read_text(), 'x')
        self.assertIn(b'expected 42', raw)
        self.assertIn(b'.' * 10000, raw)
        self.assertLess(len(result.stdout), len(raw))
        self.assertEqual(Path(record['raw_log']).stat().st_mode & 0o777, 0o600)

    def test_raw_mode_is_byte_exact(self):
        payload = b'1.234567890123456789\x00\xff\n'
        code = 'import sys;sys.stdout.buffer.write(' + repr(payload) + ')'
        result = self.invoke('--raw', '--', sys.executable, '-c', code)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, payload)
        self.assertEqual(Path(self.record()['raw_log']).read_bytes(), payload)

    def test_filter_failure_falls_back_to_raw_without_changing_command_exit(self):
        command = self.root / 'pytest'
        command.write_text('#!/bin/sh\nprintf "complete original failure evidence\\n"\nexit 4\n')
        command.chmod(0o755)
        broken_filter = self.root / 'broken-rtk'
        broken_filter.write_text('#!/bin/sh\nprintf "misleading compact output\\n"\nexit 9\n')
        broken_filter.chmod(0o755)
        code = ('from importlib.machinery import SourceFileLoader;from pathlib import Path;'
                f'm=SourceFileLoader("runner",{str(RUNNER)!r}).load_module();'
                f'm.RTK=Path({str(broken_filter)!r});'
                f'raise SystemExit(m.run([{str(command)!r}]))')
        result = subprocess.run([sys.executable, '-c', code], cwd=self.root,
                                env=self.env, capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 4)
        self.assertEqual(result.stdout, b'complete original failure evidence\n')
        self.assertEqual(self.record()['filter_status'], 'raw-fallback')

    def test_literal_arguments_never_become_shell_commands(self):
        literal = '$HOME; touch unexpected'
        result = self.invoke('--', sys.executable, '-c', 'import sys;print(sys.argv[1])', literal)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.decode().strip(), literal)
        self.assertFalse((self.root / 'unexpected').exists())

    def test_timeout_is_reported_as_failure(self):
        result = self.invoke('--timeout', '0.1', '--', sys.executable, '-c',
                             'import time;time.sleep(30)')
        self.assertEqual(result.returncode, 124)
        self.assertTrue(self.record()['timed_out'])

    def test_missing_program_is_not_a_success(self):
        result = self.invoke('--', str(self.root / 'absent-program'))
        self.assertEqual(result.returncode, 127)
        self.assertEqual(self.record()['exit_code'], 127)

    def test_rewrite_preserves_quoted_path_arguments(self):
        result = self.invoke('--rewrite', "pytest -q 'tests/test space.py'")
        self.assertEqual(shlex.split(result.stdout.decode()),
                         [str(RUNNER), '--', 'pytest', '-q', 'tests/test space.py'])

    def test_rewrite_covers_typecheck_lint_status_and_bun_test(self):
        for command in ['bun test', 'bun test --timeout 30000', 'tsc --noEmit',
                        'mypy src', 'ruff check .', 'ruff format --check .',
                        'git status', 'git log -5', 'uv run mypy src']:
            result = self.invoke('--rewrite', command)
            self.assertEqual(shlex.split(result.stdout.decode()),
                             [str(RUNNER), '--', *shlex.split(command)], command)

    def test_rewrite_keeps_structured_and_unsupported_forms(self):
        for command in ['git status --porcelain', 'git log --oneline -5', 'tsc -p .',
                        'bun test --watch', 'ruff check --output-format=json .']:
            result = self.invoke('--rewrite', command)
            self.assertEqual(result.stdout.decode().strip(), command, command)

    def test_bun_test_output_is_compacted_and_keeps_failure_evidence(self):
        program = self.root / 'bun'
        program.write_text(
            '#!/usr/bin/env python3\n'
            'print("bun test v1.3.14 (0d9b296a)")\n'
            'print()\n'
            'print("a.test.ts:")\n'
            'print("1 | import { expect, test } from \\"bun:test\\"")\n'
            'print("2 | test(\\"fails\\", () => { expect(1 + 1).toBe(3) })")\n'
            'print("error: expect(received).toBe(expected)")\n'
            'print()\n'
            'print("Expected: 3")\n'
            'print("Received: 2")\n'
            'print("      at <anonymous> (" + __file__ + ":2:31)")\n'
            'print("(fail) fails [0.24ms]")\n'
            'print()\n'
            'print(" 1 pass")\n'
            'print(" 1 fail")\n'
            'print(" 2 expect() calls")\n'
            'print("Ran 2 tests across 1 file. [52.00ms]")\n'
            'raise SystemExit(1)\n')
        program.chmod(0o755)
        result = self.invoke('--', str(program), 'test')
        record = self.record()
        out = result.stdout.decode()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(record['filter'], 'bun-test')
        self.assertEqual(record['filter_status'], 'filtered')
        self.assertIn('bun test: 1 pass, 1 fail, 2 expect() calls - Ran 2 tests across 1 file [52.00ms]', out)
        self.assertIn('1. [FAIL] fails (bun:2:31) [0.24ms]', out)
        self.assertIn('   error: expect(received).toBe(expected)', out)
        self.assertIn('   Expected: 3', out)
        self.assertNotIn('1 | import', out)
        self.assertIn(b'1 | import', Path(record['raw_log']).read_bytes())

    def test_bun_test_failure_diagnostics_survive_verbose_log_noise(self):
        sample = '\n'.join([
            'bun test v1.3.14 (0d9b296a)', '', 'v.test.ts:',
            *[f'noise line {i}' for i in range(20)],
            '4 |   expect(1).toBe(2)', '                ^',
            'error: expect(received).toBe(expected)', '', 'Expected: 2', 'Received: 1',
            '      at <anonymous> (/tmp/v.test.ts:4:13)', '(fail) noisy fail [0.42ms]', '',
            ' 0 pass', ' 1 fail', ' 1 expect() calls', 'Ran 1 test across 1 file. [19.00ms]',
        ]) + '\n'
        program = self.root / 'bun'
        program.write_text('#!/usr/bin/env python3\n'
                           f'print({sample!r}, end="")\n'
                           'raise SystemExit(1)\n')
        program.chmod(0o755)
        result = self.invoke('--', str(program), 'test')
        record = self.record()
        out = result.stdout.decode()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(record['filter_status'], 'filtered')
        self.assertIn('1. [FAIL] noisy fail (/tmp/v.test.ts:4:13) [0.42ms]', out)
        self.assertIn('   error: expect(received).toBe(expected)', out)
        self.assertIn('   Expected: 2', out)
        self.assertIn('   Received: 1', out)
        self.assertNotIn('noise line 0', out)

    def test_real_ruff_failure_keeps_its_diagnostic(self):
        ruff = shutil.which('ruff')
        if ruff is None:
            self.skipTest('ruff is not installed')
        file = self.root / 'bad.py'
        file.write_text('import os\n')
        result = self.invoke('--', ruff, 'check', str(file))
        self.assertEqual(result.returncode, 1)
        self.assertIn(b'F401', result.stdout)
        self.assertIn(b'bad.py', Path(self.record()['raw_log']).read_bytes())


if __name__ == '__main__':
    unittest.main()
