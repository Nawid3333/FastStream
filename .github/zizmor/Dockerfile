# The zizmor image: ci.yml's "Lint workflows" job runs it (its settings are in
# .github/zizmor.yml), and tools/linux/setup.sh takes the zizmor binary out of it for the WSL
# verify. Nothing builds this file; both read the FROM line, and toolchain-updates.yml moves
# it to the newest release (tools/check-toolchain.mjs, IMAGES).
FROM ghcr.io/zizmorcore/zizmor:1.34.0@sha256:7f345fd799c6c70a228d2e32e36cd5cf679fd622bc4431bc9cd8a8c02cda27c3
