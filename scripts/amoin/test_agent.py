import unittest

from agent import build_messages, validate_draft


class AmoinAgentTests(unittest.TestCase):
    def test_payment_followup_distinguishes_pending_from_failed(self):
        pending = build_messages("payment_followup", {"payment_status": "pending_over_3h"})
        failed = build_messages("payment_followup", {"payment_status": "failed"})

        self.assertIn("toujours en attente", pending[0]["content"])
        self.assertIn("sans inventer de cause", failed[0]["content"])

    def test_rejects_unknown_payment_state(self):
        with self.assertRaisesRegex(ValueError, "invalid_payment_status"):
            build_messages("payment_followup", {"payment_status": "completed"})

    def test_campaign_agent_selects_its_own_topic_without_admin_input(self):
        messages = build_messages("monthly_campaign", {"month": "janvier 2027"})

        self.assertIn("Tu es autonome", messages[0]["content"])
        self.assertIn("choisis", messages[0]["content"])
        self.assertIn("numéros virtuels", messages[0]["content"])
        self.assertIn("n'invente et ne reformule aucun chiffre", messages[0]["content"])
        self.assertIn("N'écris aucun nom de pays ni montant", messages[0]["content"])
        self.assertNotIn("topic", messages[1]["content"])
        self.assertIn("janvier 2027", messages[1]["content"])

    def test_unverified_campaign_price_is_detected(self):
        from agent import UNVERIFIED_PRICE_PATTERN

        self.assertIsNone(UNVERIFIED_PRICE_PATTERN.search("Découvrez les numéros virtuels Simix."))
        self.assertIsNotNone(UNVERIFIED_PRICE_PATTERN.search("Un numéro à 1 500 FCFA."))

    def test_draft_is_plain_text_and_bounded(self):
        draft = validate_draft({
            "subject": "  Recharge\n Simix <script>  ",
            "body": "Bonjour <script>alert(1)</script>",
        })
        self.assertNotIn("\n", draft["subject"])
        self.assertLessEqual(len(draft["subject"]), 140)
        self.assertEqual(draft["body"], "Bonjour <script>alert(1)</script>")

    def test_removes_greeting_and_self_introduction_added_by_server(self):
        draft = validate_draft({
            "subject": "Suivi Simix",
            "body": "Bonjour Fatou,\nJe suis Amoin, l’assistante IA de Simix.\nJe vous contacte au sujet de votre recharge.",
        })
        self.assertEqual(draft["body"], "Je vous contacte au sujet de votre recharge.")

    def test_rejects_empty_provider_draft(self):
        with self.assertRaisesRegex(ValueError, "empty_draft"):
            validate_draft({"subject": "Objet", "body": " "})


if __name__ == "__main__":
    unittest.main()
