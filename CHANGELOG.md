# Changelog

## 2026-12-04

- Production deploys are cancelled unless the commit range adds a release-notes entry (CHANGELOG.md, RELEASE_NOTES.md, or an equivalent). The check runs at deploy time so a merge-button ship cannot go live without notes.
