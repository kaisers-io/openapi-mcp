#!/usr/bin/env bash
# Refuses anything under skills/ but regular Markdown files and the agents' openai.yaml, in the git
# tree given as the only argument (default: the current directory). skill-audit.yml runs it
# credential-free before Cisco's scanner on every pull request, and again right before Snyk Agent
# Scan on the tree that scan uploads: --dangerously-run-mcp-servers starts every stdio MCP server
# configured in the scanned tree, with SNYK_TOKEN in its environment, and a symbolic link or a
# submodule could point the upload outside skills/.
set -euo pipefail
tree="${1:-.}"

unexpected=$(git -C "$tree" ls-files skills | grep -vE '(\.md|/agents/openai\.yaml)$' || true)
if [ -n "$unexpected" ]; then
  echo "::error::skills/ may hold only Markdown and agents/openai.yaml before Snyk Agent Scan runs MCP servers it finds: $unexpected"
  exit 1
fi
irregular=$(git -C "$tree" ls-files -s skills | awk '$1 != "100644" && $1 != "100755"')
if [ -n "$irregular" ]; then
  echo "::error::skills/ may hold only regular files, no symbolic links or submodules: $irregular"
  exit 1
fi
echo "skills/ holds only regular Markdown files and agents/openai.yaml"
