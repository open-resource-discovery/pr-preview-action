import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ACTION_YML = ROOT / "action.yml"


class TestActionContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.text = ACTION_YML.read_text(encoding="utf-8")

    def test_references_internal_helper_scripts(self) -> None:
        for needle in (
            ".internal-tools/generate_qr_svg.py",
            ".internal-tools/resolve_qr_comment.py",
            ".internal-tools/wait_for_asset.py",
        ):
            self.assertIn(needle, self.text)

    def test_contains_wait_steps(self) -> None:
        for needle in (
            "Wait for preview URL",
            "Wait for QR asset (public GitHub only)",
            "direct-preview.mjs",
        ):
            self.assertIn(needle, self.text)

    def test_contains_required_wait_inputs(self) -> None:
        for needle in (
            "wait-poll-attempts:",
            "wait-poll-interval-seconds:",
            "qr-wait-poll-attempts:",
            "qr-wait-poll-interval-seconds:",
        ):
            self.assertIn(needle, self.text)

    def test_keeps_ghes_qr_behavior(self) -> None:
        self.assertIn("github.server_url == 'https://github.com'", self.text)

    def test_no_third_party_deploy_or_comment_actions(self) -> None:
        self.assertNotIn("JamesIves/github-pages-deploy-action", self.text)
        self.assertNotIn("marocchino/sticky-pull-request-comment", self.text)
        self.assertNotIn("persist-credentials: true", self.text)
        self.assertNotIn("git push", self.text)

    def run_setup(
        self, event: str, head_repo_id: str, action: str, target: str = "org/pages", umbrella: str = ""
    ) -> dict[str, str]:
        setup_step = self.text.split("    - name: Setup environment\n", 1)[1]
        run_block = setup_step.split("      run: |\n", 1)[1].split("\n    - name:", 1)[0]
        with tempfile.TemporaryDirectory() as temp_dir:
            output = Path(temp_dir) / "output"
            subprocess.run(
                ["bash", "-e", "-c", textwrap.dedent(run_block)],
                env={
                    "PATH": os.environ["PATH"],
                    "GITHUB_ACTION_PATH": str(ROOT),
                    "GITHUB_EVENT_NAME": event,
                    "GITHUB_OUTPUT": str(output),
                    "GITHUB_REPOSITORY": "org/source",
                    "GITHUB_REPOSITORY_ID": "123",
                    "GITHUB_SERVER_URL": "https://github.com",
                    "HEAD_REPOSITORY_ID": head_repo_id,
                    "PR_ACTION": action,
                    "PR_NUMBER": "37",
                    "TARGET_REPO": target,
                    "TARGET_BRANCH": "main",
                    "UMBRELLA_DIR": umbrella,
                    "PAGES_BASE_URL": "https://org.github.io/pages",
                    "QR_ENABLED": "false",
                },
                check=True,
                capture_output=True,
                timeout=10,
            )
            return dict(line.split("=", 1) for line in output.read_text().splitlines() if "=" in line)

    def test_same_repository_pull_request_deploys_and_cleans_up(self) -> None:
        events = {"opened": "deploy", "synchronize": "deploy", "reopened": "deploy", "closed": "remove"}
        for event_action, expected in events.items():
            with self.subTest(action=event_action):
                output = self.run_setup("pull_request", "123", event_action)
                self.assertEqual(output["deployment_action"], expected)
                self.assertEqual(output["umbrella_dir"], "source")
                self.assertEqual(output["preview_target_folder"], "source/pr-37")

    def test_setup_resolves_the_same_namespace_for_deploy_and_removal(self) -> None:
        for target, umbrella, expected in (
            ("org/source", "", "pr-preview"),
            ("org/pages", "", "source"),
            ("org/pages", "explorer", "explorer"),
            ("org/pages", "docs/nested", "docs/nested"),
        ):
            for event in ("opened", "closed"):
                with self.subTest(target=target, event=event):
                    output = self.run_setup("pull_request", "123", event, target, umbrella)
                    self.assertEqual(output["umbrella_dir"], expected)
                    self.assertEqual(output["preview_target_folder"], expected + "/pr-37")
                    self.assertEqual(output["preview_url"], f"https://org.github.io/pages/{expected}/pr-37/")

    def test_invalid_umbrella_segments_are_rejected(self) -> None:
        for path in (".", "a/../b", "/root", "docs/.GiT/config", "a//b"):
            with self.subTest(path=path), self.assertRaises(subprocess.CalledProcessError):
                self.run_setup("pull_request", "123", "opened", umbrella=path)

    def test_comment_waits_for_publication_and_uses_the_qr_outcome(self) -> None:
        publish, wait = self.text.split("    - name: Wait for preview URL", 1)
        qr, comment = wait.split("    - name: Post or update PR comment (API)", 1)
        self.assertIn("DIRECT_PREVIEW_PHASE: publish", publish)
        self.assertIn("id: qr_health_public", qr)
        self.assertIn("DIRECT_PREVIEW_PHASE: comment", comment)
        direct = publish.split("    - name: Publish preview (API)", 1)[1] + wait
        self.assertEqual(direct.count("GITHUB_TOKEN: ${{ github.token }}"), 3)
        self.assertNotIn("PUBLICATION_TOKEN:", comment.split("    - name: Remove prepared preview files", 1)[0])
        self.assertIn("steps.qr_health_public.outcome == 'success'", comment)
        self.assertIn("steps.setup.outputs.qr_code_suffix", comment)
        self.assertEqual(wait.count("steps.publish.outputs.published == 'true'"), 3)
        self.assertIn("URL: ${{ steps.setup.outputs.preview_url }}", wait)
        for name in (
            "Publish preview (API)",
            "Post or update PR comment (API)",
            "Remove preview and comment (API)",
        ):
            step = self.text.split(f"    - name: {name}\n", 1)[1].split("\n    - name:", 1)[0]
            with self.subTest(step=name):
                self.assertIn("PREVIEW_PATH_PREFIX: ${{ steps.setup.outputs.umbrella_dir }}", step)
                self.assertIn("COMMENT_HEADER: ${{ inputs.comment-header }}", step)
                self.assertEqual("PAGES_BASE_URL:" in step, name != "Remove preview and comment (API)")

    def test_forks_and_privileged_events_are_skipped(self) -> None:
        for event, repo, action in (
            ("pull_request", "456", "opened"),
            ("pull_request", "456", "closed"),
            ("pull_request", "", "closed"),
            ("pull_request_target", "123", "opened"),
            ("workflow_run", "123", "completed"),
        ):
            with self.subTest(event=event, repo=repo, action=action):
                self.assertEqual(self.run_setup(event, repo, action), {"deployment_action": "skip"})

    def test_fork_input_cannot_enable_any_action_steps(self) -> None:
        self.assertIn("  fork:\n", self.text)
        self.assertNotIn("inputs.fork", self.text)
        self.assertIn("if: inputs.mode == 'legacy'", self.text)
        self.assertIn("if: inputs.mode == 'workflow-run' || inputs.mode == 'download-verified'", self.text)
        self.assertFalse((ROOT / "examples" / "pr-preview-worker.yml").exists())


if __name__ == "__main__":
    unittest.main()
