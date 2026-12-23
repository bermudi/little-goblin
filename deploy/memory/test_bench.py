"""Unit tests for bench.py's pure helpers (prompt surgery, parsing, language)."""
from __future__ import annotations

import importlib.util
import json
import sys
import unittest
from pathlib import Path
from typing import Any

_spec = importlib.util.spec_from_file_location("bench", Path(__file__).parent / "bench.py")
assert _spec is not None and _spec.loader is not None
bench = importlib.util.module_from_spec(_spec)
sys.modules["bench"] = bench
_spec.loader.exec_module(bench)

SYSTEM = (
	"Extract SIGNIFICANT facts.\n\n"
	"LANGUAGE: MANDATORY — Detect the language of the input text and produce ALL output "
	"in that EXACT same language. You are STRICTLY FORBIDDEN from translating or switching "
	"to any other language. Every single word of your output must be in the same language "
	"as the input. Do NOT output in a different language under any circumstance.\n\n"
	"SELECTIVITY — only long-term-worthy facts."
)
USER = (
	"Extract facts from the following chunk.\n\nChunk: 1/1\nEvent Date: Thursday\n"
	"Context: +context supplied with the document;\n\nContent:\n⟦the text being retained⟧"
)


class PromptSurgery(unittest.TestCase):
	def test_strip_language_rule_removes_rule_and_keeps_rest(self) -> None:
		stripped = bench.strip_language_rule(SYSTEM)
		self.assertNotIn("LANGUAGE: MANDATORY", stripped)
		self.assertIn("Extract SIGNIFICANT facts", stripped)
		self.assertIn("SELECTIVITY", stripped)

	def test_apply_output_language_appends_directive(self) -> None:
		pinned = bench.apply_output_language(SYSTEM, "English")
		self.assertNotIn("LANGUAGE: MANDATORY", pinned)
		self.assertIn("IMPORTANT: Respond exclusively in English.", pinned)
		self.assertTrue(pinned.rstrip().endswith("must be in English."))

	def test_strip_is_noop_without_rule(self) -> None:
		clean = "Just a prompt without any rule."
		self.assertEqual(bench.strip_language_rule(clean), clean)

	def test_substitute_document_replaces_placeholder_and_context(self) -> None:
		doc = "Operator: hello\nGoblin: hi there"
		out = bench.substitute_document(USER, doc, "Telegram exchange.")
		self.assertIn(f"Content:\n{doc}", out)
		self.assertNotIn("the text being retained", out)
		self.assertIn("Context: Telegram exchange.", out)
		self.assertIn("Chunk: 1/1", out)  # header survives intact


class OutputParsing(unittest.TestCase):
	def test_count_facts_list(self) -> None:
		ok, n = bench.count_facts(json.dumps([{"id": 1}, {"id": 2}]))
		self.assertTrue(ok)
		self.assertEqual(n, 2)

	def test_count_facts_dict_with_list_value(self) -> None:
		ok, n = bench.count_facts(json.dumps({"facts": [1, 2, 3], "other": "x"}))
		self.assertTrue(ok)
		self.assertEqual(n, 3)

	def test_count_facts_invalid_json(self) -> None:
		ok, n = bench.count_facts("not json at all {")
		self.assertFalse(ok)
		self.assertEqual(n, 0)


class ScriptAndJudge(unittest.TestCase):
	def test_script_of_cyrillic_and_latin(self) -> None:
		self.assertEqual(bench.script_of("Пользователю не нравится"), "cyrillic")
		self.assertEqual(bench.script_of("plain english text"), None)

	def test_parse_judge_response(self) -> None:
		grade = bench.parse_judge_response('{"language": "EN", "confidence": 0.9, "coverage": [true, false]}')
		self.assertEqual(grade["language"], "en")
		self.assertEqual(grade["coverage"], [True, False])

	def test_lang_verdict_ok_and_mismatch_and_conflict(self) -> None:
		ok = bench.lang_verdict({"language": "en", "confidence": 1.0}, "en", "some latin text")
		self.assertTrue(ok["ok"])
		mismatch = bench.lang_verdict({"language": "ru", "confidence": 1.0}, "en", "some latin text")
		self.assertFalse(mismatch["ok"])
		conflict = bench.lang_verdict({"language": "en", "confidence": 1.0}, "en", "Пользователю не нравится")
		self.assertFalse(conflict["ok"])
		self.assertIn("script-conflict", conflict["note"])
		ungraded = bench.lang_verdict(None, "en", "whatever")
		self.assertIsNone(ungraded["ok"])

	def test_expected_language_pin_overrides_baseline(self) -> None:
		doc = {"expect_language_baseline": "es"}
		pinned = bench.Cell("langpin", 0.1, None, "English")
		baseline = bench.Cell("baseline", 0.1, None, None)
		self.assertEqual(bench.expected_language(pinned, doc), "en")
		self.assertEqual(bench.expected_language(baseline, doc), "es")


class Cells(unittest.TestCase):
	def test_default_cells_cover_the_decisions(self) -> None:
		names = [c.name for c in bench.DEFAULT_CELLS]
		self.assertEqual(names[0], "baseline")
		self.assertIn("langpin", names)
		self.assertIn("langpin+effort-low", names)
		self.assertIn("langpin+temp0", names)
		for cell in bench.DEFAULT_CELLS:
			if cell is not bench.DEFAULT_CELLS[0]:
				self.assertEqual(cell.output_language, "English")


class Fixtures(unittest.TestCase):
	def test_gold_queries_shape(self) -> None:
		queries = json.loads((bench.FIXTURES / "gold_queries.json").read_text())
		self.assertGreaterEqual(len(queries), 20)
		for q in queries:
			self.assertIn("q", q)
			self.assertIsInstance(q["gold"], list)
			self.assertTrue(q["gold"])

	def test_docs_curated_for_grading(self) -> None:
		docs = json.loads((bench.FIXTURES / "docs.json").read_text())
		self.assertIn("en", docs)
		self.assertIn("es", docs)
		for doc in docs.values():
			self.assertTrue(doc["text"].strip())
			self.assertIn("context", doc)
			expected = doc["expect_language_baseline"]
			self.assertIn(expected, {"en", "es"})
			assertions = doc["gold_assertions"]
			self.assertGreaterEqual(len(assertions), 3)
		for assertion in assertions:
			self.assertGreater(len(assertion), 20)


def output(*facts: dict[str, Any]) -> str:
	return json.dumps({"facts": list(facts)})


class ExtractBenchTests(unittest.TestCase):
	def test_mission_swap_replaces_exact_value(self) -> None:
		blocks = [
			{"text": "FOCUS OLD end ", "field": "retain_mission", "value": "OLD"},
			{"text": "Content: OLD", "field": ""},
		]
		self.assertEqual(bench.replace_mission_block(blocks, "NEW"), "FOCUS NEW end Content: OLD")

	def test_mission_swap_requires_exactly_one_value(self) -> None:
		for text in ("no match", "OLD then OLD"):
			blocks = [{"text": text, "field": "retain_mission", "value": "OLD"}]
			with self.subTest(text=text), self.assertRaises(ValueError):
				bench.replace_mission_block(blocks, "NEW")

	def test_where_and_entities_are_scored(self) -> None:
		fact = {"what": "dentist moved", "when": "", "where": "Coyoacán", "who": "", "why": "", "entities": ["AM 412"]}
		self.assertTrue(bench.score_case({"keep": [["coyoac"], ["am 412"]]}, output(fact))["passed"])
		self.assertFalse(bench.score_case({"forbid": ["coyoac"]}, output(fact))["passed"])

	def test_response_without_facts_array_is_parse_failure(self) -> None:
		for text in ('{"error": []}', "[]", '{"facts": "none"}'):
			with self.subTest(text=text):
				scored = bench.score_case({"expect_empty": True}, text)
				self.assertFalse(scored["parse_ok"])
				self.assertFalse(scored["passed"])
				self.assertFalse(scored["empty_correct"])

	def test_event_date_is_replaced(self) -> None:
		result = bench.replace_event_date(
			"Earlier\nEvent Date: old\nLater",
			"2026-11-16T10:00:00+00:00",
		)
		self.assertEqual(result, "Earlier\nEvent Date: Monday, November 16, 2026 (2026-11-16T10:00:00+00:00)\nLater")

	def test_all_keep_groups_hit_passes(self) -> None:
		case = {"keep": [["digest"], ["voice"]]}
		scored = bench.score_case(case, output({"what": "voice note", "when": "", "who": "digest", "why": ""}))
		self.assertTrue(scored["passed"])
		self.assertEqual((scored["keep_hits"], scored["keep_total"]), (2, 2))

	def test_missed_keep_group_fails_with_recall(self) -> None:
		scored = bench.score_case(
			{"keep": [["digest"], ["voice"]]},
			output({"what": "voice note", "when": "", "who": "", "why": ""}),
		)
		self.assertFalse(scored["passed"])
		self.assertEqual((scored["keep_hits"], scored["keep_total"]), (1, 2))

	def test_forbid_hit_fails(self) -> None:
		scored = bench.score_case(
			{"forbid": ["71\\s*%"]},
			output({"what": "Disk at 71%", "when": "", "who": "", "why": ""}),
		)
		self.assertFalse(scored["passed"])
		self.assertEqual(scored["forbid_violations"], 1)

	def test_expect_empty(self) -> None:
		case = {"expect_empty": True}
		self.assertTrue(bench.score_case(case, output())["passed"])
		nonempty = bench.score_case(case, output({"what": "hello"}))
		self.assertFalse(nonempty["passed"])
		self.assertFalse(nonempty["empty_correct"])

	def test_unparsable_output_fails(self) -> None:
		scored = bench.score_case({"keep": [["x"]]}, "not json")
		self.assertFalse(scored["passed"])
		self.assertFalse(scored["parse_ok"])

	def test_missing_cost_makes_total_unavailable_and_counted(self) -> None:
		self.assertEqual(bench.total_cost([{"cost": 0.01}, {"cost": None}]), (None, 1))

	def test_extraction_fixture_cases_are_labeled(self) -> None:
		fixture = json.loads((Path(bench.FIXTURES) / "extract_cases.json").read_text())
		self.assertIn("_about", fixture)
		for case_id, case in fixture["cases"].items():
			with self.subTest(case=case_id):
				self.assertTrue(case.get("text"))
				self.assertTrue(case.get("keep") or case.get("forbid") or case.get("expect_empty"))


if __name__ == "__main__":
	unittest.main()
