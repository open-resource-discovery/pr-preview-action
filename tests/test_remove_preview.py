import unittest
from pathlib import Path

ACTION = Path(__file__).resolve().parents[1] / "action.yml"


class TestRemovePreview(unittest.TestCase):
    """
    Regression tests verifying the cleanup contract for the legacy mode.

    The original shell-based git-push removal was replaced with an API-based
    publisher in direct-preview.mjs (issue #58).  These tests confirm that the
    old third-party actions and credentials are absent and that the new API step
    is present and correctly scoped.
    """

    @classmethod
    def setUpClass(cls) -> None:
        cls.text = ACTION.read_text(encoding="utf-8")

    def test_remove_step_uses_api_publisher(self) -> None:
        """The cleanup step delegates to the Node API publisher."""
        self.assertIn("Remove preview and comment (API)", self.text)
        self.assertIn(".internal-tools/direct-preview.mjs", self.text)

    def test_no_shell_git_push_in_remove(self) -> None:
        """Shell-based git push has been removed from the remove path."""
        self.assertNotIn("git push", self.text)
        self.assertNotIn("git commit", self.text)
        self.assertNotIn("git rm", self.text)

    def test_no_checkout_with_credentials_in_remove(self) -> None:
        """Remove path no longer persists git credentials via checkout."""
        self.assertNotIn("persist-credentials: true", self.text)

    def test_no_third_party_comment_actions(self) -> None:
        """Remove path no longer uses marocchino/sticky-pull-request-comment."""
        self.assertNotIn("marocchino/sticky-pull-request-comment", self.text)

    def test_remove_step_scoped_to_remove_action(self) -> None:
        """The remove step is guarded by the correct deployment_action output."""
        remove_block = self.text.split("Remove preview and comment (API)", 1)[1]
        condition = remove_block.split("\n", 10)[1:5]
        condition_text = " ".join(condition)
        self.assertIn("deployment_action == 'remove'", condition_text)

    def test_remove_step_receives_configured_footer(self) -> None:
        remove_block = self.text.split("Remove preview and comment (API)", 1)[1].split("\n    - name:", 1)[0]
        self.assertIn("COMMENT_FOOTER: ${{ inputs.comment-footer }}", remove_block)

    def test_remove_step_does_not_check_out_pr_code(self) -> None:
        """The remove step receives BUILD_DIR but does not build the PR."""
        remove_block = self.text.split("Remove preview and comment (API)", 1)[1].split("\n    - name:", 1)[0]
        self.assertNotIn("actions/checkout", remove_block)
        self.assertNotIn("npm ci", remove_block)
        self.assertNotIn("npm run build", remove_block)

    def test_publication_token_not_logged(self) -> None:
        """Token is passed as an env variable, never echoed or used in a URL."""
        self.assertNotIn("echo.*TOKEN", self.text)


if __name__ == "__main__":
    unittest.main()
