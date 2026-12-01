"""Regression cases for the auth-only Mac launcher. No provider process in these tests."""
import json
import os
from pathlib import Path
import runpy
import sys
import subprocess
import unittest
from unittest.mock import patch

entry = runpy.run_path(str(Path(__file__).with_name("auth-status.command")))
project_status = entry["project_status"]
home = Path("/synthetic-home")
directory = home / ".claude"


class LaunchTests(unittest.TestCase):
    def test_only_status_subcommand_exists(self):
        self.assertEqual(entry["ARGS"], ("--safe-mode", "--setting-sources", "", "auth", "status", "--json"))
        with patch.object(sys, "argv", ["auth-status.command", "-p"]), patch("subprocess.run") as run:
            self.assertEqual(entry["main"](), 2)
            run.assert_not_called()

    def test_terminal_comparison_never_unlocks_an_invisible_or_timed_out_entry(self):
        logged_out = json.dumps(dict(loggedIn=False, authMethod="none", apiProvider="firstParty", configDirectory=str(directory)))
        logged_in = json.dumps(dict(loggedIn=True, authMethod="claude.ai", apiProvider="firstParty", configDirectory=str(directory)))
        with patch("subprocess.run", side_effect=[subprocess.CompletedProcess([],1,logged_out),
                                                 subprocess.CompletedProcess([],0,logged_in)]) as run:
            actual, compare = entry["status_checks"]("/fixture", "/empty", {}, directory, True)
            self.assertEqual(actual["outcome"], "no_login_visible")
            self.assertEqual(compare["outcome"], "claude_ai_login_visible")
            self.assertEqual(run.call_args_list[1].args[0], ["/fixture", "auth", "status"])
        with patch("subprocess.run", side_effect=subprocess.TimeoutExpired("status", 12)) as run:
            actual, compare = entry["status_checks"]("/fixture", "/empty", {}, directory, True)
            self.assertEqual(actual["outcome"], "status_timeout")
            self.assertIsNone(compare)
            self.assertEqual(run.call_count, 1)

    def test_isolating_task_data_keeps_real_home_and_does_not_inherit_alternate_auth(self):
        keys = ("CLAUDE_CODE_SIMPLE", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL",
                "CLAUDE_CODE_USE_BEDROCK", "CFFIXED_USER_HOME", "XDG_CONFIG_HOME")
        with patch.dict(os.environ, dict.fromkeys(keys, "synthetic")):
            env = entry["child_environment"](home, "local", "/synthetic-tmp", None)
        self.assertEqual(env["HOME"], str(home))
        self.assertNotIn("CLAUDE_CONFIG_DIR", env)
        self.assertTrue(set(keys).isdisjoint(env))
        self.assertEqual(env["HTTPS_PROXY"], "http://127.0.0.1:1")

    def test_explicit_config_override_is_preserved_including_the_default_path(self):
        for config in (str(directory), "/another-synthetic-directory"):
            env = entry["child_environment"](home, "local", "/scratch", config)
            self.assertEqual(env["CLAUDE_CONFIG_DIR"], config)

    def test_success_only_attests_login_and_redacts_unknown_fields(self):
        fields = dict(authMethod="claude.ai", loggedIn=True, apiProvider="firstParty",
                      configDirectory=str(directory), subscriptionType="max", other="synthetic-private")
        status = project_status(json.dumps(fields), 0, directory)
        self.assertEqual(status["outcome"], "claude_ai_login_visible")
        self.assertEqual(status["subscriptionType"], "max")
        self.assertNotIn("synthetic-private", json.dumps(status))
        self.assertNotIn(str(home), json.dumps(status))

    def test_alternate_auth_inconsistent_exit_or_wrong_directory_are_never_success(self):
        base = dict(loggedIn=True, authMethod="claude.ai", apiProvider="firstParty", configDirectory=str(directory))
        for delta, code in (({}, 1), ({"authMethod": "api_key"}, 0), ({"authMethod": "oauth_token"}, 0),
                            ({"apiProvider": "other"}, 0), ({"configDirectory": "/other"}, 0),
                            ({"loggedIn": "true"}, 0)):
            self.assertEqual(project_status(json.dumps({**base, **delta}), code, directory)["outcome"], "status_unverified")
        self.assertEqual(project_status("not JSON", 0, directory)["outcome"], "status_unverified")

    def test_logged_out_is_distinct_from_unknown_or_wrong_directory(self):
        negative = dict(loggedIn=False, authMethod="none", apiProvider="firstParty", configDirectory=str(directory))
        self.assertEqual(project_status(json.dumps(negative), 1, directory)["outcome"], "no_login_visible")
        self.assertEqual(project_status(json.dumps(negative), 1, home / "other")["outcome"], "status_unverified")


if __name__ == "__main__":
    unittest.main()
