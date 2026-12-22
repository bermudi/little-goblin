"""Offline installer checks: synthetic values only; no network, no containers."""
import contextlib
from email.message import Message
import io
import json
import shlex
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from typing import Protocol
import urllib.error
from urllib.parse import urlsplit
import urllib.request as urlrequest

import install
from install import (
    Answers,
    SecretSpec,
    apply_secret_block,
    build_goblin_memory_snippet,
    build_hindsight_env,
    insert_json5_property,
    install_assets,
    needed_secrets,
    render_env_file,
    secret_lookup,
    write_file_atomic,
)
from providers import auth_command_for
from start import validate


class Probe(Protocol):
    """install.probe's declared shape: the fake podman/systemd edges
    stubbing it must match it exactly for strict mypy (a bare Callable
    is Any, and a Callable alias's positional-only params are not
    assignable to a def-declared named parameter)."""

    def __call__(self, command: list[str],
                 ) -> subprocess.CompletedProcess[str] | None:
        ...


SYNTHETIC_KEY = "synthetic-secret"
LLM_SPEC = SecretSpec("HINDSIGHT_API_LLM_API_KEY", "synthetic-lookup-llm")
EMB_SPEC = SecretSpec("HINDSIGHT_API_EMBEDDINGS_OPENROUTER_API_KEY",
                      "synthetic-lookup-emb")
OPENAI_EMB_SPEC = SecretSpec("HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY",
                             "synthetic-lookup-openai-emb")
BOOT_QUERY = ["systemctl", "--user", "show", "-p", "Wants", "--value", "default.target"]


def synthetic_answers(
    llm_model: str = "operator-llm",
    llm_base_url: str = "https://example.invalid/v1",
    emb_provider: str = "openrouter",
    emb_base_url: str | None = None,
    emb_model: str = "operator-embedding",
    local_embeddings: bool = False,
) -> Answers:
    # local_embeddings mirrors a loopback/relay endpoint: no real key is
    # needed, the env file carries the documented sentinel instead.
    if local_embeddings:
        emb_secret: SecretSpec | None = None
    elif emb_provider == "openai":
        emb_secret = OPENAI_EMB_SPEC
    else:
        emb_secret = EMB_SPEC
    return Answers(
        llm_provider="zai",
        llm_model=llm_model,
        llm_base_url=llm_base_url,
        llm_secret=LLM_SPEC,
        emb_provider=emb_provider,
        emb_model=emb_model,
        emb_secret=emb_secret,
        emb_base_url=emb_base_url,
        bank_id="goblin",
        bank_mission="synthetic mission",
    )


class BuildEnvTest(unittest.TestCase):
    def test_passes_launch_guard(self) -> None:
        env = build_hindsight_env(synthetic_answers())
        # The file side validates alone; the guard sees the union with the
        # injected secret names inside build_hindsight_env itself.
        validate(dict(env,
                      HINDSIGHT_API_LLM_API_KEY="synthetic",
                      HINDSIGHT_API_EMBEDDINGS_OPENROUTER_API_KEY="synthetic"))

    def test_env_file_never_carries_real_credentials(self) -> None:
        # Regression for the plaintext-secret design: every *_API_KEY /
        # *_PASSWORD the API needs is a podman secret mount; the only
        # credential-shaped line allowed in the file is the documented
        # local-embeddings sentinel.
        env = build_hindsight_env(synthetic_answers())
        for key, value in env.items():
            if key.endswith("_API_KEY") or key.endswith("_PASSWORD"):
                self.assertEqual(value, install.LOCAL_EMBED_KEY, key)
        self.assertNotIn("HINDSIGHT_API_LLM_API_KEY", env)
        self.assertNotIn("HINDSIGHT_API_EMBEDDINGS_OPENROUTER_API_KEY", env)

    def test_database_url_is_passwordless_loopback(self) -> None:
        env = build_hindsight_env(synthetic_answers())
        parsed = urlsplit(env["HINDSIGHT_API_DATABASE_URL"])
        self.assertEqual(parsed.scheme, "postgresql")
        self.assertEqual(parsed.hostname, "127.0.0.1")
        self.assertEqual(parsed.port, 5432)
        self.assertEqual(parsed.username, "hindsight")
        self.assertIsNone(parsed.password)
        self.assertEqual(parsed.path, "/hindsight")

    def test_openai_embeddings_require_base_url(self) -> None:
        answers = synthetic_answers(
            emb_provider="openai",
            emb_base_url="https://embed.example.invalid/v1",
        )
        env = build_hindsight_env(answers)
        self.assertEqual(env["HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL"],
                         "https://embed.example.invalid/v1")
        self.assertNotIn("HINDSIGHT_API_EMBEDDINGS_OPENROUTER_MODEL", env)
        with self.assertRaises(ValueError):
            build_hindsight_env(
                synthetic_answers(emb_provider="openai", emb_base_url=None))

    def test_local_embeddings_write_the_sentinel_not_a_key(self) -> None:
        env = build_hindsight_env(synthetic_answers(
            emb_provider="openai", emb_base_url="http://100.64.0.1:11435/v1",
            emb_model="embeddinggemma:latest", local_embeddings=True))
        self.assertEqual(env["HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY"],
                         install.LOCAL_EMBED_KEY)
        self.assertEqual(needed_secrets(
            synthetic_answers(emb_provider="openai",
                              emb_base_url="http://100.64.0.1:11435/v1",
                              emb_model="embeddinggemma:latest",
                              local_embeddings=True)),
                         [LLM_SPEC])

    def test_task_prefixes_written_for_prefix_models(self) -> None:
        answers = synthetic_answers(
            emb_provider="openai",
            emb_base_url="http://100.64.0.1:11435/v1",
            emb_model="embeddinggemma:latest", local_embeddings=True)
        env = build_hindsight_env(answers)
        # Trailing spaces are significant to the embedder — assert them.
        self.assertEqual(env["HINDSIGHT_API_EMBEDDINGS_QUERY_PREFIX"],
                         "task: search result | query: ")
        self.assertEqual(env["HINDSIGHT_API_EMBEDDINGS_PASSAGE_PREFIX"],
                         "title: none | text: ")

    def test_no_prefix_keys_for_unlisted_models(self) -> None:
        env = build_hindsight_env(synthetic_answers())
        self.assertNotIn("HINDSIGHT_API_EMBEDDINGS_QUERY_PREFIX", env)
        self.assertNotIn("HINDSIGHT_API_EMBEDDINGS_PASSAGE_PREFIX", env)

    def test_newline_in_value_rejected_before_guard(self) -> None:
        with self.assertRaises(ValueError):
            build_hindsight_env(synthetic_answers(llm_model="bad\nmodel"))

    def test_invalid_url_rejected_by_guard(self) -> None:
        with self.assertRaises(ValueError):
            build_hindsight_env(synthetic_answers(llm_base_url="not a url"))


class RenderEnvTest(unittest.TestCase):
    def test_exact_lines_and_only_chosen_provider(self) -> None:
        env = build_hindsight_env(synthetic_answers())
        text = render_env_file(env)
        lines = text.splitlines()
        self.assertEqual(lines[0], "HINDSIGHT_API_DATABASE_URL=" + env["HINDSIGHT_API_DATABASE_URL"])
        self.assertIn("HINDSIGHT_API_LLM_MODEL=operator-llm", lines)
        self.assertIn("HINDSIGHT_API_EMBEDDINGS_OPENROUTER_MODEL=operator-embedding", lines)
        self.assertIn("HINDSIGHT_API_RERANKER_PROVIDER=rrf", lines)
        self.assertNotIn("OPENAI_MODEL", text)
        self.assertTrue(text.endswith("\n"))
        for line in lines:
            key, sep, _ = line.partition("=")
            self.assertTrue(sep, "literal KEY=value, no export/quotes")

    def test_credentials_refused_at_render(self) -> None:
        # Belt and suspenders behind the builder: even a hand-assembled
        # env dict must not render a credential value to a file.
        for key in ("HINDSIGHT_API_LLM_API_KEY",
                    "HINDSIGHT_API_EMBEDDINGS_OPENROUTER_API_KEY",
                    "POSTGRES_PASSWORD"):
            with self.subTest(key=key):
                with self.assertRaises(ValueError):
                    render_env_file({key: "synthetic-secret"})
        # The sentinel is the one allowed credential-shaped line.
        self.assertIn("HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY=local-ollama",
                      render_env_file(
                          {"HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY": "local-ollama"}))

    def test_prefix_line_keeps_significant_trailing_space(self) -> None:
        env = build_hindsight_env(
            synthetic_answers(emb_provider="openai",
                              emb_base_url="http://100.64.0.1:11435/v1",
                              emb_model="embeddinggemma",
                              local_embeddings=True))
        lines = render_env_file(env).splitlines()
        self.assertIn(
            "HINDSIGHT_API_EMBEDDINGS_QUERY_PREFIX=task: search result | query: ",
            lines)
        self.assertIn(
            "HINDSIGHT_API_EMBEDDINGS_PASSAGE_PREFIX=title: none | text: ",
            lines)

    def test_unexpected_key_rejected(self) -> None:
        with self.assertRaises(ValueError):
            render_env_file({"HINDSIGHT_API_BOGUS": "x"})


class SecretLookupTest(unittest.TestCase):
    def test_lookup_command_path_prefix_and_newline_strip(self) -> None:
        # Units run without ~/.local/bin in PATH, and the shell driver
        # returns stdout byte-exact — both fixes must be present.
        lookup = secret_lookup("pass-keys get goblin-dev OPENROUTER_API_KEY")
        self.assertEqual(
            lookup,
            "env PATH=$HOME/.local/bin:$PATH "
            "pass-keys get goblin-dev OPENROUTER_API_KEY | tr -d '\\n'")
        self.assertNotIn("/home/", lookup,
                         "$HOME keeps the lookup portable across operators")

    def test_driver_tail_is_noop_storage(self) -> None:
        self.assertEqual(install.SECRET_DRIVER_TAIL,
                         "store=cat >/dev/null,list=true,delete=true")


class AuthCommandTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)

    def write_auth(self, value: str) -> None:
        (self.home / "auth.jsonl").write_text(
            json.dumps({"name": "key", "value": value}) + "\n")

    def test_command_record_returns_the_command(self) -> None:
        self.write_auth("!pass-keys get goblin-dev OPENROUTER_API_KEY")
        self.assertEqual(auth_command_for(self.home, "key"),
                         "pass-keys get goblin-dev OPENROUTER_API_KEY")

    def test_literal_record_refused(self) -> None:
        # A literal value cannot become a podman lookup — the credential
        # would have to be copied somewhere to reach the container.
        self.write_auth("synthetic-literal")
        with self.assertRaises(ValueError) as raised:
            auth_command_for(self.home, "key")
        self.assertNotIn("synthetic-literal", str(raised.exception))

    def test_comma_in_command_refused(self) -> None:
        self.write_auth("!pass-keys get goblin-dev a,b")
        with self.assertRaises(ValueError) as raised:
            auth_command_for(self.home, "key")
        self.assertIn("comma", str(raised.exception))
        self.assertNotIn("a,b", str(raised.exception))

    def test_pass_cli_record_refused(self) -> None:
        self.write_auth("!pass-cli get goblin-dev x")
        with self.assertRaises(ValueError):
            auth_command_for(self.home, "key")


class ApplySecretBlockTest(unittest.TestCase):
    SHIPPED = ("[Container]\n# goblin:secrets-begin\n# goblin:secrets-end\n"
               "Exec=/start\n")

    def test_fills_marker_region_and_preserves_rest(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "goblin-memory-api.container"
            path.write_text(self.SHIPPED)
            apply_secret_block(path, ["HINDSIGHT_API_LLM_API_KEY",
                                      "HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY"])
            text = path.read_text()
            self.assertIn("[Container]\n# goblin:secrets-begin\n"
                          "Secret=HINDSIGHT_API_LLM_API_KEY,type=mount\n"
                          "Secret=HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY,type=mount\n"
                          "# goblin:secrets-end\nExec=/start\n", text)

    def test_shipped_quadlet_mounts_each_secret_once(self) -> None:
        shipped = Path(__file__).parent / "goblin-memory-api.container"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "goblin-memory-api.container"
            path.write_text(shipped.read_text())
            names = ["HINDSIGHT_API_LLM_API_KEY",
                     "HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY"]
            apply_secret_block(path, names)
            apply_secret_block(path, names)
            mounts = [line for line in path.read_text().splitlines()
                      if line.startswith("Secret=")]
            self.assertEqual(mounts, [f"Secret={name},type=mount" for name in names])

    def test_missing_markers_fail_loud(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "goblin-memory-api.container"
            path.write_text("[Container]\nExec=/start\n")
            with self.assertRaises(SystemExit):
                apply_secret_block(path, ["HINDSIGHT_API_LLM_API_KEY"])


class EmbedRelayEnvTest(unittest.TestCase):
    VALID = ("GOBLIN_EMBED_RELAY_ADDR=100.64.0.1\n"
             "GOBLIN_EMBED_MODEL=embeddinggemma\n")

    def test_valid_roundtrip_skips_comments(self) -> None:
        parsed = install.parse_embed_relay_env("# opt-in\n\n" + self.VALID)
        self.assertEqual(parsed["GOBLIN_EMBED_RELAY_ADDR"], "100.64.0.1")
        self.assertEqual(parsed["GOBLIN_EMBED_MODEL"], "embeddinggemma")

    def test_bad_ipv4_rejected_without_echoing_value(self) -> None:
        with self.assertRaises(ValueError) as raised:
            install.parse_embed_relay_env(
                "GOBLIN_EMBED_RELAY_ADDR=not-an-address\n"
                "GOBLIN_EMBED_MODEL=m\n")
        self.assertEqual(
            str(raised.exception),
            "embed-relay.env: GOBLIN_EMBED_RELAY_ADDR is not an IPv4 address",
        )
        self.assertNotIn("not-an-address", str(raised.exception))

    def test_unspecified_ipv4_rejected_without_echoing_value(self) -> None:
        with self.assertRaises(ValueError) as raised:
            install.parse_embed_relay_env(
                "GOBLIN_EMBED_RELAY_ADDR=0.0.0.0\n"
                "GOBLIN_EMBED_MODEL=m\n")
        self.assertIn("GOBLIN_EMBED_RELAY_ADDR", str(raised.exception))
        self.assertNotIn("0.0.0.0", str(raised.exception))

    def test_specific_addresses_do_not_require_cgnat_range(self) -> None:
        for address in ("127.0.0.1", "192.168.1.2", "10.0.0.2"):
            with self.subTest(address=address):
                parsed = install.parse_embed_relay_env(
                    f"GOBLIN_EMBED_RELAY_ADDR={address}\nGOBLIN_EMBED_MODEL=m\n")
                self.assertEqual(parsed["GOBLIN_EMBED_RELAY_ADDR"], address)

    def test_missing_keys_rejected(self) -> None:
        with self.assertRaises(ValueError):
            install.parse_embed_relay_env("GOBLIN_EMBED_RELAY_ADDR=100.64.0.1\n")
        with self.assertRaises(ValueError):
            install.parse_embed_relay_env("GOBLIN_EMBED_MODEL=m\n")

    def test_duplicate_and_whitespace_rejected(self) -> None:
        with self.assertRaises(ValueError):
            install.parse_embed_relay_env(
                "GOBLIN_EMBED_RELAY_ADDR=100.64.0.1\n"
                "GOBLIN_EMBED_RELAY_ADDR=100.64.0.2\n"
                "GOBLIN_EMBED_MODEL=m\n")
        with self.assertRaises(ValueError):
            install.parse_embed_relay_env(
                "GOBLIN_EMBED_RELAY_ADDR=100.64.0.1\n"
                "GOBLIN_EMBED_MODEL=bad model\n")

    def test_model_charset_rejects_systemd_lexers(self) -> None:
        # % and $ are live inside the pin unit's ExecStart -d payload;
        # quotes and backslashes break the unquoted env line itself.
        for model in ("a%b", "a$b", 'a"b', "a\\b", "a;rm", "a b"):
            with self.subTest(model=model):
                with self.assertRaises(ValueError):
                    install.parse_embed_relay_env(
                        "GOBLIN_EMBED_RELAY_ADDR=100.64.0.1\n"
                        f"GOBLIN_EMBED_MODEL={model}\n")

    def test_model_id_shapes_pass(self) -> None:
        # Real ollama ids: bare names, tags, namespaced hf.co refs.
        for model in ("embeddinggemma", "llama3.2:3b", "hf.co/ns/model:tag"):
            with self.subTest(model=model):
                parsed = install.parse_embed_relay_env(
                    "GOBLIN_EMBED_RELAY_ADDR=100.64.0.1\n"
                    f"GOBLIN_EMBED_MODEL={model}\n")
                self.assertEqual(parsed["GOBLIN_EMBED_MODEL"], model)


class PromptAnswersCredentialTest(unittest.TestCase):
    """Credentials must be auth-store `!` records: the command becomes the
    podman secret's lookup, the value is resolved once in-process for the
    catalog only. There is no paste path — a provider without a `!`
    record fails loud."""

    STUBBED = ("read_goblin_providers", "auth_command_for",
               "resolve_auth_key", "ask_provider", "ask_url",
               "is_local_embeddings_endpoint",
               "load_catalog", "ask_model_search")

    def setUp(self) -> None:
        self.saved = {name: getattr(install, name) for name in self.STUBBED}
        self.addCleanup(self._restore)

    def _restore(self) -> None:
        for name, value in self.saved.items():
            setattr(install, name, value)

    def run_flow(self, providers_registry: dict[str, str] | None = None,
                 resolvable: bool = True) -> Answers:
        install.read_goblin_providers = (
            lambda goblin_home, repo_root:
            (providers_registry if providers_registry is not None
             else {"zai": "ZAI_KEY", "openrouter": "OR_KEY"}, None))
        install.auth_command_for = (
            lambda goblin_home, auth_name: f"pass-keys get goblin-dev {auth_name}")
        def resolve(goblin_home: Path, auth_name: str) -> str:
            if not resolvable:
                raise ValueError("wallet locked")
            return "synthetic-resolved"
        install.resolve_auth_key = resolve
        install.ask_provider = lambda label, role, goblin_providers: (
            "zai" if role == "llm" else "openrouter")
        install.ask_url = lambda *args: "https://api.z.ai/v4"
        install.is_local_embeddings_endpoint = lambda base_url: False
        install.load_catalog = lambda *args: None
        install.ask_model_search = lambda *args: "m"
        with contextlib.redirect_stdout(io.StringIO()):
            return install.prompt_answers(Path("/nowhere"))

    def test_command_records_become_secret_specs(self) -> None:
        answers = self.run_flow()
        self.assertEqual(answers.llm_secret.env_name, "HINDSIGHT_API_LLM_API_KEY")
        self.assertIn("pass-keys get goblin-dev ZAI_KEY",
                      answers.llm_secret.lookup)
        self.assertIsNotNone(answers.emb_secret)
        assert answers.emb_secret is not None
        self.assertEqual(
            answers.emb_secret.env_name,
            "HINDSIGHT_API_EMBEDDINGS_OPENROUTER_API_KEY")

    def test_unresolvable_key_still_proceeds(self) -> None:
        # The container resolves at start; a locked wallet now only means
        # no live catalog — model entry falls back to free text.
        answers = self.run_flow(resolvable=False)
        self.assertEqual(answers.llm_secret.env_name,
                         "HINDSIGHT_API_LLM_API_KEY")

    def test_provider_without_auth_record_fails(self) -> None:
        install.read_goblin_providers = (
            lambda goblin_home, repo_root: ({"zai": "ZAI_KEY"}, None))
        install.auth_command_for = (
            lambda goblin_home, auth_name: f"pass-keys get goblin-dev {auth_name}")
        install.resolve_auth_key = lambda goblin_home, auth_name: "x"
        install.ask_provider = lambda label, role, goblin_providers: (
            "zai" if role == "llm" else "openrouter")
        install.ask_url = lambda *args: "https://api.z.ai/v4"
        install.is_local_embeddings_endpoint = lambda base_url: False
        install.load_catalog = lambda *args: None
        install.ask_model_search = lambda *args: "m"
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()) as errors:
            with self.assertRaises(SystemExit):
                install.prompt_answers(Path("/nowhere"))
        self.assertIn("openrouter", errors.getvalue())


class SecretFileTest(unittest.TestCase):
    def test_mode_600_and_content(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "secrets.env"
            write_file_atomic(path, "K=v\n", 0o600)
            self.assertEqual(path.read_text(), "K=v\n")
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertFalse(list(path.parent.glob(".secrets.env.*.tmp")),
                             "tmp file must not survive")

    def test_overwrite_keeps_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "secrets.env"
            write_file_atomic(path, "K=old\n", 0o600)
            write_file_atomic(path, "K=new\n", 0o600)
            self.assertEqual(path.read_text(), "K=new\n")
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)


class InstallAssetsTest(unittest.TestCase):
    def seed_memory_dir(self, root: Path, with_embed: bool = True) -> Path:
        memory_dir = root / "src"
        memory_dir.mkdir()
        (memory_dir / "goblin-memory-api.container").write_text("[Container]\n")
        (memory_dir / "goblin-memory.network").write_text("[Network]\n")
        (memory_dir / "start.py").write_text("x = 1\n")
        (memory_dir / "healthcheck.py").write_text("x = 1\n")
        units = list(install.WATCH_UNITS)
        if with_embed:
            units += install.EMBED_UNITS
        for name in units:
            (memory_dir / name).write_text("[Unit]\n")
        return memory_dir

    def test_embed_units_absent_without_switch_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            memory_dir = self.seed_memory_dir(root)
            user_unit_dir = root / "user-units"
            installed = install_assets(memory_dir, root / "systemd",
                                       root / "cfg", user_unit_dir)
            for name in install.EMBED_UNITS:
                self.assertFalse((user_unit_dir / name).exists())
            self.assertFalse(
                any(path.name in install.EMBED_UNITS for path in installed))

    def test_embed_units_installed_with_valid_switch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            memory_dir = self.seed_memory_dir(root)
            cfg_dir = root / "cfg"
            cfg_dir.mkdir()
            (cfg_dir / "embed-relay.env").write_text(EmbedRelayEnvTest.VALID)
            user_unit_dir = root / "user-units"
            installed = install_assets(memory_dir, root / "systemd",
                                       cfg_dir, user_unit_dir)
            for name in install.EMBED_UNITS:
                dst = user_unit_dir / name
                self.assertTrue(dst.is_file(), name)
                self.assertEqual(stat.S_IMODE(dst.stat().st_mode), 0o644)
                self.assertIn(dst, installed)

    def test_invalid_switch_fails_before_copying_embed_units(self) -> None:
        bad_files = (
            "GOBLIN_EMBED_RELAY_ADDR=not-an-ip\nGOBLIN_EMBED_MODEL=m\n",
            "GOBLIN_EMBED_RELAY_ADDR=0.0.0.0\nGOBLIN_EMBED_MODEL=m\n",
            "GOBLIN_EMBED_RELAY_ADDR=100.64.0.1\n",
            "GOBLIN_EMBED_RELAY_ADDR=100.64.0.1\n"
            "GOBLIN_EMBED_RELAY_ADDR=100.64.0.2\nGOBLIN_EMBED_MODEL=m\n",
        )
        for bad in bad_files:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                memory_dir = self.seed_memory_dir(root)
                cfg_dir = root / "cfg"
                cfg_dir.mkdir()
                (cfg_dir / "embed-relay.env").write_text(bad)
                user_unit_dir = root / "user-units"
                with self.assertRaises(SystemExit):
                    install_assets(memory_dir, root / "systemd",
                                   cfg_dir, user_unit_dir)
                for name in install.EMBED_UNITS:
                    self.assertFalse((user_unit_dir / name).exists(), name)

    def test_copies_quadlet_guard_and_watch_with_modes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            memory_dir = Path(tmp) / "src"
            systemd_dir = Path(tmp) / "systemd"
            cfg_dir = Path(tmp) / "cfg"
            user_unit_dir = Path(tmp) / "user-units"
            memory_dir.mkdir()
            (memory_dir / "goblin-memory-api.container").write_text("[Container]\n")
            (memory_dir / "goblin-memory.network").write_text("[Network]\n")
            (memory_dir / "start.py").write_text("x = 1\n")
            (memory_dir / "healthcheck.py").write_text("x = 1\n")
            for name in install.WATCH_UNITS:
                (memory_dir / name).write_text("[Unit]\n")
            installed = install_assets(memory_dir, systemd_dir, cfg_dir, user_unit_dir)
            names = {p.name for p in installed}
            self.assertEqual(names, {"goblin-memory-api.container",
                                     "goblin-memory.network", "start.py",
                                     "healthcheck.py",
                                     *install.WATCH_UNITS})
            for path in installed:
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o644)
            self.assertEqual(stat.S_IMODE(systemd_dir.stat().st_mode), 0o700)
            # Watch units are plain user units, not Quadlet assets — they
            # must land in the systemd user dir where timers can be enabled.
            self.assertTrue((user_unit_dir / "goblin-memory-watch.timer").is_file())

    def test_refresh_keeps_operator_edited_quadlets(self) -> None:
        # Review finding: refresh_assets re-copied shipped Quadlets over
        # installed ones — destroying exactly the TimeoutStartSec edit
        # the health-gate failure message tells the operator to make.
        # A refresh must deliver new assets without touching files
        # already at the destination.
        with tempfile.TemporaryDirectory() as tmp:
            memory_dir = Path(tmp) / "src"
            systemd_dir = Path(tmp) / "systemd"
            cfg_dir = Path(tmp) / "cfg"
            user_unit_dir = Path(tmp) / "user-units"
            memory_dir.mkdir()
            (memory_dir / "goblin-memory-api.container").write_text("[Container]\n")
            (memory_dir / "goblin-memory.network").write_text("[Network]\n")
            (memory_dir / "start.py").write_text("x = 1\n")
            (memory_dir / "healthcheck.py").write_text("x = 1\n")
            for name in install.WATCH_UNITS:
                (memory_dir / name).write_text("[Unit]\n")
            systemd_dir.mkdir()
            edited = systemd_dir / "goblin-memory-api.container"
            edited.write_text("[Container]\nPod=goblin-memory.pod\nTimeoutStartSec=900\n")
            with contextlib.redirect_stdout(io.StringIO()) as out:
                installed = install_assets(memory_dir, systemd_dir, cfg_dir,
                                           user_unit_dir,
                                           skip_existing_quadlets=True)
            self.assertIn("TimeoutStartSec=900", edited.read_text())
            self.assertNotIn(edited, installed)
            self.assertIn("not overwritten", out.getvalue())
            names = {p.name for p in installed}
            self.assertEqual(names, {"goblin-memory.network", "start.py",
                                     "healthcheck.py",
                                     *install.WATCH_UNITS})
            # Fresh-install overwrite semantics stay: without the skip
            # flag the shipped file wins, so deleting a Quadlet before a
            # reinstall remains the reset path.
            install_assets(memory_dir, systemd_dir, cfg_dir, user_unit_dir)
            self.assertEqual(edited.read_text(), "[Container]\n")

    def test_missing_watch_asset_fails_loud(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            memory_dir = Path(tmp) / "src"
            memory_dir.mkdir()
            (memory_dir / "goblin-memory-api.container").write_text("[Container]\n")
            with self.assertRaises(SystemExit):
                install_assets(memory_dir, Path(tmp) / "systemd",
                               Path(tmp) / "cfg", Path(tmp) / "user-units")

    def test_missing_start_or_healthcheck_asset_fails_loud(self) -> None:
        # A broken checkout must fail with the named asset, not a raw
        # FileNotFoundError traceback — same contract as the watch units.
        with tempfile.TemporaryDirectory() as tmp:
            memory_dir = Path(tmp) / "src"
            systemd_dir = Path(tmp) / "systemd"
            cfg_dir = Path(tmp) / "cfg"
            user_unit_dir = Path(tmp) / "user-units"
            memory_dir.mkdir()
            (memory_dir / "goblin-memory-api.container").write_text("[Container]\n")
            (memory_dir / "goblin-memory.network").write_text("[Network]\n")
            for name in install.WATCH_UNITS:
                (memory_dir / name).write_text("[Unit]\n")
            # start.py missing: nothing may land in cfg.
            (memory_dir / "healthcheck.py").write_text("x = 1\n")
            with self.assertRaises(SystemExit):
                install_assets(memory_dir, systemd_dir, cfg_dir, user_unit_dir)
            self.assertFalse((cfg_dir / "healthcheck.py").exists())
            # healthcheck.py missing: start.py copies first and stays.
            (memory_dir / "start.py").write_text("x = 1\n")
            (memory_dir / "healthcheck.py").unlink()
            with self.assertRaises(SystemExit):
                install_assets(memory_dir, systemd_dir, cfg_dir, user_unit_dir)
            self.assertTrue((cfg_dir / "start.py").is_file())

    def test_manual_recovery_commands_are_actionable(self) -> None:
        commands = install.manual_recovery_commands()
        self.assertEqual(len(commands), 3)
        for name in install.WATCH_UNITS:
            self.assertIn(name, commands[0])
        self.assertIn(str(install.USER_UNIT_DIR), commands[0])
        self.assertIn("goblin-memory-api.container", commands[1])
        self.assertIn("[Install]", commands[1])
        self.assertIn("WantedBy=default.target", commands[1])
        self.assertNotIn("ln -s", "\n".join(commands))
        self.assertIn("daemon-reload", commands[2])
        self.assertIn(install.WATCH_TIMER, commands[2])


class BootActivationTest(unittest.TestCase):
    def test_loaded_wants_requires_exact_unit_name(self) -> None:
        for output, expected in (
            (f"other.service {install.API_UNIT}\n", True),
            (f"{install.API_UNIT}.extra\n", False),
            ("", False),
        ):
            with self.subTest(output=output):
                result = subprocess.CompletedProcess(["systemctl"], 0, output, "")
                with patch("install.subprocess.run", return_value=result):
                    self.assertEqual(install.api_boot_hook_present(), expected)

    def test_unreadable_wants_fails_loudly(self) -> None:
        result = subprocess.CompletedProcess(["systemctl"], 1, "", "synthetic failure")
        with patch("install.subprocess.run", return_value=result):
            with self.assertRaises(SystemExit):
                install.api_boot_hook_present()

    def test_self_referential_link_is_not_reported_as_boot_activation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            user_units = Path(tmp) / "user-units"
            wants = user_units / "default.target.wants"
            wants.mkdir(parents=True)
            (wants / install.API_UNIT).symlink_to(install.API_UNIT)
            result = subprocess.CompletedProcess(["systemctl"], 0, "", "")
            with (
                patch.object(install, "USER_UNIT_DIR", user_units),
                patch("install.subprocess.run", return_value=result),
                patch("install.urlrequest.urlopen", side_effect=urllib.error.URLError("offline")),
                contextlib.redirect_stdout(io.StringIO()) as output,
            ):
                install.existing_install_status()
            self.assertIn("MISSING", output.getvalue())
            self.assertNotIn("✓ present", output.getvalue())

    def test_real_quadlet_generator_creates_resolvable_boot_link(self) -> None:
        candidates = (
            Path("/usr/lib/systemd/system-generators/podman-system-generator"),
            Path("/usr/libexec/podman/quadlet"),
        )
        generator = next((path for path in candidates if path.is_file()), None)
        if generator is None:
            self.skipTest("Quadlet generator not installed")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "source"
            generated = root / "generated"
            source.mkdir()
            generated.mkdir()
            # Exercise the shipped activation declaration with no containers
            # or credentials: the real generator only writes unit files. The
            # pod, db and volume come along — the api references them via Pod=.
            for name in ("goblin-memory-api.container", "goblin-memory-db.container",
                         "goblin-memory.pod", "goblin-memory.network",
                         "goblin-memory-db.volume"):
                (source / name).write_text(
                    (install.MEMORY_DIR / name).read_text())
            result = subprocess.run(
                [str(generator), "--user", str(generated)],
                env={**os.environ, "QUADLET_UNIT_DIRS": str(source)},
                text=True, capture_output=True, timeout=30,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            link = generated / "default.target.wants" / install.API_UNIT
            self.assertTrue(link.is_symlink())
            self.assertEqual(link.resolve(strict=True), generated / install.API_UNIT)


class CreateBankTest(unittest.TestCase):
    """Bank creation must seed retain_mission with the canonical
    extraction text, not the typed (reflection) mission — extraction
    reads retain_mission and Goblin never calls reflect(). urlopen is
    faked at the module edge; no network."""

    class _Resp:
        status = 200

        def __init__(self, body: bytes = b"") -> None:
            self._body = body

        def __enter__(self) -> "CreateBankTest._Resp":
            return self

        def __exit__(self, *exc: object) -> None:
            pass

        def read(self) -> bytes:
            return self._body

    def setUp(self) -> None:
        self.calls: list[tuple[str, str, object]] = []
        urlopen_patch = patch.object(urlrequest, "urlopen", self.fake)
        urlopen_patch.start()
        self.addCleanup(urlopen_patch.stop)

    def fake(self, request: urlrequest.Request, timeout: int = 0) -> "CreateBankTest._Resp":
        assert isinstance(request.data, bytes)
        self.calls.append((request.get_method(), request.full_url,
                           json.loads(request.data)))
        return self._Resp()

    def test_creates_and_patches_retain_mission(self) -> None:
        install.create_bank("goblin", "synthetic mission")
        self.assertEqual(
            self.calls,
            [
                ("PUT", f"{install.MEMORY_API_URL}/v1/default/banks/goblin",
                 {"mission": "synthetic mission"}),
                ("PATCH", f"{install.MEMORY_API_URL}/v1/default/banks/goblin/config",
                 {"updates": {
                     "retain_mission": install.DEFAULT_RETAIN_MISSION,
                     "observations_mission": install.DEFAULT_OBSERVATIONS_MISSION,
                 }}),
            ],
        )

    def test_default_install_gets_the_stricter_retain_text(self) -> None:
        # The defaults a fresh install actually flows (prompt_bank's Enter
        # path): reflection gets DEFAULT_MISSION, extraction gets the
        # operator-approved stricter text — never the generic mission.
        install.create_bank("goblin", install.DEFAULT_MISSION)
        put_method, _, put_body = self.calls[0]
        patch_body = self.calls[1][2]
        assert isinstance(patch_body, dict)
        updates = patch_body["updates"]
        self.assertEqual(put_method, "PUT")
        self.assertEqual(put_body, {"mission": install.DEFAULT_MISSION})
        self.assertEqual(updates["retain_mission"],
                         install.DEFAULT_RETAIN_MISSION)
        self.assertNotEqual(install.DEFAULT_RETAIN_MISSION,
                            install.DEFAULT_MISSION)

    def test_retain_mission_is_the_operator_approved_draft(self) -> None:
        # The canonical extraction text (docs/memory.md → Environment
        # facts, 2026-11-07): the stricter clauses that keep it from
        # storing greetings or quoted assistant text, plus the English
        # pin. Guards against regressing to a softer default.
        text = install.DEFAULT_RETAIN_MISSION
        for clause in (
            "If nothing qualifies, extract nothing.",
            "including assistant text the operator quotes back",
            "Do not store greetings",
            "Extract every fact in English",
        ):
            self.assertIn(clause, text)

    def fake_409(
        self, config: dict[str, object],
    ) -> contextlib.AbstractContextManager[object]:
        body = json.dumps(
            {"bank_id": "goblin", "config": config, "overrides": {}}).encode()

        def fake(request: urlrequest.Request, timeout: int = 0) -> "CreateBankTest._Resp":
            self.calls.append((request.get_method(), request.full_url, None))
            if request.get_method() == "PUT":
                raise urllib.error.HTTPError(
                    request.full_url, 409, "conflict", Message(), None)
            return self._Resp(body)

        return patch.object(urlrequest, "urlopen", fake)

    def test_existing_bank_never_patched(self) -> None:
        # PUT 409 → a GET to check drift, and nothing else — never a PATCH.
        with self.fake_409({
            "retain_mission": "synthetic mission",
            "observations_mission": install.DEFAULT_OBSERVATIONS_MISSION,
        }):
            install.create_bank("goblin", "synthetic mission")
        self.assertEqual(
            self.calls,
            [
                ("PUT", f"{install.MEMORY_API_URL}/v1/default/banks/goblin", None),
                ("GET", f"{install.MEMORY_API_URL}/v1/default/banks/goblin/config", None),
            ],
        )

    def test_drifted_existing_bank_warns_with_field_and_repair_line(self) -> None:
        stderr = io.StringIO()
        with self.fake_409({
            "retain_mission": "a drifted mission",
            "observations_mission": install.DEFAULT_OBSERVATIONS_MISSION,
        }), contextlib.redirect_stderr(stderr):
            install.create_bank("goblin", "the operator's mission")
        out = stderr.getvalue()
        self.assertIn("WARNING", out)
        self.assertIn("retain_mission", out)
        # The repair line must survive a paste into a shell even though
        # the canonical missions carry apostrophes.
        curl = next(line for line in out.splitlines() if "curl" in line)
        argv = shlex.split(curl)
        self.assertEqual(argv[argv.index("-X") + 1], "PATCH")
        body = json.loads(argv[argv.index("-d") + 1])
        self.assertEqual(body["updates"]["retain_mission"],
                         install.DEFAULT_RETAIN_MISSION)

    def test_goblin_findings_installs_the_round2_missions(self) -> None:
        install.create_bank("goblin", "synthetic mission",
                            goblin_findings=True)
        patch_body = self.calls[1][2]
        assert isinstance(patch_body, dict)
        updates = patch_body["updates"]
        self.assertEqual(updates["retain_mission"],
                         install.FINDINGS_RETAIN_MISSION)
        self.assertEqual(updates["observations_mission"],
                         install.FINDINGS_OBSERVATIONS_MISSION)

    def test_findings_missions_extend_the_canonical_texts(self) -> None:
        # #1147 round 2: the findings missions are the canonical texts
        # plus the round-1 findings rule plus the round-2 additions,
        # verbatim — the default install text never moves.
        self.assertEqual(install.bank_missions(False), (
            install.DEFAULT_RETAIN_MISSION,
            install.DEFAULT_OBSERVATIONS_MISSION))
        self.assertEqual(install.bank_missions(True), (
            install.FINDINGS_RETAIN_MISSION,
            install.FINDINGS_OBSERVATIONS_MISSION))
        anchor = "do not store the assistant's analysis or admissions."
        head, tail = install.DEFAULT_RETAIN_MISSION.split(anchor)
        self.assertTrue(install.FINDINGS_RETAIN_MISSION.startswith(
            head + anchor + install.FINDINGS_RULE))
        self.assertTrue(install.FINDINGS_RETAIN_MISSION.endswith(tail))
        self.assertTrue(install.FINDINGS_OBSERVATIONS_MISSION.startswith(
            install.DEFAULT_OBSERVATIONS_MISSION
            + install.FINDINGS_OBSERVATIONS_RULE))
        for clause in (
            "Date every 'Goblin found' fact by the day Goblin checked "
            "the source, which is the date of this exchange, never by "
            "the date or time of the event described in the finding.",
            "write that event's date in the fact text as the event's "
            "date (for example 'the market on December 12')",
            "a corrected finding may only be stored labelled "
            "'Superseded Goblin finding (checked <source>): <old value> "
            "\u2014 corrected by the operator, current value is "
            "<new value>'.",
        ):
            self.assertIn(clause, install.FINDINGS_RETAIN_MISSION)
        for clause in (
            "Date each 'Goblin found' observation by the day Goblin "
            "checked the source, not by the date of any event it "
            "describes; write an event date inside the text as "
            "'event on <date>'.",
            "the operator's statement is current: do not keep the "
            "contradicted finding as a current observation.",
            "mentioning the earlier finding only as superseded "
            "history, for example 'Superseded: Goblin previously found "
            "<old value> (checked <date>); the operator corrected it "
            "on <date> to <new value>, which is current.'",
            "do not repeat the same finding in more than one "
            "observation.",
        ):
            self.assertIn(clause, install.FINDINGS_OBSERVATIONS_MISSION)

    def test_findings_drift_warns_against_findings_texts(self) -> None:
        stderr = io.StringIO()
        with self.fake_409({
            "retain_mission": install.DEFAULT_RETAIN_MISSION,
            "observations_mission": install.DEFAULT_OBSERVATIONS_MISSION,
        }), contextlib.redirect_stderr(stderr):
            install.create_bank("goblin", "synthetic mission",
                                goblin_findings=True)
        out = stderr.getvalue()
        self.assertIn("WARNING", out)
        curl = next(line for line in out.splitlines() if "curl" in line)
        argv = shlex.split(curl)
        body = json.loads(argv[argv.index("-d") + 1])
        self.assertEqual(body["updates"]["retain_mission"],
                         install.FINDINGS_RETAIN_MISSION)
        stderr2 = io.StringIO()
        with self.fake_409({
            "retain_mission": install.FINDINGS_RETAIN_MISSION,
            "observations_mission": install.FINDINGS_OBSERVATIONS_MISSION,
        }), contextlib.redirect_stderr(stderr2):
            install.create_bank("goblin", "synthetic mission",
                                goblin_findings=True)
        self.assertNotIn("WARNING", stderr2.getvalue())

    def test_matching_existing_bank_warns_nothing(self) -> None:
        stderr = io.StringIO()
        with self.fake_409({
            "retain_mission": install.DEFAULT_RETAIN_MISSION,
            "observations_mission": install.DEFAULT_OBSERVATIONS_MISSION,
        }), contextlib.redirect_stderr(stderr):
            install.create_bank("goblin", "synthetic mission")
        self.assertNotIn("WARNING", stderr.getvalue())


class GoblinSnippetTest(unittest.TestCase):
    def test_snippet_shape(self) -> None:
        snippet = build_goblin_memory_snippet("goblin")
        self.assertIn("baseUrl: 'http://127.0.0.1:8888'", snippet)
        self.assertIn("bankId: 'goblin'", snippet)
        self.assertNotIn("auth", snippet)  # loopback needs none

    def test_bank_id_charset_enforced(self) -> None:
        with self.assertRaises(ValueError):
            build_goblin_memory_snippet("Bad Bank!")


class InsertJson5Test(unittest.TestCase):
    STRICT = '{\n  "model": "x",\n  "logLevel": "debug"\n}\n'
    JSON5 = """// goblin config
{
  model: 'provider/model',
  logLevel: 'debug', // trailing comment
}
"""

    def test_insert_strict_json(self) -> None:
        updated = insert_json5_property(self.STRICT, "  memory: {}", "memory")
        self.assertIn('"logLevel": "debug",\n  memory: {}', updated)
        self.assertTrue(updated.endswith("}\n"))

    def test_insert_json5_preserves_comments_and_trailing_comma(self) -> None:
        updated = insert_json5_property(self.JSON5, "  memory: {\n    bankId: 'goblin',\n  }", "memory")
        self.assertIn("// goblin config", updated)
        self.assertIn("logLevel: 'debug', // trailing comment", updated)
        # Comma precedes the comment, so the property is terminated: the
        # snippet follows with NO new separator (adding one would be
        # swallowed by the comment — see the corruption tests below).
        self.assertIn("// trailing comment\n  memory: {", updated)

    def test_no_double_comma_when_last_property_has_trailing_comma(self) -> None:
        updated = insert_json5_property("{\n  a: 1,\n}\n", "  memory: {}", "memory")
        self.assertNotIn(",,", updated)
        self.assertEqual(updated, "{\n  a: 1,\n  memory: {}\n}\n")

    def test_comment_after_unterminated_value_refused(self) -> None:
        # Proven corruption shape (review B1): no comma before the
        # comment — an appended separator lands inside the comment and
        # the output is invalid JSON5. Refusal is the contract.
        with self.assertRaises(ValueError):
            insert_json5_property(
                "{\n  logLevel: 'debug' // debug | info | warn\n}\n",
                "  memory: {}", "memory")

    def test_own_line_comment_after_unterminated_value_refused(self) -> None:
        with self.assertRaises(ValueError):
            insert_json5_property(
                "{\n  a: 1\n  // note\n}\n", "  memory: {}", "memory")

    def test_url_string_in_last_line_does_not_false_positive(self) -> None:
        # 'https://' inside a quoted string is not a comment; insertion
        # must succeed (over-refusal here would force manual edits on the
        # most common real-world shape).
        config = "{\n  publicUrl: 'https://x.ts.net:8788/'\n}\n"
        updated = insert_json5_property(config, "  memory: {}", "memory")
        self.assertIn("/',\n  memory: {}\n}\n", updated)

    def test_inline_duplicate_key_detected(self) -> None:
        # One-line configs: the line-start regex alone misses these and
        # json5 is last-wins — a silent replace. The inline pattern must
        # catch them.
        with self.assertRaises(ValueError):
            insert_json5_property("{ a: 1, memory: {}, b: 2 }", "  memory: {}", "memory")

    def test_existing_key_rejected(self) -> None:
        with self.assertRaises(ValueError):
            insert_json5_property(self.STRICT, "  x: 1", "model")

    def test_empty_object(self) -> None:
        updated = insert_json5_property("{\n}\n", "  memory: {}", "memory")
        self.assertEqual(updated, "{\n  memory: {}\n}\n")

    def test_real_world_shape_end_to_end(self) -> None:
        # The actual live config shape (unquoted keys, nested object last).
        live = """{
  providers: { zai: { baseUrl: 'https://api.example/v4' } },
  http: {
    port: 8788,
  },
  logLevel: 'debug',
}
"""
        snippet = build_goblin_memory_snippet("goblin")
        updated = insert_json5_property(live, snippet, "memory")
        self.assertIn("logLevel: 'debug',\n  memory: {\n", updated)
        self.assertIn("bankId: 'goblin',\n  }\n}\n", updated)


class PreflightTest(unittest.TestCase):
    """The 8888 bind check: a re-run finds its own API container holding
    the port — an info line, not the 'already in use' WARNING. The socket
    module is faked as a refused bind; the rest of preflight's checks are
    stubbed green so the bind branch is what runs."""

    class _RefusedSocket:
        def __init__(self, *args: object, **kwargs: object) -> None:
            pass

        def __enter__(self) -> "PreflightTest._RefusedSocket":
            return self

        def __exit__(self, *exc: object) -> None:
            pass

        def bind(self, addr: object) -> None:
            raise OSError("address already in use")

    class _SocketModule:
        AF_INET = 2
        SOCK_STREAM = 1

        @staticmethod
        def socket(*args: object) -> "PreflightTest._RefusedSocket":
            return PreflightTest._RefusedSocket()

    def run_preflight(self, probe_stdout: str) -> str:
        install.probe = lambda command: subprocess.CompletedProcess(
            command, 0, probe_stdout, "")
        stderr = io.StringIO()
        patchers: list[contextlib.AbstractContextManager[object]] = [
            patch.object(install.os, "geteuid", lambda: 1000),
            patch.object(install.shutil, "which", lambda cmd: "/usr/bin/podman"),
            patch.object(install, "run",
                         lambda command: subprocess.CompletedProcess(command, 0, "", "")),
            patch.object(install.getpass, "getuser", lambda: "tester"),
            patch.object(Path, "read_text",
                         lambda self, *a, **k: "tester:100000:65536\n"),
            patch.object(install, "socket", self._SocketModule),
            contextlib.redirect_stderr(stderr),
        ]
        with contextlib.ExitStack() as stack:
            for patcher in patchers:
                stack.enter_context(patcher)
            install.preflight()
        return stderr.getvalue()

    def setUp(self) -> None:
        self.real_probe = install.probe
        self.addCleanup(setattr, install, "probe", self.real_probe)

    def test_port_held_by_own_api_container_is_info_not_warning(self) -> None:
        stderr = self.run_preflight("true\n")
        self.assertNotIn("WARNING", stderr)

    def test_port_held_by_something_else_still_warns(self) -> None:
        stderr = self.run_preflight("false\n")
        self.assertIn("WARNING", stderr)
        self.assertIn("8888", stderr)


FAKED = ("preflight", "prompt_answers", "prompt_bank", "ask_yes", "run",
         "http_ok", "probe", "goblin_stable", "create_bank", "wire_goblin",
         "pre_pull_images", "start_stack",
         "managed_secrets", "ensure_secret", "sync_secrets",
         "prune_secrets", "restore_secrets", "apply_secret_block",
         "read_goblin_providers", "auth_command_for",
         "time", "CFG_DIR", "SYSTEMD_DIR",
         "POSTGRES_ENV", "HINDSIGHT_ENV", "main")


class AskModelSearchTest(unittest.TestCase):
    CATALOG = ["openai/gpt-5.3", "voyageai/voyage-4", "voyageai/voyage-4-lite",
               "zai/glm-5.3", "zai/glm-5.3-flash"]

    def run_inputs(self, inputs: list[str], catalog: list[str] | None) -> tuple[str | None, str]:
        import builtins
        feed = iter(inputs)
        original_input = builtins.input

        def fake_input(prompt: object = "") -> str:
            return next(feed)

        builtins.input = fake_input
        try:
            with contextlib.redirect_stdout(io.StringIO()) as output:
                result = install.ask_model_search("model", catalog, "example-model")
        except StopIteration:
            return None, "ran out of inputs"
        finally:
            builtins.input = original_input
        return result, output.getvalue()

    def test_search_then_pick(self) -> None:
        result, output = self.run_inputs(["voyage", "1"], self.CATALOG)
        self.assertEqual(result, "voyageai/voyage-4")
        self.assertIn("1) voyageai/voyage-4\n", output)
        self.assertIn("2) voyageai/voyage-4-lite\n", output)

    def test_typed_pick_becomes_new_search(self) -> None:
        result, output = self.run_inputs(["glm", "voyage-4-lite", "1"], self.CATALOG)
        self.assertEqual(result, "voyageai/voyage-4-lite")
        self.assertIn("1) zai/glm-5.3\n", output)

    def test_exact_catalog_id_at_pick_accepted(self) -> None:
        result, _ = self.run_inputs(["glm", "zai/glm-5.3-flash"], self.CATALOG)
        self.assertEqual(result, "zai/glm-5.3-flash")

    def test_no_match_reprompts(self) -> None:
        result, output = self.run_inputs(["zzzz", "voyage", "2"], self.CATALOG)
        self.assertEqual(result, "voyageai/voyage-4-lite")
        self.assertIn("no models match 'zzzz'", output)

    def test_no_catalog_is_free_text(self) -> None:
        result, output = self.run_inputs(["typed-model"], None)
        self.assertEqual(result, "typed-model")
        self.assertIn("e.g. example-model", output)

    def test_long_match_lists_truncated(self) -> None:
        catalog = [f"vendor/model-{i}" for i in range(25)]
        result, output = self.run_inputs(["model", "1"], catalog)
        self.assertEqual(result, "vendor/model-0")
        self.assertIn("and 15 more", output)


class AskChoiceTest(unittest.TestCase):
    def test_menu_and_prompt_on_separate_lines(self) -> None:
        import builtins
        inputs = iter(["9", "zzz", "2"])
        seen: list[str] = []
        original_input = builtins.input

        def fake_input(prompt: object = "") -> str:
            seen.append(str(prompt))
            return next(inputs)

        builtins.input = fake_input
        try:
            with contextlib.redirect_stdout(io.StringIO()) as output:
                choice = install.ask_choice("provider", ("zai", "openai", "openrouter"))
        finally:
            builtins.input = original_input
        self.assertEqual(choice, "openai")
        # The interactive prompt must be its own line, not glued to the
        # last menu option ("3) openrouter: ").
        self.assertEqual(seen, ["choice [1-3]: ", "choice [1-3]: ", "choice [1-3]: "])
        self.assertIn("  3) openrouter\n", output.getvalue())


class FakeClock:
    """Advances only on sleep(), so api_healthy's bounded poll loops run
    instantly in tests instead of sleeping out their full budget."""

    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


class MainFlowTest(unittest.TestCase):
    """Offline main()/wire_goblin() tests: fake the system edge (run/probe/
    prompts), keep file I/O real. Synthetic values only."""

    def setUp(self) -> None:
        self.saved = {name: getattr(install, name) for name in FAKED}
        self.addCleanup(self._restore)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        install.CFG_DIR = root / "goblin-memory"
        install.SYSTEMD_DIR = root / "systemd"
        install.USER_UNIT_DIR = root / "user-units"
        install.POSTGRES_ENV = install.CFG_DIR / "postgres.env"
        install.HINDSIGHT_ENV = install.CFG_DIR / "hindsight.env"
        # Secret edge off by default (no podman in tests); reconfigure
        # tests re-stub with a managed set via stub_secret_edge().
        self.stub_secret_edge()
        self.goblin_home = root / "goblin"
        self.goblin_home.mkdir()
        (self.goblin_home / "goblin.json5").write_text(
            "{\n  model: 'zai/m',\n  logLevel: 'debug',\n}\n")

    def _restore(self) -> None:
        for name, value in self.saved.items():
            setattr(install, name, value)

    def fake_prompts(self) -> None:
        install.preflight = lambda: None
        install.prompt_answers = lambda goblin_home: synthetic_answers()
        install.prompt_bank = lambda: ("goblin", "synthetic mission")

    def fake_yes(self) -> None:
        install.ask_yes = lambda prompt, default: True

    def stub_secret_edge(self,
                         managed: dict[str, dict[str, str]] | None = None,
                         ) -> dict[str, list[object]]:
        """No real podman in tests: secret ops record calls instead."""
        calls: dict[str, list[object]] = {"created": [], "pruned": [],
                                          "restored": [], "blocked": []}
        install.managed_secrets = lambda: (
            dict(managed) if managed is not None else {})
        install.ensure_secret = lambda spec: calls["created"].append(spec.env_name)
        install.sync_secrets = lambda needed: calls["created"].extend(
            s.env_name for s in needed)
        install.prune_secrets = lambda keep: calls["pruned"].append(set(keep))
        install.restore_secrets = lambda previous: calls["restored"].append(dict(previous))
        install.apply_secret_block = (
            lambda path, env_names: calls["blocked"].append((path, list(env_names))))
        return calls

    def test_fresh_install_writes_no_postgres_env_and_no_keys(self) -> None:
        # The pod-era invariant: the installer produces config files with
        # no credential material at all — password or API key.
        self.fake_prompts()
        self.fake_yes()
        calls = self.stub_secret_edge()
        install.pre_pull_images = lambda: None
        install.start_stack = lambda: None
        install.create_bank = lambda bank_id, mission, **_kw: None
        install.wire_goblin = lambda goblin_home, bank_id: "live"
        with contextlib.redirect_stdout(io.StringIO()):
            install.main(["--goblin-home", str(self.goblin_home)])
        self.assertFalse(install.POSTGRES_ENV.exists(),
                         "there is no postgres.env in a pod install")
        env_text = install.HINDSIGHT_ENV.read_text()
        for line in env_text.splitlines():
            key, _, value = line.partition("=")
            if key.endswith("_API_KEY") or key.endswith("_PASSWORD"):
                self.assertEqual(value, install.LOCAL_EMBED_KEY,
                                 f"{key} must be the sentinel or absent")
        self.assertIn("postgresql://hindsight@127.0.0.1:5432/hindsight",
                      env_text)
        self.assertEqual(calls["created"],
                         [s.env_name for s in needed_secrets(synthetic_answers())])

    def test_fresh_install_warns_on_stray_postgres_env(self) -> None:
        # A leftover from a pre-pod install is dead config, not a blocker:
        # warn the operator and proceed — the password sync problem is
        # gone because there is no password.
        self.fake_prompts()
        self.fake_yes()
        self.stub_secret_edge()
        install.POSTGRES_ENV.parent.mkdir(parents=True)
        install.POSTGRES_ENV.write_text("POSTGRES_PASSWORD=existing\n")
        install.pre_pull_images = lambda: None
        install.start_stack = lambda: None
        install.create_bank = lambda bank_id, mission, **_kw: None
        install.wire_goblin = lambda goblin_home, bank_id: "live"
        with contextlib.redirect_stdout(io.StringIO()) as out:
            install.main(["--goblin-home", str(self.goblin_home)])
        self.assertIn("dead config", out.getvalue())
        self.assertEqual(install.POSTGRES_ENV.read_text(),
                         "POSTGRES_PASSWORD=existing\n",
                         "the warning never touches the file itself")

    def write_partial_install(self) -> None:
        """The state a first install dies in: config written, stack never
        started, bank never created, goblin never wired."""
        install.preflight = lambda: None
        install.HINDSIGHT_ENV.parent.mkdir(parents=True)
        install.HINDSIGHT_ENV.write_text("HINDSIGHT_API_LLM_MODEL=x\n")

    def test_resume_finishes_a_partial_install(self) -> None:
        # Without --resume this box took the status path forever — bank
        # creation and goblin wiring unreachable. Resume runs exactly
        # that tail and never re-prompts keys.
        self.write_partial_install()
        # A partial install past the secret stage has its registrations:
        # an empty managed set means the older crash window instead.
        self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        install.prompt_answers = lambda goblin_home: self.fail(
            "--resume must never re-prompt keys")
        install.prompt_bank = lambda: ("goblin", "synthetic mission")
        install.probe = lambda command: subprocess.CompletedProcess(
            command, 0, "active\n", "")
        banks: list[tuple[str, str]] = []
        wired: list[tuple[Path, str]] = []
        install.create_bank = lambda bank_id, mission, **_kw: banks.append((bank_id, mission))

        def fake_wire(goblin_home: Path, bank_id: str) -> str:
            wired.append((goblin_home, bank_id))
            return "live"

        install.wire_goblin = fake_wire
        pulled: list[bool] = []
        started: list[bool] = []
        install.pre_pull_images = lambda: pulled.append(True)
        install.start_stack = lambda: started.append(True)
        with contextlib.redirect_stdout(io.StringIO()):
            install.main(["--resume", "--goblin-home", str(self.goblin_home)])
        self.assertEqual(banks, [("goblin", "synthetic mission")])
        self.assertEqual(wired, [(self.goblin_home, "goblin")])
        # The stack is already active — no start needed.
        self.assertEqual(pulled, [])
        self.assertEqual(started, [])

    def test_resume_starts_a_down_stack(self) -> None:
        self.write_partial_install()
        self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        install.prompt_bank = lambda: ("goblin", "synthetic mission")
        install.probe = lambda command: subprocess.CompletedProcess(
            command, 0, "inactive\n", "")
        pulled: list[bool] = []
        started: list[bool] = []
        install.pre_pull_images = lambda: pulled.append(True)
        install.start_stack = lambda: started.append(True)
        install.create_bank = lambda bank_id, mission, **_kw: None
        install.wire_goblin = lambda goblin_home, bank_id: "live"
        with contextlib.redirect_stdout(io.StringIO()):
            install.main(["--resume", "--goblin-home", str(self.goblin_home)])
        self.assertEqual(pulled, [True])
        self.assertEqual(started, [True])

    def test_resume_refuses_missing_env_files(self) -> None:
        # Nothing to finish — point at a fresh install rather than
        # writing a database password under the resume flag.
        install.preflight = lambda: None
        with (contextlib.redirect_stdout(io.StringIO()),
              contextlib.redirect_stderr(io.StringIO())):
            with self.assertRaises(SystemExit):
                install.main(["--resume", "--goblin-home", str(self.goblin_home)])

    def test_resume_rejects_contradictory_flags(self) -> None:
        for extra in (["--reconfigure"], ["--no-start"]):
            with contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    install.main(["--resume", *extra])

    # ------------------------------------------------------------------
    # The audited half-install window: a fresh install that dies between
    # writing hindsight.env and its first podman secret registration
    # used to dead-end on every rerun path (hunt-06 F2).

    def crash_a_fresh_install(self, answers: Answers) -> tuple[list[str], str]:
        """Run a fresh install whose FIRST podman secret create fails —
        the crash window: hindsight.env, assets and the Quadlet secret
        block land, zero secrets register. Leaves ensure_secret working
        for the recovery rerun. Returns the recorder of registered
        names and the env text as written."""
        self.fake_prompts()
        install.prompt_answers = lambda goblin_home: answers
        self.fake_yes()
        created: list[str] = []
        first = {"pending": True}

        def failing_first(spec: install.SecretSpec) -> None:
            if first["pending"]:
                first["pending"] = False
                raise SystemExit(1)  # the first podman secret create fails
            created.append(spec.env_name)

        install.ensure_secret = failing_first
        install.managed_secrets = (
            lambda: {name: {"lookup": "synthetic"} for name in created})
        # setUp stubbed the whole secret edge: run the REAL sync_secrets
        # so the failing ensure is actually driven and the crash lands
        # exactly between the env write and the first registration.
        # Everything after the secrets is fail-stubbed: if the crash
        # ever fails to happen, the test fails HERE instead of reaching
        # the system edge (a test once restarted the real goblin unit
        # from exactly that gap).
        install.sync_secrets = self.saved["sync_secrets"]
        install.apply_secret_block = self.saved["apply_secret_block"]
        install.pre_pull_images = lambda: self.fail(
            "the crash must happen before any image pull")
        install.start_stack = lambda: self.fail(
            "the crash must happen before the stack starts")
        install.create_bank = lambda bank_id, mission, **_kw: self.fail(
            "the crash must happen before bank creation")
        install.wire_goblin = lambda goblin_home, bank_id: self.fail(
            "the crash must happen before goblin wiring")
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                install.main(["--goblin-home", str(self.goblin_home)])
        self.assertTrue(install.HINDSIGHT_ENV.is_file())
        self.assertEqual(created, [], "the crash must leave zero secrets")
        return created, install.HINDSIGHT_ENV.read_text()

    def stub_registry(self, registry: dict[str, str]) -> None:
        """The provider registry the crashed install was built from."""
        install.read_goblin_providers = lambda goblin_home, repo_root: (
            dict(registry), None)
        install.auth_command_for = (
            lambda goblin_home, auth_name: f"pass-keys get goblin-dev {auth_name}")

    def stub_down_stack_edge(self) -> list[list[str]]:
        """Status-path edge for the recovery rerun: down stack, no boot
        hook yet; every run() command recorded."""
        runs: list[list[str]] = []

        def fake_run(command: list[str], timeout: float = 600,
                 stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            runs.append(command)
            output = f"{install.API_UNIT}\n" if command == BOOT_QUERY else ""
            return subprocess.CompletedProcess(command, 0, output, "")

        install.run = fake_run
        install.probe = lambda command: subprocess.CompletedProcess(
            command, 0, "inactive\n", "")
        install.http_ok = lambda url: False
        return runs

    def test_plain_rerun_converges_a_crashed_fresh_install(self) -> None:
        # Hunt-06 F2: the status path used to only refresh assets and
        # point at a --resume that could not start an API mounting
        # never-created secrets. The plain rerun must converge instead:
        # register the secrets the installed config needs and keep the
        # env file byte-identical.
        created, env_text = self.crash_a_fresh_install(synthetic_answers())
        self.stub_registry({"zai": "ZAI_KEY", "openrouter": "OR_KEY"})
        self.stub_down_stack_edge()
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            install.main(["--goblin-home", str(self.goblin_home)])
        self.assertEqual(
            created, [s.env_name for s in needed_secrets(synthetic_answers())],
            "the registrations the crashed config needs, in its order")
        self.assertEqual(install.HINDSIGHT_ENV.read_text(), env_text,
                         "completion never rewrites the env file")
        quadlet = (install.SYSTEMD_DIR
                    / "goblin-memory-api.container").read_text()
        for name in created:
            self.assertIn(f"Secret={name},type=mount", quadlet)
        self.assertIn("interrupted install", output.getvalue())
        self.assertIn("--resume", output.getvalue(),
                      "the printed continuation is now actionable")

    def test_resume_converges_a_crashed_fresh_install(self) -> None:
        # The other dead end: --resume went straight to start_stack and
        # failed on the Quadlet's never-created secret mounts. It now
        # completes the registration first, then finishes the install —
        # still without re-prompting keys.
        created, env_text = self.crash_a_fresh_install(synthetic_answers())
        self.stub_registry({"zai": "ZAI_KEY", "openrouter": "OR_KEY"})
        install.prompt_answers = lambda goblin_home: self.fail(
            "--resume must never re-prompt keys")
        install.prompt_bank = lambda: ("goblin", "synthetic mission")
        install.probe = lambda command: subprocess.CompletedProcess(
            command, 0, "inactive\n", "")
        install.pre_pull_images = lambda: None
        started: list[bool] = []
        install.start_stack = lambda: started.append(True)
        banks: list[tuple[str, str]] = []
        install.create_bank = lambda bank_id, mission, **_kw: banks.append((bank_id, mission))
        install.wire_goblin = lambda goblin_home, bank_id: "live"
        with contextlib.redirect_stdout(io.StringIO()):
            install.main(["--resume", "--goblin-home", str(self.goblin_home)])
        self.assertEqual(
            created, [s.env_name for s in needed_secrets(synthetic_answers())])
        self.assertEqual(install.HINDSIGHT_ENV.read_text(), env_text)
        self.assertEqual(started, [True])
        self.assertEqual(banks, [("goblin", "synthetic mission")])

    def test_recovery_honors_the_local_embeddings_sentinel(self) -> None:
        # A local-embeddings env carries the sentinel where a remote key
        # would be: recovery registers the LLM secret only, and never
        # needs the embeddings provider's registry entry.
        answers = synthetic_answers(
            emb_provider="openai", emb_base_url="http://100.64.0.1:11435/v1",
            emb_model="embeddinggemma", local_embeddings=True)
        created, env_text = self.crash_a_fresh_install(answers)
        self.assertIn(f"HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY="
                      f"{install.LOCAL_EMBED_KEY}", env_text)
        self.stub_registry({"zai": "ZAI_KEY"})
        self.stub_down_stack_edge()
        with contextlib.redirect_stdout(io.StringIO()):
            install.main(["--goblin-home", str(self.goblin_home)])
        self.assertEqual(created, ["HINDSIGHT_API_LLM_API_KEY"])
        self.assertEqual(install.HINDSIGHT_ENV.read_text(), env_text)

    def test_recovery_refuses_when_the_registry_cannot_serve_the_config(self) -> None:
        # Unrecoverable half-install: the registry that produced the
        # crashed install no longer knows the provider. Refuse loud and
        # mutate nothing — spec reconstruction precedes every write.
        created, env_text = self.crash_a_fresh_install(synthetic_answers())
        self.stub_registry({})
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            with self.assertRaises(SystemExit):
                install.main(["--goblin-home", str(self.goblin_home)])
        self.assertIn("not in goblin's provider registry", errors.getvalue())
        self.assertEqual(created, [])
        self.assertEqual(install.HINDSIGHT_ENV.read_text(), env_text)

    def test_reconfigure_rewrites_env_and_resyncs_secrets(self) -> None:
        self.fake_prompts()
        calls = self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        install.HINDSIGHT_ENV.parent.mkdir(parents=True)
        install.HINDSIGHT_ENV.write_text(
            f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"
            "HINDSIGHT_API_LLM_MODEL=old\n")
        restarts: list[list[str]] = []
        runs: list[list[str]] = []

        def fake_probe(command: list[str]) -> subprocess.CompletedProcess[str]:
            restarts.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        def fake_run(command: list[str], timeout: float = 600,
                 stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            runs.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.probe = fake_probe
        install.run = fake_run
        install.http_ok = lambda url: True
        install.main(["--reconfigure"])
        env = install.HINDSIGHT_ENV.read_text()
        self.assertIn("HINDSIGHT_API_LLM_MODEL=operator-llm", env)
        self.assertIn("postgresql://hindsight@127.0.0.1:5432/hindsight", env)
        self.assertNotIn("API_KEY=", env)
        self.assertEqual(restarts, [["systemctl", "--user", "restart", install.API_UNIT]])
        self.assertIn("HINDSIGHT_API_LLM_API_KEY", calls["created"])
        self.assertEqual(calls["blocked"],
                         [(install.SYSTEMD_DIR / "goblin-memory-api.container",
                           [s.env_name for s in needed_secrets(synthetic_answers())])])
        # A reconfigure on an existing box must also refresh the assets
        # (watch units) and bring the timer live — fresh-install parity.
        self.assertIn(["systemctl", "--user", "daemon-reload"], runs)
        self.assertIn(["systemctl", "--user", "enable", "--now",
                       install.WATCH_TIMER], runs)
        self.assertTrue((install.USER_UNIT_DIR / install.WATCH_TIMER).is_file())

    def check_installed_guard(self, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
        # Load the on-disk guard, not install.validate: the container sees
        # the installed file, which may lag behind the installer's source.
        return subprocess.run(
            [sys.executable, "-c",
             "import json, runpy, sys; "
             "runpy.run_path(sys.argv[1])['validate'](json.load(sys.stdin))",
             str(install.CFG_DIR / "start.py")],
            input=json.dumps(env), text=True, capture_output=True, check=False,
        )

    def run_baseline_upgrade(self, failure: str | None = None) -> None:
        self.fake_prompts()
        answers = synthetic_answers(
            emb_provider="openai", emb_base_url="http://100.64.0.1:11435/v1",
            emb_model="embeddinggemma", local_embeddings=True)
        install.prompt_answers = lambda goblin_home: answers
        self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        install.CFG_DIR.mkdir(parents=True)
        previous_env = build_hindsight_env(synthetic_answers())
        previous_text = render_env_file(previous_env)
        write_file_atomic(install.HINDSIGHT_ENV, previous_text, 0o640)
        guard_path = install.CFG_DIR / "start.py"
        shipped_guard = (install.MEMORY_DIR / "start.py").read_text()
        # The baseline profile had the same required keys, but no optional
        # prefix allowance. Reproduce that installed-file contract offline.
        self.assertIn(" | FIXED.keys() | OPTIONAL", shipped_guard)
        guard_path.write_text(
            shipped_guard.replace(" | FIXED.keys() | OPTIONAL", " | FIXED.keys()"))
        new_env = build_hindsight_env(answers)
        previous_runtime = dict(previous_env,
                                HINDSIGHT_API_LLM_API_KEY="synthetic",
                                HINDSIGHT_API_EMBEDDINGS_OPENROUTER_API_KEY="synthetic")
        self.assertEqual(self.check_installed_guard(previous_runtime).returncode, 0)
        new_runtime = dict(new_env, HINDSIGHT_API_LLM_API_KEY="synthetic")
        rejected = self.check_installed_guard(new_runtime)
        self.assertNotEqual(rejected.returncode, 0)
        self.assertIn("unsupported override", rejected.stderr)
        restarted_envs: list[dict[str, str]] = []
        runs: list[list[str]] = []

        def fake_probe(command: list[str]) -> subprocess.CompletedProcess[str]:
            if command == ["systemctl", "--user", "daemon-reload"]:
                return subprocess.CompletedProcess(command, 0, "", "")
            self.assertEqual(command, ["systemctl", "--user", "restart", install.API_UNIT])
            env = dict(line.split("=", 1)
                       for line in install.HINDSIGHT_ENV.read_text().splitlines())
            restarted_envs.append(env)
            # The container's env is the file PLUS the mounted secrets;
            # the on-disk guard must accept that union.
            runtime = dict(env, HINDSIGHT_API_LLM_API_KEY="synthetic")
            if env.get("HINDSIGHT_API_EMBEDDINGS_PROVIDER") == "openrouter":
                runtime["HINDSIGHT_API_EMBEDDINGS_OPENROUTER_API_KEY"] = "synthetic"
            checked = self.check_installed_guard(runtime)
            self.assertEqual(checked.returncode, 0, checked.stderr)
            if failure == "restart" and len(restarted_envs) == 1:
                return subprocess.CompletedProcess(command, 1, "", "synthetic restart failure")
            return subprocess.CompletedProcess(command, 0, "", "")

        def fake_run(command: list[str], timeout: float = 600,
                 stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            runs.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.probe = fake_probe
        install.run = fake_run
        install.http_ok = lambda url: (failure != "health" or
                                      install.HINDSIGHT_ENV.read_text() == previous_text)
        setattr(install, "time", FakeClock())
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()) as errors:
            if failure is None:
                install.main(["--reconfigure"])
            else:
                with self.assertRaises(SystemExit):
                    install.main(["--reconfigure"])
        self.assertEqual(guard_path.read_text(), shipped_guard)
        self.assertEqual(stat.S_IMODE(guard_path.stat().st_mode), 0o644)
        if failure is None:
            self.assertEqual(restarted_envs, [new_env])
            self.assertEqual(install.HINDSIGHT_ENV.read_text(), render_env_file(new_env))
            self.assertIn(["systemctl", "--user", "enable", "--now", install.WATCH_TIMER], runs)
        else:
            self.assertEqual(restarted_envs, [new_env, previous_env])
            self.assertEqual(install.HINDSIGHT_ENV.read_text(), previous_text)
            self.assertEqual(stat.S_IMODE(install.HINDSIGHT_ENV.stat().st_mode), 0o640)
            self.assertIn("verified the API is healthy again", errors.getvalue())
            self.assertNotIn(
                ["systemctl", "--user", "enable", "--now", install.WATCH_TIMER],
                runs, "failed upgrade must not enable the watcher")

    def test_baseline_upgrade_installs_guard_before_restart(self) -> None:
        self.run_baseline_upgrade()

    def test_baseline_upgrade_restores_env_after_restart_failure(self) -> None:
        self.run_baseline_upgrade("restart")

    def test_baseline_upgrade_restores_env_after_health_failure(self) -> None:
        self.run_baseline_upgrade("health")

    def test_reconfigure_restores_previous_env_when_restart_fails(self) -> None:
        # A restart command failure must not leave the new (untested) env
        # installed over a working stack's config.
        self.fake_prompts()
        calls = self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        install.HINDSIGHT_ENV.parent.mkdir(parents=True)
        install.HINDSIGHT_ENV.write_text(
            f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"
            "HINDSIGHT_API_LLM_MODEL=old\n")
        failed = subprocess.CompletedProcess([], 1, "", "unit not found")
        commands: list[list[str]] = []

        def fake_probe(command: list[str]) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            if command == ["systemctl", "--user", "restart", install.API_UNIT]:
                return failed
            return subprocess.CompletedProcess(command, 0, "", "")

        install.probe = fake_probe
        install.http_ok = lambda url: True
        errors = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(errors):
            with self.assertRaises(SystemExit):
                install.main(["--reconfigure"])
        self.assertEqual(install.HINDSIGHT_ENV.read_text(),
                         f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"
                         "HINDSIGHT_API_LLM_MODEL=old\n",
                         "previous env must be restored")
        self.assertEqual(
            calls["restored"],
            [{"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}}],
            "rollback must restore the prior secret registrations")
        restarts = [c for c in commands
                    if c == ["systemctl", "--user", "restart", install.API_UNIT]]
        self.assertEqual(len(restarts), 2,
                         "rollback must restart the restored (previous) config")
        self.assertIn("restored the previous hindsight.env", errors.getvalue())

    def test_reconfigure_restores_previous_env_when_never_healthy(self) -> None:
        # Structurally valid config (passes the launch guard) that the API
        # still refuses to serve: restore and verify the old stack.
        self.fake_prompts()
        self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        install.HINDSIGHT_ENV.parent.mkdir(parents=True)
        install.HINDSIGHT_ENV.write_text(
            f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"
            "HINDSIGHT_API_LLM_MODEL=old\n")
        ok = subprocess.CompletedProcess([], 0, "", "")
        commands: list[list[str]] = []

        def fake_probe(command: list[str]) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            return ok

        install.probe = fake_probe
        install.http_ok = lambda url: False
        # setattr, not assignment: `time` is an imported module, and mypy
        # flags rebinding those directly. The clock runs api_healthy's
        # 120s budget instantly.
        setattr(install, "time", FakeClock())
        errors = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(errors):
            with self.assertRaises(SystemExit):
                install.main(["--reconfigure"])
        self.assertEqual(install.HINDSIGHT_ENV.read_text(),
                         f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"
                         "HINDSIGHT_API_LLM_MODEL=old\n")
        restarts = [c for c in commands
                    if c == ["systemctl", "--user", "restart", install.API_UNIT]]
        self.assertEqual(len(restarts), 2,
                         "rollback restarts the prior config")
        self.assertIn("did NOT recover", errors.getvalue())

    def test_reconfigure_refuses_a_pre_pod_install_before_prompting(self) -> None:
        # Env file but no registered secrets = a password-era install;
        # reconfigure would half-migrate it. Refuse before any prompt.
        asked = {"prompts": False}

        def fake_answers(goblin_home: Path) -> Answers:
            asked["prompts"] = True
            return synthetic_answers()

        install.preflight = lambda: None
        install.prompt_answers = fake_answers
        install.HINDSIGHT_ENV.parent.mkdir(parents=True)
        install.HINDSIGHT_ENV.write_text(
            f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"
            "HINDSIGHT_API_LLM_MODEL=old\n")
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            with self.assertRaises(SystemExit):
                install.main(["--reconfigure"])
        self.assertFalse(asked["prompts"], "must fail before collecting answers")
        self.assertIn("pod-era", errors.getvalue())

    def test_reconfigure_rejects_no_start(self) -> None:
        with self.assertRaises(SystemExit):
            install.main(["--reconfigure", "--no-start"])

    def existing_stack(self) -> None:
        install.preflight = lambda: None
        install.HINDSIGHT_ENV.parent.mkdir(parents=True, exist_ok=True)
        install.HINDSIGHT_ENV.write_text(
            f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"
            "HINDSIGHT_API_LLM_MODEL=old\n")

    def run_existing(self, api_state: str, argv: list[str]) -> list[list[str]]:
        """Run main() over an existing install; probe reports api_state
        for every is-active query (the API unit's is what gates the
        watch-timer enable). Captures run() commands — never real ones."""
        runs: list[list[str]] = []
        install.probe = lambda command: subprocess.CompletedProcess(
            command, 0, f"{api_state}\n", "")
        install.http_ok = lambda url: True

        def fake_run(command: list[str], timeout: float = 600,
                 stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            runs.append(command)
            output = f"{install.API_UNIT}\n" if command == BOOT_QUERY else ""
            return subprocess.CompletedProcess(command, 0, output, "")

        install.run = fake_run
        with contextlib.redirect_stdout(io.StringIO()):
            install.main(argv)
        return runs

    def test_existing_install_refreshes_assets_and_enables_watch(self) -> None:
        # Review finding: install_assets ran only on a fresh install, so
        # re-running on an existing box left the health watcher inactive
        # forever. Stack up → copy + reload + timer live.
        self.existing_stack()
        # A complete install has its secrets registered; an empty
        # managed set is the interrupted-install crash window instead.
        self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        runs = self.run_existing("active", [])
        self.assertEqual(runs, [BOOT_QUERY,
                               ["systemctl", "--user", "daemon-reload"],
                                ["systemctl", "--user", "enable", "--now",
                                 install.WATCH_TIMER]])
        for name in install.WATCH_UNITS:
            self.assertTrue((install.USER_UNIT_DIR / name).is_file(),
                            f"{name} must land in the user unit dir")

    def test_existing_install_preserves_operator_edited_quadlet(self) -> None:
        # Review finding: the status-path refresh re-copied shipped
        # Quadlets over installed ones — destroying the TimeoutStartSec
        # raise the health-gate failure message tells the operator to
        # make by hand.
        self.existing_stack()
        self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        install.SYSTEMD_DIR.mkdir(parents=True, exist_ok=True)
        edited = install.SYSTEMD_DIR / "goblin-memory-api.container"
        edited.write_text("[Container]\nPod=goblin-memory.pod\nTimeoutStartSec=900\n")
        self.run_existing("active", [])
        self.assertIn("TimeoutStartSec=900", edited.read_text())
        self.assertTrue(
            (install.SYSTEMD_DIR / "goblin-memory-db.container").is_file(),
            "Quadlets missing at the destination must still be delivered")

    def test_existing_install_skips_watch_enable_when_stack_down(self) -> None:
        # A stopped stack is a deliberate operator choice: assets and
        # reload only, no enable.
        self.existing_stack()
        self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        runs = self.run_existing("inactive", [])
        self.assertEqual(runs, [BOOT_QUERY, ["systemctl", "--user", "daemon-reload"]])

    def test_existing_install_respects_no_start(self) -> None:
        self.existing_stack()
        self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        runs = self.run_existing("active", ["--no-start"])
        self.assertEqual(runs, [BOOT_QUERY, ["systemctl", "--user", "daemon-reload"]])

    def run_existing_expect_refusal(self, argv: list[str]) -> tuple[
            list[list[str]], dict[str, list[object]], str]:
        """Status-path run that must refuse: capture run() commands, the
        secret-edge recorders and the refusal stderr."""
        runs: list[list[str]] = []
        install.probe = lambda command: subprocess.CompletedProcess(
            command, 0, "active\n", "")
        install.http_ok = lambda url: True
        def fake_run(command: list[str], timeout: float = 600,
                 stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            runs.append(command)
            return subprocess.CompletedProcess(
                command, 0,
                f"{install.API_UNIT}\n" if command == BOOT_QUERY else "", "")

        install.run = fake_run
        calls = self.stub_secret_edge()
        errors = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(errors):
            with self.assertRaises(SystemExit):
                install.main(argv)
        return runs, calls, errors.getvalue()

    def test_refresh_refuses_a_password_era_env_before_any_mutation(self) -> None:
        for env_body in (
            "HINDSIGHT_API_DATABASE_URL="
            "postgresql://hindsight:secretpw@127.0.0.1:5432/hindsight\n"
            "HINDSIGHT_API_LLM_MODEL=old\n",
            "HINDSIGHT_API_LLM_MODEL=old\n",
            (f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"
             "HINDSIGHT_API_DATABASE_URL="
             "postgresql://hindsight:secretpw@127.0.0.1:5432/hindsight\n"),
            ("HINDSIGHT_API_DATABASE_URL="
             "postgresql://hindsight:secretpw@127.0.0.1:5432/hindsight\n"
             f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"),
        ):
            with self.subTest(env=env_body):
                self.existing_stack()
                quadlet = install.SYSTEMD_DIR / "goblin-memory-api.container"
                install.SYSTEMD_DIR.mkdir(parents=True, exist_ok=True)
                quadlet.write_text(
                    "[Container]\nPod=goblin-memory.pod\nTimeoutStartSec=900\n")
                install.CFG_DIR.mkdir(parents=True, exist_ok=True)
                guard = install.CFG_DIR / "start.py"
                guard.write_text("# synthetic old guard\n")
                os.chmod(guard, 0o640)
                install.HINDSIGHT_ENV.write_text(env_body)
                for argv in ([], ["--no-start"]):
                    runs, calls, errors = self.run_existing_expect_refusal(argv)
                    self.assertIn("unsupported installed memory stack", errors)
                    self.assertIn("docs/memory.md", errors)
                    self.assertTrue(
                        all(command == BOOT_QUERY for command in runs),
                        f"read-only status probes only — no mutation: {runs}")
                    self.assertEqual(
                        calls["created"] + calls["pruned"] + calls["restored"],
                        [], "refusal must precede every secret mutation")
                    self.assertEqual(quadlet.read_text(),
                                     "[Container]\nPod=goblin-memory.pod\n"
                                     "TimeoutStartSec=900\n")
                    self.assertEqual(guard.read_text(), "# synthetic old guard\n")
                    self.assertEqual(stat.S_IMODE(guard.stat().st_mode), 0o640)
                    self.assertEqual(install.HINDSIGHT_ENV.read_text(), env_body)

    def test_refresh_refuses_a_non_pod_quadlet_before_any_mutation(self) -> None:
        for quadlet_body in ("[Container]\nPublishPort=8888:8888\n",
                             "[Unit]\nPod=goblin-memory.pod\n[Container]\n",
                             "[Container]\nPod=goblin-memory.pod\n"
                             "Pod=goblin-memory.pod\n"):
            with self.subTest(quadlet=quadlet_body):
                self.existing_stack()
                legacy = install.SYSTEMD_DIR / "goblin-memory-api.container"
                install.SYSTEMD_DIR.mkdir(parents=True, exist_ok=True)
                legacy.write_text(quadlet_body)
                guard = install.CFG_DIR / "start.py"
                guard.write_text("# synthetic old guard\n")
                os.chmod(guard, 0o640)
                runs, calls, errors = self.run_existing_expect_refusal([])
                self.assertIn("goblin-memory.pod", errors)
                self.assertTrue(all(command == BOOT_QUERY for command in runs))
                self.assertEqual(calls["created"] + calls["pruned"]
                                 + calls["restored"], [])
                self.assertEqual(legacy.read_text(), quadlet_body)
                self.assertEqual(guard.read_text(), "# synthetic old guard\n")
                self.assertEqual(stat.S_IMODE(guard.stat().st_mode), 0o640)

    def test_refresh_accepts_a_quoted_passwordless_uri(self) -> None:
        self.existing_stack()
        self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        install.HINDSIGHT_ENV.write_text(
            f'HINDSIGHT_API_DATABASE_URL="{install.DATABASE_URL}"\n'
            "HINDSIGHT_API_LLM_MODEL=old\n")
        runs = self.run_existing("inactive", [])
        self.assertEqual(runs, [BOOT_QUERY,
                                ["systemctl", "--user", "daemon-reload"]])

    def test_refresh_assets_refuses_directly_on_a_legacy_stack(self) -> None:
        self.existing_stack()
        install.HINDSIGHT_ENV.write_text(
            "HINDSIGHT_API_DATABASE_URL="
            "postgresql://hindsight:secretpw@127.0.0.1:5432/hindsight\n")
        install.run = lambda command, **kw: self.fail(
            f"refresh must refuse before run(): {command}")
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            with self.assertRaises(SystemExit):
                install.refresh_assets(enable_watch=False)
        self.assertIn("unsupported installed memory stack", errors.getvalue())

    def write_reconfigure_incumbent(self) -> tuple[dict[str, list[object]],
                                                   str, str]:
        """A pod-era incumbent with a full secret/env/Quadlet snapshot to
        roll back onto. Returns the managed map plus the file texts."""
        self.fake_prompts()
        previous_managed = {"HINDSIGHT_API_LLM_API_KEY":
                            {"lookup": "old-lookup", "ttl": "300"}}
        calls = self.stub_secret_edge(previous_managed)
        install.CFG_DIR.mkdir(parents=True, exist_ok=True)
        previous_env = (f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"
                        "HINDSIGHT_API_LLM_MODEL=old\n")
        write_file_atomic(install.HINDSIGHT_ENV, previous_env, 0o640)
        install.SYSTEMD_DIR.mkdir(parents=True, exist_ok=True)
        quadlet = install.SYSTEMD_DIR / "goblin-memory-api.container"
        previous_quadlet = "[Container]\nPod=goblin-memory.pod\nOld=1\n"
        write_file_atomic(quadlet, previous_quadlet, 0o640)
        return calls, previous_env, previous_quadlet

    def assert_rollback_restored(self, calls: dict[str, list[object]],
                                 previous_managed: dict[str, dict[str, str]],
                                 previous_env: str, previous_quadlet: str,
                                 commands: list[list[str]]) -> None:
        quadlet = install.SYSTEMD_DIR / "goblin-memory-api.container"
        self.assertEqual(install.HINDSIGHT_ENV.read_text(), previous_env)
        self.assertEqual(stat.S_IMODE(install.HINDSIGHT_ENV.stat().st_mode), 0o640)
        self.assertEqual(quadlet.read_text(), previous_quadlet)
        self.assertEqual(stat.S_IMODE(quadlet.stat().st_mode), 0o640)
        self.assertEqual(calls["restored"], [dict(previous_managed)])
        self.assertEqual(calls["pruned"], [])
        self.assertNotIn(
            ["systemctl", "--user", "enable", "--now", install.WATCH_TIMER],
            commands, "a failed reconfigure must not reach the success refresh")
        self.assertIn(["systemctl", "--user", "restart", install.API_UNIT],
                      commands)

    def test_reconfigure_daemon_reload_failure_rolls_back_once(self) -> None:
        calls, previous_env, previous_quadlet = self.write_reconfigure_incumbent()
        previous_managed = {"HINDSIGHT_API_LLM_API_KEY":
                            {"lookup": "old-lookup", "ttl": "300"}}
        runs: list[list[str]] = []

        def fake_run(command: list[str], timeout: float = 600,
                 stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            runs.append(command)
            if command == ["systemctl", "--user", "daemon-reload"]:
                raise SystemExit(1)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.run = fake_run
        probes: list[list[str]] = []
        def fake_probe(command: list[str]) -> subprocess.CompletedProcess[str]:
            probes.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.probe = fake_probe
        install.http_ok = lambda url: True
        errors = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(errors):
            with self.assertRaises(SystemExit):
                install.main(["--reconfigure"])
        self.assertIn("daemon-reload", errors.getvalue())
        self.assert_rollback_restored(calls, previous_managed, previous_env,
                                      previous_quadlet, runs + probes)

    def test_reconfigure_second_secret_failure_rolls_back(self) -> None:
        calls, previous_env, previous_quadlet = self.write_reconfigure_incumbent()
        previous_managed = {"HINDSIGHT_API_LLM_API_KEY":
                            {"lookup": "old-lookup", "ttl": "300"}}
        registered: list[str] = []

        def flaky_ensure(spec: install.SecretSpec) -> None:
            registered.append(spec.env_name)
            if len(registered) == 2:
                raise SystemExit(1)

        install.ensure_secret = flaky_ensure
        commands: list[list[str]] = []
        def fake_run(command: list[str], timeout: float = 600,
                 stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.run = fake_run
        def fake_probe(command: list[str]) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.probe = fake_probe
        install.http_ok = lambda url: True
        errors = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(errors):
            with self.assertRaises(SystemExit):
                install.main(["--reconfigure"])
        self.assertIn("secret registration", errors.getvalue())
        self.assert_rollback_restored(calls, previous_managed, previous_env,
                                      previous_quadlet, commands)

    def test_reconfigure_secret_restore_failure_skips_recovery_restart(self) -> None:
        calls, previous_env, previous_quadlet = self.write_reconfigure_incumbent()
        commands: list[list[str]] = []
        def fake_run(command: list[str], timeout: float = 600,
                 stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.run = fake_run
        def fake_probe(command: list[str]) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.probe = fake_probe
        install.http_ok = lambda url: True
        install.ensure_secret = lambda spec: (_ for _ in ()).throw(SystemExit(1))
        def broken_restore(previous: dict[str, dict[str, str]]) -> None:
            raise SystemExit(1)

        install.restore_secrets = broken_restore
        errors = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(errors):
            with self.assertRaises(SystemExit):
                install.main(["--reconfigure"])
        err = errors.getvalue()
        self.assertIn("secret restoration failed", err)
        self.assertIn("not restarted onto an incomplete rollback", err)
        quadlet = install.SYSTEMD_DIR / "goblin-memory-api.container"
        self.assertEqual(install.HINDSIGHT_ENV.read_text(), previous_env)
        self.assertEqual(quadlet.read_text(), previous_quadlet)
        self.assertNotIn(["systemctl", "--user", "restart", install.API_UNIT],
                         commands,
                         "no restart onto an incomplete restoration")

    def test_reconfigure_rollback_daemon_reload_failure_skips_restart(self) -> None:
        calls, previous_env, previous_quadlet = self.write_reconfigure_incumbent()
        commands: list[list[str]] = []
        def fake_run(command: list[str], timeout: float = 600,
                 stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.run = fake_run
        reload_count = {"n": 0}

        def counting_probe(command: list[str]) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            if command == ["systemctl", "--user", "daemon-reload"]:
                reload_count["n"] += 1
                if reload_count["n"] == 1:
                    return subprocess.CompletedProcess(command, 1, "", "reload err")
            if command == ["systemctl", "--user", "restart", install.API_UNIT]:
                return subprocess.CompletedProcess(command, 1, "", "synthetic")
            return subprocess.CompletedProcess(command, 0, "", "")

        install.probe = counting_probe
        install.http_ok = lambda url: True
        errors = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(errors):
            with self.assertRaises(SystemExit):
                install.main(["--reconfigure"])
        err = errors.getvalue()
        self.assertIn("daemon-reload failed", err)
        self.assertIn("not restarted", err)
        quadlet = install.SYSTEMD_DIR / "goblin-memory-api.container"
        self.assertEqual(install.HINDSIGHT_ENV.read_text(), previous_env)
        self.assertEqual(quadlet.read_text(), previous_quadlet)

    def test_restore_secrets_recreates_previous_and_drops_partials(self) -> None:
        install.restore_secrets = self.saved["restore_secrets"]
        commands: list[list[str]] = []
        def fake_run(command: list[str], timeout: float = 600,
                 stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.run = fake_run
        install.managed_secrets = lambda: {
            "HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"},
            "HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY": {"lookup": "partial"},
        }
        install.restore_secrets(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup", "ttl": "300"}})
        self.assertIn(
            ["podman", "secret", "create", "--replace", "--driver", "shell",
             "--driver-opts", f"lookup=old-lookup,{install.SECRET_DRIVER_TAIL}",
             "HINDSIGHT_API_LLM_API_KEY", "-"],
            commands)
        self.assertIn(["podman", "secret", "rm",
                       "HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY"], commands)

    def write_relay_switch(self) -> None:
        install.CFG_DIR.mkdir(parents=True, exist_ok=True)
        (install.CFG_DIR / "embed-relay.env").write_text(EmbedRelayEnvTest.VALID)

    def test_existing_install_enables_embed_relay_when_switched(self) -> None:
        self.existing_stack()
        self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        self.write_relay_switch()
        runs = self.run_existing("active", [])
        self.assertEqual(runs, [
            BOOT_QUERY,
            ["systemctl", "--user", "daemon-reload"],
            ["systemctl", "--user", "daemon-reload"],
            ["systemctl", "--user", "enable", "--now",
             install.RELAY_UNIT, install.PIN_TIMER],
            ["systemctl", "--user", "enable", "--now", install.WATCH_TIMER]])
        for name in install.EMBED_UNITS:
            self.assertTrue((install.USER_UNIT_DIR / name).is_file(), name)

    def test_reconfigure_enables_relay_before_api_restart(self) -> None:
        # The API test-embeds during init: a switch to local embeddings on
        # reconfigure must have the relay live first.
        self.fake_prompts()
        self.stub_secret_edge(
            {"HINDSIGHT_API_LLM_API_KEY": {"lookup": "old-lookup"}})
        install.HINDSIGHT_ENV.parent.mkdir(parents=True)
        install.HINDSIGHT_ENV.write_text(
            f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"
            "HINDSIGHT_API_LLM_MODEL=old\n")
        self.write_relay_switch()
        commands: list[list[str]] = []

        def record(command: list[str], timeout: float = 600,
               stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.run = record
        install.probe = record
        install.http_ok = lambda url: True
        with contextlib.redirect_stdout(io.StringIO()):
            install.main(["--reconfigure"])
        enable_cmd = ["systemctl", "--user", "enable", "--now",
                      install.RELAY_UNIT, install.PIN_TIMER]
        restart_cmd = ["systemctl", "--user", "restart", install.API_UNIT]
        self.assertIn(enable_cmd, commands)
        self.assertIn(restart_cmd, commands)
        self.assertLess(commands.index(enable_cmd),
                        commands.index(restart_cmd))
        for name in install.EMBED_UNITS:
            self.assertTrue((install.USER_UNIT_DIR / name).is_file(), name)

    def test_fresh_start_enables_relay_before_api_start(self) -> None:
        self.fake_prompts()
        self.fake_yes()
        self.write_relay_switch()
        commands: list[list[str]] = []

        def record(command: list[str], timeout: float = 600,
               stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            output = f"{install.API_UNIT}\n" if command == BOOT_QUERY else ""
            return subprocess.CompletedProcess(command, 0, output, "")

        install.run = record

        def fake_probe(command: list[str]) -> subprocess.CompletedProcess[str]:
            if "is-active" in command:
                return subprocess.CompletedProcess(command, 0, "active\n", "")
            if "inspect" in command:
                return subprocess.CompletedProcess(command, 0, "healthy\n", "")
            if "show" in command:
                return subprocess.CompletedProcess(
                    command, 0, f"Wants={install.API_UNIT}\n", "")
            return subprocess.CompletedProcess(command, 0, "", "")

        install.probe = fake_probe
        install.http_ok = lambda url: True
        install.create_bank = lambda bank_id, mission, **_kw: None
        install.wire_goblin = lambda goblin_home, bank_id: "live"
        with contextlib.redirect_stdout(io.StringIO()):
            install.main(["--goblin-home", str(self.goblin_home)])
        enable_cmd = ["systemctl", "--user", "enable", "--now",
                      install.RELAY_UNIT, install.PIN_TIMER]
        api_start = ["systemctl", "--user", "start", install.API_UNIT]
        self.assertIn(enable_cmd, commands)
        self.assertIn(api_start, commands)
        self.assertLess(commands.index(enable_cmd),
                        commands.index(api_start))
        self.assertFalse(
            (install.USER_UNIT_DIR / "default.target.wants" / install.API_UNIT).is_symlink(),
            "Quadlet, not the installer, owns the generated boot link",
        )

    def test_invalid_relay_switch_fails_before_any_durable_state(self) -> None:
        # A present-but-invalid opt-in must refuse the whole install
        # before prompts or a single durable write — never prompts
        # answered and secrets written on top of a switch the relay
        # units would then fail on.
        install.preflight = lambda: None
        install.CFG_DIR.mkdir(parents=True)
        (install.CFG_DIR / "embed-relay.env").write_text(
            "GOBLIN_EMBED_RELAY_ADDR=\nGOBLIN_EMBED_MODEL=m\n")
        asked = {"prompts": False}

        def fake_answers(goblin_home: Path) -> Answers:
            asked["prompts"] = True
            return synthetic_answers()

        install.prompt_answers = fake_answers
        with self.assertRaises(SystemExit):
            install.main([])
        self.assertFalse(asked["prompts"], "must refuse before collecting answers")
        self.assertFalse(install.POSTGRES_ENV.exists())
        self.assertFalse(install.HINDSIGHT_ENV.exists())
        for name in install.EMBED_UNITS + install.WATCH_UNITS:
            self.assertFalse((install.USER_UNIT_DIR / name).exists(), name)
        self.assertFalse(install.USER_UNIT_DIR.exists(), "no unit dir created")

        # Correct the switch and rerun: the fresh path proceeds — relay
        # enabled before the API start, env files and units in place.
        (install.CFG_DIR / "embed-relay.env").write_text(EmbedRelayEnvTest.VALID)
        self.fake_prompts()
        self.fake_yes()
        commands: list[list[str]] = []

        def record(command: list[str], timeout: float = 600,
               stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            commands.append(command)
            output = f"{install.API_UNIT}\n" if command == BOOT_QUERY else ""
            return subprocess.CompletedProcess(command, 0, output, "")

        install.run = record

        def fake_probe(command: list[str]) -> subprocess.CompletedProcess[str]:
            if "is-active" in command:
                return subprocess.CompletedProcess(command, 0, "active\n", "")
            if "inspect" in command:
                return subprocess.CompletedProcess(command, 0, "healthy\n", "")
            if "show" in command:
                return subprocess.CompletedProcess(
                    command, 0, f"Wants={install.API_UNIT}\n", "")
            return subprocess.CompletedProcess(command, 0, "", "")

        install.probe = fake_probe
        install.http_ok = lambda url: True
        banks: list[str] = []
        install.create_bank = lambda bank_id, mission, **_kw: banks.append(bank_id)
        install.wire_goblin = lambda goblin_home, bank_id: "live"
        with contextlib.redirect_stdout(io.StringIO()):
            install.main(["--goblin-home", str(self.goblin_home)])
        self.assertTrue(install.HINDSIGHT_ENV.is_file())
        self.assertEqual(banks, ["goblin"])
        for name in install.EMBED_UNITS:
            self.assertTrue((install.USER_UNIT_DIR / name).is_file(), name)
        enable_cmd = ["systemctl", "--user", "enable", "--now",
                      install.RELAY_UNIT, install.PIN_TIMER]
        api_start = ["systemctl", "--user", "start", install.API_UNIT]
        self.assertIn(enable_cmd, commands)
        self.assertIn(api_start, commands)
        self.assertLess(commands.index(enable_cmd), commands.index(api_start))

    def test_no_start_refuses_invalid_relay_switch_early(self) -> None:
        # The deferred-start branch shares the same early guard: an
        # invalid switch fails before prompts and durable state even
        # when no stack would be started.
        install.preflight = lambda: None
        install.CFG_DIR.mkdir(parents=True)
        (install.CFG_DIR / "embed-relay.env").write_text(
            "GOBLIN_EMBED_RELAY_ADDR=not-an-ip\nGOBLIN_EMBED_MODEL=m\n")
        asked = {"prompts": False}

        def fake_answers(goblin_home: Path) -> Answers:
            asked["prompts"] = True
            return synthetic_answers()

        install.prompt_answers = fake_answers
        with self.assertRaises(SystemExit):
            install.main(["--no-start"])
        self.assertFalse(asked["prompts"], "must refuse before collecting answers")
        self.assertFalse(install.POSTGRES_ENV.exists())
        self.assertFalse(install.HINDSIGHT_ENV.exists())
        self.assertFalse(install.USER_UNIT_DIR.exists(), "no unit dir created")

    def deferred_output(self, argv: list[str]) -> str:
        """Run a fresh install that defers the start; capture stdout and
        prove nothing at the system edge actually ran."""
        runs: list[list[str]] = []

        def fake_run(command: list[str], timeout: float = 600,
                 stdin: str | None = None) -> subprocess.CompletedProcess[str]:
            runs.append(command)
            return subprocess.CompletedProcess(command, 0, "", "")

        install.run = fake_run
        captured = io.StringIO()
        with contextlib.redirect_stdout(captured):
            install.main([*argv, "--goblin-home", str(self.goblin_home)])
        self.assertEqual(runs, [])
        return captured.getvalue()

    def deferred_lines(self, argv: list[str]) -> list[str]:
        return [line.strip() for line in self.deferred_output(argv).splitlines()]

    def test_no_start_installs_embed_assets_without_enabling(self) -> None:
        self.fake_prompts()
        self.fake_yes()
        self.write_relay_switch()
        lines = self.deferred_lines(["--no-start"])
        # The relay is still opt-in before the API: the continuation
        # orders it first, then the API, then the watch timer — the
        # same boot/watch policy a confirmed start applies.
        relay = (f"systemctl --user enable --now {install.RELAY_UNIT} "
                 f"{install.PIN_TIMER}")
        api = f"systemctl --user start {install.API_UNIT}"
        watch = f"systemctl --user enable --now {install.WATCH_TIMER}"
        for command in ("systemctl --user daemon-reload", relay, api, watch):
            self.assertIn(command, lines)
        self.assertLess(lines.index(relay), lines.index(api))
        self.assertLess(lines.index(api), lines.index(watch))
        for name in install.EMBED_UNITS:
            self.assertTrue((install.USER_UNIT_DIR / name).is_file(), name)

    def test_no_start_remote_only_omits_embed_units(self) -> None:
        self.fake_prompts()
        self.fake_yes()
        output = self.deferred_output(["--no-start"])
        self.assertNotIn("goblin-embed", output)
        self.assertIn(f"systemctl --user start {install.API_UNIT}", output)
        self.assertIn(f"systemctl --user enable --now {install.WATCH_TIMER}", output)
        for name in install.EMBED_UNITS:
            self.assertFalse((install.USER_UNIT_DIR / name).exists(), name)

    def test_declined_first_start_prints_same_deferred_continuation(self) -> None:
        self.fake_prompts()
        # Yes to writing config and assets, no to the first start.
        install.ask_yes = lambda prompt, default: "write config" in str(prompt)
        self.write_relay_switch()
        lines = self.deferred_lines([])
        relay = (f"systemctl --user enable --now {install.RELAY_UNIT} "
                 f"{install.PIN_TIMER}")
        api = f"systemctl --user start {install.API_UNIT}"
        watch = f"systemctl --user enable --now {install.WATCH_TIMER}"
        self.assertLess(lines.index(relay), lines.index(api))
        self.assertLess(lines.index(api), lines.index(watch))
        self.assertTrue(install.HINDSIGHT_ENV.is_file())
        for name in install.EMBED_UNITS:
            self.assertTrue((install.USER_UNIT_DIR / name).is_file(), name)

    def test_main_no_start_never_leaks_secrets_to_output(self) -> None:
        self.fake_prompts()
        self.fake_yes()
        captured = io.StringIO()
        with contextlib.redirect_stdout(captured):
            install.main(["--no-start", "--goblin-home", str(self.goblin_home)])
        output = captured.getvalue()
        # No credential material exists to print — the env file carries
        # none either.
        self.assertNotIn(SYNTHETIC_KEY, output)
        self.assertFalse(install.POSTGRES_ENV.exists())
        self.assertNotIn("API_KEY=",
                         install.HINDSIGHT_ENV.read_text())
        self.assertTrue(install.HINDSIGHT_ENV.is_file())

    def test_ctrl_c_exits_cleanly(self) -> None:
        def interrupted(argv: list[str] | None = None) -> None:
            raise KeyboardInterrupt()

        install.main = interrupted
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            with self.assertRaises(SystemExit) as raised:
                install.cli()
        self.assertEqual(raised.exception.code, 130)
        self.assertNotIn("Traceback", errors.getvalue())

    def test_ctrl_d_exits_cleanly(self) -> None:
        def ended(argv: list[str] | None = None) -> None:
            raise EOFError()

        install.main = ended
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            with self.assertRaises(SystemExit) as raised:
                install.cli()
        self.assertEqual(raised.exception.code, 1)
        self.assertNotIn("Traceback", errors.getvalue())


class ManagedSecretsTest(unittest.TestCase):
    """managed_secrets() fail-closed contract: callers act on the
    snapshot (prune, rollback restore), so a partial or unreadable
    answer must fail — never read as an empty or partial set. The real
    function runs against a synthetic podman edge."""

    def setUp(self) -> None:
        self.real_probe = install.probe
        self.addCleanup(setattr, install, "probe", self.real_probe)

    def _stderr_for(self, probe: Probe) -> str:
        install.probe = probe
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors):
            with self.assertRaises(SystemExit):
                install.managed_secrets()
        return errors.getvalue()

    def _edge(self, inspect: Probe) -> Probe:
        def probe(command: list[str]) -> subprocess.CompletedProcess[str] | None:
            if "ls" in command:
                return subprocess.CompletedProcess(
                    command, 0, "HINDSIGHT_API_LLM_API_KEY\tshell\n", "")
            return inspect(command)
        return probe

    def test_unavailable_and_failing_listing_refuse(self) -> None:
        for result in (None,
                       subprocess.CompletedProcess(["podman"], 1, "", "boom")):
            with self.subTest(result=result):
                errors = self._stderr_for(lambda command: result)
                self.assertIn("cannot list podman secrets", errors)

    def test_every_inspect_failure_refuses_by_operation_and_name_only(self) -> None:
        outcomes: list[tuple[str, subprocess.CompletedProcess[str] | None]] = [
            ("probe-gone", None),
            ("nonzero", subprocess.CompletedProcess(["podman"], 2, "", "err")),
            ("bad-json", subprocess.CompletedProcess(["podman"], 0, "raw-garbage", "")),
            ("non-object", subprocess.CompletedProcess(["podman"], 0, '["a"]', "")),
            ("non-string", subprocess.CompletedProcess(
                ["podman"], 0, '{"lookup": 7}', "")),
            ("missing-lookup", subprocess.CompletedProcess(
                ["podman"], 0, '{"other": "v"}', "")),
            ("blank-lookup", subprocess.CompletedProcess(
                ["podman"], 0, '{"lookup": "   "}', "")),
        ]
        for name, outcome in outcomes:
            with self.subTest(outcome=name):
                errors = self._stderr_for(self._edge(lambda command: outcome))
                self.assertIn("HINDSIGHT_API_LLM_API_KEY", errors)
                self.assertNotIn("raw-garbage", errors,
                                 "raw driver output must never be printed")

    def test_valid_registrations_and_an_empty_listing_are_the_only_successes(
            self) -> None:
        install.probe = self._edge(
            lambda command: subprocess.CompletedProcess(
                command, 0, '{"lookup": "secret-id", "ttl": "300"}', ""))
        self.assertEqual(install.managed_secrets(),
                         {"HINDSIGHT_API_LLM_API_KEY":
                          {"lookup": "secret-id", "ttl": "300"}})
        install.probe = lambda command: subprocess.CompletedProcess(
            command, 0, "", "")
        self.assertEqual(install.managed_secrets(), {})

    def test_a_failing_snapshot_blocks_reconfigure_without_mutations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            saved = {name: getattr(install, name)
                     for name in (*FAKED, "install_assets", "USER_UNIT_DIR")}
            def restore_globals() -> None:
                for n, v in saved.items():
                    setattr(install, n, v)

            self.addCleanup(restore_globals)
            install.CFG_DIR = root / "goblin-memory"
            install.SYSTEMD_DIR = root / "systemd"
            install.USER_UNIT_DIR = root / "user-units"
            install.CFG_DIR.mkdir()
            install.SYSTEMD_DIR.mkdir()
            env_body = (f"HINDSIGHT_API_DATABASE_URL={install.DATABASE_URL}\n"
                        "HINDSIGHT_API_LLM_MODEL=old\n")
            install.HINDSIGHT_ENV = install.CFG_DIR / "hindsight.env"
            install.HINDSIGHT_ENV.write_text(env_body)
            quadlet = install.SYSTEMD_DIR / "goblin-memory-api.container"
            quadlet.write_text("[Container]\nPod=goblin-memory.pod\n")
            guard = install.CFG_DIR / "start.py"
            guard.write_text("# synthetic old guard\n")
            install.preflight = lambda: None
            install.prompt_answers = lambda goblin_home: self.fail(
                "a failed snapshot must never reach prompts")
            mutations: dict[str, list[object]] = {"run": [], "probe": [],
                                                  "ensure": [], "block": [],
                                                  "assets": []}
            def fake_run(command: list[str], timeout: float = 600,
                         stdin: str | None = None) -> subprocess.CompletedProcess[str]:
                mutations["run"].append(command)
                return subprocess.CompletedProcess(command, 0, "", "")

            install.run = fake_run
            install.ensure_secret = lambda spec: (
                mutations["ensure"].append(spec.env_name))
            install.apply_secret_block = lambda path, env_names: (
                mutations["block"].append((path, env_names)))

            def fake_assets(memory_dir: Path, systemd_dir: Path, cfg_dir: Path,
                            user_unit_dir: Path,
                            skip_existing_quadlets: bool = False) -> list[Path]:
                mutations["assets"].append(True)
                return []

            install.install_assets = fake_assets

            def probe(command: list[str]) -> subprocess.CompletedProcess[str]:
                mutations["probe"].append(command)
                if "inspect" in command:
                    return subprocess.CompletedProcess(command, 2, "", "err")
                return subprocess.CompletedProcess(
                    command, 0,
                    "HINDSIGHT_API_LLM_API_KEY\tshell\n", "")

            install.probe = probe
            errors = io.StringIO()
            with contextlib.redirect_stdout(io.StringIO()), \
                    contextlib.redirect_stderr(errors):
                with self.assertRaises(SystemExit):
                    install.main(["--reconfigure"])
            self.assertTrue(
                any(isinstance(c, list) and "inspect" in c
                    for c in mutations["probe"]),
                "the snapshot's inspect must be the observed failure")
            self.assertIn("cannot inspect podman secret", errors.getvalue())
            self.assertIn("HINDSIGHT_API_LLM_API_KEY", errors.getvalue())
            self.assertNotIn("secretpw", errors.getvalue())
            self.assertNotIn("lookup=", errors.getvalue())
            self.assertEqual(install.HINDSIGHT_ENV.read_text(), env_body)
            self.assertEqual(quadlet.read_text(), "[Container]\nPod=goblin-memory.pod\n")
            self.assertEqual(guard.read_text(), "# synthetic old guard\n")
            self.assertEqual(mutations["run"] + mutations["ensure"]
                             + mutations["block"] + mutations["assets"], [])


class WireGoblinRollbackTest(unittest.TestCase):
    def setUp(self) -> None:
        self.saved = {name: getattr(install, name) for name in FAKED}
        self.addCleanup(self._restore)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.config = self.home / "goblin.json5"
        self.original = "{\n  model: 'zai/m',\n  logLevel: 'debug',\n}\n"
        self.config.write_text(self.original)

    def _restore(self) -> None:
        for name, value in self.saved.items():
            setattr(install, name, value)

    def run_wire(self, restart_result: subprocess.CompletedProcess[str], stable: bool) -> str:
        install.ask_yes = lambda prompt, default: True
        install.probe = lambda command: restart_result
        install.goblin_stable = lambda seconds: stable
        return install.wire_goblin(self.home, "goblin")

    def test_rollback_when_restart_command_fails(self) -> None:
        failed = subprocess.CompletedProcess([], 1, "", "unit not found")
        with self.assertRaises(SystemExit):
            self.run_wire(failed, stable=True)
        self.assertEqual(self.config.read_text(), self.original,
                         "config must be restored when the restart command fails")
        self.assertTrue((self.home / "goblin.json5.pre-memory").is_file())

    def test_rollback_when_goblin_unstable(self) -> None:
        ok = subprocess.CompletedProcess([], 0, "", "")
        with self.assertRaises(SystemExit):
            self.run_wire(ok, stable=False)
        self.assertEqual(self.config.read_text(), self.original,
                         "config must be restored when goblin crash-loops")

    def test_success_patches_and_reports_wired(self) -> None:
        ok = subprocess.CompletedProcess([], 0, "", "")
        self.assertEqual(self.run_wire(ok, stable=True), "live")
        self.assertIn("memory: {", self.config.read_text())

    def test_declined_restart_leaves_patch_with_backup(self) -> None:
        install.ask_yes = lambda prompt, default: False
        self.assertEqual(install.wire_goblin(self.home, "goblin"), "patched")
        text = self.config.read_text()
        self.assertIn("memory: {", text)
        self.assertTrue((self.home / "goblin.json5.pre-memory").is_file())


if __name__ == "__main__":
    unittest.main()
