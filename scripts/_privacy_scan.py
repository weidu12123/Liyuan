"""Scan git-tracked files, release zips, or staging dirs for secrets and privacy leaks."""
from __future__ import annotations

import argparse
import re
import subprocess
import zipfile
from pathlib import Path
from typing import Iterator

ROOT = Path(__file__).resolve().parents[1]

SKIP_SUFFIXES = {
	".png", ".jpg", ".jpeg", ".gif", ".webp", ".woff", ".woff2", ".ico",
	".ttf", ".otf", ".eot", ".zip", ".gz", ".tar", ".exe", ".dll", ".node",
	".mp3", ".mp4", ".wav", ".ogg", ".pdf",
}

# High-risk secret patterns (real keys, not placeholders)
SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
	("openai_sk", re.compile(r"\bsk-[a-zA-Z0-9]{20,}\b")),
	("openai_proj", re.compile(r"\bsk-proj-[a-zA-Z0-9_-]{20,}\b")),
	("github_pat", re.compile(r"\bghp_[a-zA-Z0-9]{20,}\b")),
	("github_fine", re.compile(r"\bgithub_pat_[a-zA-Z0-9_]{20,}\b")),
	("aws_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
	("private_key", re.compile(r"-----BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY-----")),
	("bearer", re.compile(r"\bBearer [A-Za-z0-9._\-]{24,}\b")),
]

# Host / infrastructure / private test-data leak patterns (release privacy gate)
PRIVACY_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
	("host_username", re.compile(r"\bjsw_0\w*\b", re.I)),
	(
		"local_win_path",
		re.compile(
			r"(?:file:///)?[A-Za-z]:[/\\](?:Users[/\\](?!<|your|example|alice|bob|user\b|name\b)[^\s/\\`'\"<>]+|silly-agent\b)",
			re.I,
		),
	),
	("tailscale_ip", re.compile(r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b")),
	("private_host", re.compile(r"\b(?:xiaoxin(?:-pad)?|vip-hk)\b|/data/local/debian", re.I)),
	(
		"internal_model_alias",
		re.compile(
			r"\b(?:gemini-4-(?:neon|hydrogen|argon|helium|carbon)|gemini-helium|aistudio/gemini)\b",
			re.I,
		),
	),
	("internal_agent_ref", re.compile(r"\bantigravity\b", re.I)),
	(
		"private_card_or_preset",
		re.compile(
			r"(?:双人成行|TGbreak|狐神抚|仙宗密录|苏月娥|莉莉娜|淫天记|淫宫美人录|检疫母猪|大乾风华录|性福生活|道渊|大夏皇朝|恶堕圣女|第九十九次告白|Ny-Gemini|SogonSigon|yintianji|daoyuan|lilina|suyuee|xianzong)",
			re.I,
		),
	),
]

# Placeholder-ish allowed substrings near secret matches
ALLOW_SECRET = re.compile(
	r"YOUR_|your_|example|placeholder|<.*>|\$\{|process\.env|API_KEY_HERE|xxxx|TODO|changeme",
	re.I,
)


def scan_text(rel: str, text: str, hits: list[str]) -> None:
	# Do not match this script's own regex definitions
	if rel.endswith("scripts/_privacy_scan.py"):
		return
	for name, pat in SECRET_PATTERNS:
		for m in pat.finditer(text):
			span = text[max(0, m.start() - 40) : m.end() + 40]
			if ALLOW_SECRET.search(span) or ALLOW_SECRET.search(m.group()):
				continue
			hits.append(f"{rel}:{m.start()} [{name}] {m.group()[:48]}")
	for name, pat in PRIVACY_PATTERNS:
		# Upstream pi packages mention Google Antigravity provider in their own changelogs/providers
		if name == "internal_agent_ref" and (rel.startswith("packages/") or "/packages/" in rel):
			continue
		for m in pat.finditer(text):
			hits.append(f"{rel}:{m.start()} [{name}] {m.group()[:48]}")


def iter_git_files() -> Iterator[tuple[str, str]]:
	out = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT)
	for raw in out.split(b"\0"):
		if not raw:
			continue
		rel = raw.decode()
		path = ROOT / rel
		if not path.is_file() or path.suffix.lower() in SKIP_SUFFIXES:
			continue
		if path.stat().st_size > 2_000_000:
			continue
		try:
			yield rel, path.read_text(encoding="utf-8", errors="ignore")
		except OSError:
			continue


def iter_dir_files(base: Path) -> Iterator[tuple[str, str]]:
	for path in base.rglob("*"):
		if not path.is_file():
			continue
		rel = path.relative_to(base).as_posix()
		# Skip third-party node_modules in staging dirs; focus on shipped app code & assets
		if "/node_modules/" in f"/{rel}":
			continue
		if path.suffix.lower() in SKIP_SUFFIXES:
			continue
		if path.stat().st_size > 2_000_000:
			continue
		try:
			yield rel, path.read_text(encoding="utf-8", errors="ignore")
		except OSError:
			continue


def iter_zip_files(zip_path: Path) -> Iterator[tuple[str, str]]:
	with zipfile.ZipFile(zip_path, "r") as zf:
		for info in zf.infolist():
			if info.is_dir():
				continue
			rel = info.filename
			if "/node_modules/" in f"/{rel}":
				continue
			if Path(rel).suffix.lower() in SKIP_SUFFIXES:
				continue
			if info.file_size > 2_000_000:
				continue
			try:
				yield rel, zf.read(info).decode("utf-8", errors="ignore")
			except OSError:
				continue


def main() -> int:
	parser = argparse.ArgumentParser(description="Scan repo, directory, or release zip for secrets & privacy leaks.")
	parser.add_argument("--dir", dest="scan_dir", help="Scan a directory instead of git ls-files")
	parser.add_argument("--zip", dest="scan_zip", help="Scan a zip archive instead of git ls-files")
	args = parser.parse_args()

	hits: list[str] = []
	scanned = 0
	if args.scan_zip:
		target_label = f"zip:{args.scan_zip}"
		iterator = iter_zip_files(Path(args.scan_zip))
	elif args.scan_dir:
		target_label = f"dir:{args.scan_dir}"
		iterator = iter_dir_files(Path(args.scan_dir))
	else:
		target_label = "git-tracked text files"
		iterator = iter_git_files()

	for rel, text in iterator:
		scanned += 1
		scan_text(rel, text, hits)

	if not args.scan_zip and not args.scan_dir:
		for risky in [
			"liyuan.config.json",
			"liyuan.agent.json",
			"liyuan.agent.meta.json",
			".liyuan-personas.json",
			".liyuan-mcp.json",
			".mcp.json",
			".liyuan/settings.json",
			".liyuan/access.json",
			"liyuan-profiles",
		]:
			p = ROOT / risky
			if p.exists():
				tracked = subprocess.run(
					["git", "ls-files", "--error-unmatch", risky],
					cwd=ROOT,
					capture_output=True,
				)
				if tracked.returncode == 0:
					hits.append(f"TRACKED personal file: {risky}")

	print(f"scanned {target_label} ({scanned} files); hits={len(hits)}")
	for h in hits:
		print("HIT", h)
	return 1 if hits else 0


if __name__ == "__main__":
	raise SystemExit(main())
