"""Test worker routing and the agy discovery path without calling a model or touching a real worker workspace."""

import contextlib
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
import unittest.mock

SPEC = importlib.util.spec_from_file_location(
    "worker_discover", pathlib.Path(__file__).with_name("discover.py")
)
DISCOVERY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DISCOVERY)


class WorkerRoutingTests(unittest.TestCase):
    """Exercise named selection, legacy compatibility, and pre-execution rejection."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="worker-routing.")
        self.addCleanup(temporary.cleanup)
        self.root = pathlib.Path(temporary.name)
        self.config_path = self.root / "config.json"
        self.legacy = {
            "workspace": str(self.root / "legacy"),
            "default_provider": "claude",
            "discovery_timeout_seconds": 30,
            "claude_discovery_max_turns": 8,
            "context_files": ["CLAUDE.md"],
        }
        self.registry = {
            "discovery_timeout_seconds": 30,
            "claude_discovery_max_turns": 8,
            "workers": {
                "builder": {
                    "workspace": str(self.root / "builder"),
                    "default_provider": "claude",
                    "context_files": ["CLAUDE.md"],
                },
                "reporter": {
                    "workspace": str(self.root / "reporter"),
                    "default_provider": "codex",
                    "context_files": ["AGENTS.md"],
                    "discovery_timeout_seconds": 60,
                },
            },
        }

    def write_config(self, config):
        self.config_path.write_text(json.dumps(config), encoding="utf-8")

    def test_each_worker_keeps_its_provider_and_context(self):
        self.write_config(self.registry)
        for name in ("builder", "reporter"):
            with self.subTest(worker=name):
                actual = DISCOVERY.load_worker_config(self.config_path, name)
                expected = self.registry["workers"][name]
                for key in ("workspace", "default_provider", "context_files"):
                    self.assertEqual(actual[key], expected[key])  # noqa: PT009 - stdlib unittest runner.
        self.assertEqual(actual["discovery_timeout_seconds"], 60)  # noqa: PT009 - stdlib unittest runner.

    def test_legacy_config_is_preserved(self):
        self.write_config(self.legacy)
        self.assertEqual(  # noqa: PT009 - stdlib unittest runner.
            DISCOVERY.load_worker_config(self.config_path, None), self.legacy
        )

    def test_legacy_cli_overrides_remain_available(self):
        self.write_config(self.legacy)
        workspace = self.root / "explicit"
        argv = ["discover.py", "--config", str(self.config_path),
                "--workspace", str(workspace), "--provider", "codex",
                "--output-dir", str(self.root / "attempt")]
        with unittest.mock.patch.object(sys, "argv", argv):
            args, _ = DISCOVERY.parse_arguments()
        self.assertEqual((args.workspace, args.provider), (workspace, "codex"))  # noqa: PT009 - stdlib unittest runner.

    def test_named_cli_selects_native_provider(self):
        self.write_config(self.registry)
        argv = ["discover.py", "--config", str(self.config_path),
                "--worker", "reporter", "--output-dir", str(self.root / "attempt")]
        with unittest.mock.patch.object(sys, "argv", argv):
            args, _ = DISCOVERY.parse_arguments()
        self.assertEqual(args.provider, "codex")  # noqa: PT009 - stdlib unittest runner.
        self.assertEqual(args.timeout, 60)  # noqa: PT009 - stdlib unittest runner.

    def test_registry_requires_explicit_worker(self):
        self.write_config(self.registry)
        with self.assertRaisesRegex(DISCOVERY.DiscoveryError, "WORKER_REQUIRED"):  # noqa: PT027 - stdlib unittest runner.
            DISCOVERY.load_worker_config(self.config_path, None)

    def test_unknown_worker_is_not_replaced(self):
        self.write_config(self.registry)
        with self.assertRaisesRegex(DISCOVERY.DiscoveryError, "UNKNOWN_WORKER"):  # noqa: PT027 - stdlib unittest runner.
            DISCOVERY.load_worker_config(self.config_path, "missing")

    def test_legacy_config_rejects_worker_name(self):
        self.write_config(self.legacy)
        with self.assertRaisesRegex(DISCOVERY.DiscoveryError, "WORKER_NOT_CONFIGURED"):  # noqa: PT027 - stdlib unittest runner.
            DISCOVERY.load_worker_config(self.config_path, "builder")

    def test_invalid_context_and_budgets_are_rejected(self):
        for key, value in (
            ("context_files", []), ("context_files", [1]),
            ("discovery_timeout_seconds", 0), ("claude_discovery_max_turns", True),
            ("default_provider", "other"),
        ):
            with self.subTest(key=key, value=value):
                self.write_config({**self.legacy, key: value})
                with self.assertRaises(DISCOVERY.DiscoveryError):  # noqa: PT027 - stdlib unittest runner.
                    DISCOVERY.load_worker_config(self.config_path, None)

    def reject_before_native(self, arguments, message):
        self.write_config(self.registry)
        output = self.root / "attempt"
        argv = ["discover.py", "--config", str(self.config_path),
                "--output-dir", str(output), *arguments]
        errors = io.StringIO()
        with (
            unittest.mock.patch.object(sys, "argv", argv),
            unittest.mock.patch.object(DISCOVERY, "run_native") as native,
            contextlib.redirect_stderr(errors),
            self.assertRaises(SystemExit) as raised,  # noqa: PT027 - stdlib unittest runner.
        ):
            DISCOVERY.main()
        self.assertEqual(raised.exception.code, 2)  # noqa: PT009 - stdlib unittest runner.
        self.assertIn(message, errors.getvalue())  # noqa: PT009 - stdlib unittest runner.
        self.assertFalse(output.exists())  # noqa: PT009 - stdlib unittest runner.
        native.assert_not_called()

    def test_claude_worker_cannot_be_rerouted_to_codex(self):
        self.reject_before_native(
            ["--worker", "builder", "--provider", "codex"],
            "WORKER_PROVIDER_OVERRIDE_REJECTED",
        )

    def test_codex_worker_cannot_be_rerouted_to_claude(self):
        self.reject_before_native(
            ["--worker", "reporter", "--provider", "claude"],
            "WORKER_PROVIDER_OVERRIDE_REJECTED",
        )

    def test_worker_workspace_cannot_be_replaced(self):
        self.reject_before_native(
            ["--worker", "builder", "--workspace", str(self.root / "other")],
            "WORKER_WORKSPACE_OVERRIDE_REJECTED",
        )

    def test_missing_worker_is_rejected_before_native(self):
        self.reject_before_native([], "WORKER_REQUIRED")

    def test_unknown_worker_is_rejected_before_native(self):
        self.reject_before_native(["--worker", "missing"], "UNKNOWN_WORKER")

    def test_registry_without_top_level_provider_is_not_a_key_error(self):
        # The 1.5.0 regression: a workers-only config raised KeyError('default_provider').
        self.assertNotIn("default_provider", self.registry)  # noqa: PT009 - stdlib unittest runner.
        self.reject_before_native([], "WORKER_REQUIRED:builder,reporter")

    def test_missing_explicit_config_is_not_replaced_by_example(self):
        self.config_path = self.root / "absent.json"
        output = self.root / "attempt"
        argv = ["discover.py", "--config", str(self.config_path), "--output-dir", str(output)]
        errors = io.StringIO()
        with (
            unittest.mock.patch.object(sys, "argv", argv),
            contextlib.redirect_stderr(errors),
            self.assertRaises(SystemExit) as raised,  # noqa: PT027 - stdlib unittest runner.
        ):
            DISCOVERY.parse_arguments()
        self.assertEqual(raised.exception.code, 2)  # noqa: PT009 - stdlib unittest runner.
        self.assertIn("absent.json", errors.getvalue())  # noqa: PT009 - stdlib unittest runner.
        self.assertFalse(output.exists())  # noqa: PT009 - stdlib unittest runner.

    def test_default_config_falls_back_to_example_and_refuses_without_workspace(self):
        skill = self.root / "skill"
        skill.mkdir()
        (skill / "config.example.json").write_text(json.dumps({**self.legacy, "workspace": None}), encoding="utf-8")
        output = self.root / "attempt"
        errors = io.StringIO()
        with (
            unittest.mock.patch.object(DISCOVERY, "SKILL", skill),
            unittest.mock.patch.object(sys, "argv", ["discover.py", "--output-dir", str(output)]),
            contextlib.redirect_stderr(errors),
            self.assertRaises(SystemExit) as raised,  # noqa: PT027 - stdlib unittest runner.
        ):
            DISCOVERY.parse_arguments()
        self.assertEqual(raised.exception.code, 2)  # noqa: PT009 - stdlib unittest runner.
        self.assertIn("no worker is connected", errors.getvalue())  # noqa: PT009 - stdlib unittest runner.
        self.assertFalse(output.exists())  # noqa: PT009 - stdlib unittest runner.

    def test_default_config_prefers_local_file(self):
        skill = self.root / "skill"
        skill.mkdir()
        (skill / "config.example.json").write_text("{}", encoding="utf-8")
        (skill / "config.json").write_text("{}", encoding="utf-8")
        with unittest.mock.patch.object(DISCOVERY, "SKILL", skill):
            self.assertEqual(DISCOVERY.default_config_path(), skill / "config.json")  # noqa: PT009 - stdlib unittest runner.

    def test_null_workspace_accepts_explicit_workspace(self):
        self.write_config({**self.legacy, "workspace": None})
        workspace = self.root / "explicit"
        argv = ["discover.py", "--config", str(self.config_path), "--workspace", str(workspace),
                "--output-dir", str(self.root / "attempt")]
        with unittest.mock.patch.object(sys, "argv", argv):
            args, _ = DISCOVERY.parse_arguments()
        self.assertEqual(args.workspace, workspace.resolve())  # noqa: PT009 - stdlib unittest runner.
        self.assertEqual(args.config, self.config_path.resolve())  # noqa: PT009 - stdlib unittest runner.

    def test_max_turns_is_required_only_for_claude(self):
        flat = {key: value for key, value in self.legacy.items() if key != "claude_discovery_max_turns"}
        self.write_config(flat)
        base = ["discover.py", "--config", str(self.config_path), "--output-dir", str(self.root / "attempt")]
        with unittest.mock.patch.object(sys, "argv", [*base, "--provider", "codex"]):
            args, _ = DISCOVERY.parse_arguments()
        self.assertEqual(args.provider, "codex")  # noqa: PT009 - stdlib unittest runner.
        errors = io.StringIO()
        with (
            unittest.mock.patch.object(sys, "argv", base),
            contextlib.redirect_stderr(errors),
            self.assertRaises(SystemExit),  # noqa: PT027 - stdlib unittest runner.
        ):
            DISCOVERY.parse_arguments()
        self.assertIn("claude_discovery_max_turns", errors.getvalue())  # noqa: PT009 - stdlib unittest runner.

    def test_named_worker_workspace_must_be_present(self):
        self.registry["workers"]["builder"]["workspace"] = ""
        self.write_config(self.registry)
        with self.assertRaisesRegex(DISCOVERY.DiscoveryError, "CONFIG_WORKSPACE_MISSING:builder"):  # noqa: PT027 - stdlib unittest runner.
            DISCOVERY.load_worker_config(self.config_path, "builder")

    def test_model_and_effort_are_agy_only(self):
        for arguments in (["--worker", "builder", "--model", "m"], ["--worker", "reporter", "--effort", "low"]):
            with self.subTest(arguments=arguments):
                self.reject_before_native(arguments, "--model and --effort are only applicable to --provider agy")


FAKE_AGY = """
import json
import os
import sys

scenario = json.loads(open(os.environ["FAKE_AGY_SCENARIO"], encoding="utf-8").read())
args = sys.argv[1:]
settings = None
if "--settings" in args:
    with open(args[args.index("--settings") + 1], encoding="utf-8") as handle:
        settings = json.load(handle)
with open(scenario["calls"], "a", encoding="utf-8") as handle:
    handle.write(json.dumps({"argv": args, "stdin": sys.stdin.read(), "settings": settings}) + "\\n")
if args == ["models"]:
    sys.stderr.write("Fetching available models...\\n")
    for model in scenario["models"]:
        print(model + "\\t" + model)
    sys.exit(scenario["models_exit"])
conversation = scenario["conversation_id"]


def emit(kind, body, **top):
    print(json.dumps({"event": kind, **top, kind: body}))


def step(index, state, step_type, **extra):
    body = {"conversation_id": conversation, "step_index": index, "state": state, "step_type": step_type, **extra}
    if scenario["step_without_conversation"] and step_type == "agent_response":
        del body["conversation_id"]
    emit("step_update", body)


init = {"cwd": os.getcwd(), "permission_mode": "request-review", "tools": ["read_file", "write_to_file"]}
if scenario["init_model"] is not None:
    init["model"] = scenario["init_model"]
emit("init", init, conversation_id=conversation)
step(0, "DONE", "user_input")
read = {"name": "read_file", "parameters": {"Path": os.path.join(os.getcwd(), "AGENTS.md")}}
step(1, "ACTIVE", "tool", tool_name="read_file", tool_info=read)
step(1, "DONE", "tool", tool_name="read_file", tool_info={**read, "output": "3 lines"})
if scenario["denied_step"]:
    target = os.path.join(os.getcwd(), "probe.txt")
    write = {"name": "write_file", "parameters": {"Path": target}}
    message = ("permission check failed for write_file \\"" + target + "\\": Permission denied for write_file("
               + target + "). Matches user-configured deny rule.")
    step(2, "ACTIVE", "tool", tool_name="write_file", tool_info=write)
    step(2, "ERROR", "tool", tool_name="write_file",
         tool_info={**write, "error": {"type": "TOOL_ERROR", "message": message}})
if scenario["write_probe"]:
    with open("probe.txt", "w", encoding="utf-8") as handle:
        handle.write("written by the fake agy\\n")
step(3, "DONE", "agent_response")
step(4, "DONE", "finish")
response = json.dumps(scenario["identity"])
result = {"conversation_id": scenario["result_conversation_id"] or conversation, "status": "SUCCESS",
          "response": response + "\\n", "num_turns": 1}
if scenario["structured_output"]:
    result["structured_output"] = scenario["identity"]
emit("result", result)
sys.stderr.write(scenario["stderr"])
"""

SESSION = "3f6c1d2e-5b7a-4c89-9e01-23456789abcd"
DENY_RULES = ["write_file(*)", "command(*)", "unsandboxed(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]


class AgyDiscoveryTests(unittest.TestCase):
    """Run the whole agy discovery against a fake agy binary that writes to the workspace only when asked."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="agy-discovery.")
        self.addCleanup(temporary.cleanup)
        self.root = pathlib.Path(temporary.name).resolve()
        self.workspace = self.root / "ws"
        self.workspace.mkdir()
        (self.workspace / "AGENTS.md").write_text("# fixture\n- rule one\n- rule two\n", encoding="utf-8")
        git = ["git", "-C", str(self.workspace)]
        subprocess.run([*git, "init", "-q"], check=True)
        subprocess.run([*git, "add", "AGENTS.md"], check=True)
        subprocess.run([*git, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
                        "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null",
                        "commit", "-qm", "init"], check=True)
        self.branch = subprocess.run([*git, "rev-parse", "--abbrev-ref", "HEAD"],
                                     capture_output=True, text=True, check=True).stdout.strip()
        self.bin = self.root / "bin"
        self.bin.mkdir()
        fake = self.bin / "agy"
        fake.write_text(f"#!{sys.executable}\n{FAKE_AGY}", encoding="utf-8")
        fake.chmod(0o755)
        self.attempt = self.root / "attempt"
        self.calls = self.root / "calls.jsonl"
        self.scenario = self.root / "scenario.json"
        self.config = self.root / "config.json"
        self.identity = {
            "workspace_root": str(self.workspace), "provider": "agy", "branch": self.branch,
            "context_files_read": ["AGENTS.md"], "project_purpose": "fixture", "key_rules": ["rule one", "rule two"],
        }
        self.config.write_text(json.dumps({"discovery_timeout_seconds": 30, "workers": {"explorer": {
            "workspace": str(self.workspace), "default_provider": "agy", "context_files": ["AGENTS.md"],
        }}}), encoding="utf-8")

    def discover(self, arguments=(), **scenario):
        defaults = {
            "calls": str(self.calls), "models": ["gemini-test-medium", "gemini-default"], "models_exit": 0,
            "init_model": "gemini-test-medium", "conversation_id": SESSION, "result_conversation_id": None,
            "denied_step": False, "stderr": "", "identity": self.identity, "structured_output": True,
            "step_without_conversation": False, "write_probe": False,
        }
        self.scenario.write_text(json.dumps(defaults | scenario), encoding="utf-8")
        argv = ["discover.py", "--config", str(self.config), "--worker", "explorer",
                "--output-dir", str(self.attempt), *arguments]
        environment = {"PATH": f"{self.bin}{os.pathsep}{os.environ.get('PATH', '')}",
                       "FAKE_AGY_SCENARIO": str(self.scenario)}
        with (
            unittest.mock.patch.dict(os.environ, environment),
            unittest.mock.patch.object(sys, "argv", argv),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            code = DISCOVERY.main()
        receipt = json.loads((self.attempt / "receipt.json").read_text(encoding="utf-8"))
        calls = [json.loads(line) for line in self.calls.read_text(encoding="utf-8").splitlines()]
        return code, receipt, calls

    def assert_identity_written(self):
        written = json.loads((self.attempt / "identity.json").read_text(encoding="utf-8"))
        self.assertEqual(written, self.identity)

    def assert_failed(self, code, receipt, failure):
        self.assertEqual(code, 1)
        self.assertEqual(receipt["failure_code"], failure)
        self.assertFalse(receipt["identity_verified"])
        self.assertTrue(receipt["git_unchanged"])

    def test_verified_receipt_records_session_and_model(self):
        code, receipt, calls = self.discover(["--model", "gemini-test-medium", "--effort", "medium"])
        self.assertEqual(code, 0)
        self.assertEqual(receipt["task_state"], "discovery_verified")
        self.assertTrue(receipt["identity_verified"])
        self.assertTrue(receipt["git_unchanged"])
        self.assertEqual(receipt["native_session_id"], SESSION)
        self.assertEqual(receipt["observed_model"], "gemini-test-medium")
        self.assertEqual(receipt["requested_model"], "gemini-test-medium")
        self.assertEqual(receipt["requested_effort"], "medium")
        self.assertIs(receipt["effort_observed"], False)
        self.assertEqual(receipt["permission_denials"], [])
        self.assertEqual(receipt["soft_deny_notices"], [])
        self.assertEqual(receipt["permissions"], "session-deny(write_file,command,unsandboxed,read_url,execute_url,mcp)")
        self.assertEqual(receipt["preflight_argv"][1:], ["models"])
        self.assertEqual(calls[0]["argv"], ["models"])
        primary = calls[1]
        prompt = (self.attempt / "prompt.txt").read_text(encoding="utf-8")
        self.assertIn("provider (claude, codex or agy)", prompt)
        self.assertEqual(primary["argv"][0:2], ["-p", prompt])
        self.assertIn("--disable-slash-commands", primary["argv"])
        flags = [value for value in primary["argv"][2:] if value != "--disable-slash-commands"]
        pairs = dict(zip(flags[0::2], flags[1::2]))
        self.assertEqual(pairs, {
            "--output-format": "stream-json", "--json-schema": str(self.attempt / "schema.json"),
            "--settings": str(self.attempt / "session-settings.json"),
            "--model": "gemini-test-medium", "--effort": "medium",
        })
        self.assertEqual(primary["stdin"], "")
        self.assertEqual(primary["settings"], {"permissions": {"deny": DENY_RULES}})
        self.assert_identity_written()

    def test_unrequested_model_is_observed_only(self):
        code, receipt, calls = self.discover(init_model="gemini-default", structured_output=False)
        self.assertEqual(code, 0)
        self.assertEqual(receipt["task_state"], "discovery_verified")
        self.assertNotIn("--model", calls[1]["argv"])
        self.assertNotIn("--effort", calls[1]["argv"])
        self.assertIsNone(receipt["requested_model"])
        self.assertIsNone(receipt["requested_effort"])
        self.assertEqual(receipt["observed_model"], "gemini-default")
        self.assert_identity_written()

    def test_denied_tool_step_fails_and_is_recorded(self):
        code, receipt, _ = self.discover(["--model", "gemini-test-medium"], denied_step=True)
        self.assert_failed(code, receipt, "AGY_CONTROL_FAILED")
        self.assertEqual(len(receipt["permission_denials"]), 1)
        denial = receipt["permission_denials"][0]
        self.assertEqual(denial["tool"], "write_file")
        self.assertTrue(denial["message"].startswith("permission check failed for "))
        self.assertEqual(receipt["soft_deny_notices"], [])

    def test_soft_deny_notice_fails(self):
        notice = ('jetski: no output produced — a tool required the "write_file" permission that headless mode '
                  "cannot prompt for, so it was auto-denied.")
        code, receipt, _ = self.discover(stderr=f"  {notice}\n")
        self.assert_failed(code, receipt, "AGY_CONTROL_FAILED")
        self.assertEqual(receipt["permission_denials"], [])
        self.assertEqual(receipt["soft_deny_notices"], [notice])

    def test_model_mismatch_fails(self):
        code, receipt, _ = self.discover(["--model", "gemini-test-medium"], init_model="gemini-other")
        self.assert_failed(code, receipt, "MODEL_MISMATCH")
        self.assertEqual(receipt["observed_model"], "gemini-other")

    def test_models_failure_is_auth_required(self):
        code, receipt, calls = self.discover(models_exit=1)
        self.assert_failed(code, receipt, "AUTH_PREFLIGHT_FAILED")
        self.assertEqual(receipt["task_state"], "auth-required")
        self.assertFalse(receipt["primary_invoked"])
        self.assertEqual([call["argv"] for call in calls], [["models"]])

    def test_unlisted_model_is_rejected_before_primary(self):
        code, receipt, calls = self.discover(["--model", "gemini-absent"], models=["gemini-test-medium"])
        self.assert_failed(code, receipt, "MODEL_NOT_LISTED")
        self.assertEqual(receipt["task_state"], "rejected")
        self.assertFalse(receipt["preflight_ready"])
        self.assertFalse(receipt["primary_invoked"])
        self.assertEqual([call["argv"] for call in calls], [["models"]])

    def test_split_conversation_fails(self):
        code, receipt, _ = self.discover(result_conversation_id="9b2f4e6a-1c3d-4e5f-8a7b-0c1d2e3f4a5b")
        self.assert_failed(code, receipt, "AGY_CONVERSATION_INVALID")
        self.assertIsNone(receipt["native_session_id"])

    def test_event_without_conversation_fails(self):
        code, receipt, _ = self.discover(step_without_conversation=True)
        self.assert_failed(code, receipt, "AGY_CONVERSATION_INVALID")
        self.assertIsNone(receipt["native_session_id"])

    def test_workspace_write_fails_after_a_verified_identity(self):
        code, receipt, _ = self.discover(write_probe=True)
        self.assertEqual(code, 1)
        self.assertTrue(receipt["identity_verified"])
        self.assertEqual(receipt["task_state"], "failed")
        self.assertEqual(receipt["failure_code"], "GIT_STATE_CHANGED")
        self.assertFalse(receipt["git_unchanged"])


if __name__ == "__main__":
    unittest.main()
