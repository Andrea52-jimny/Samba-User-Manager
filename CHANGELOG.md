# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Folders page: who can access each folder, read from the ACLs on disk.
- Comparison between assigned permissions and the disk (System page).
- Live SMB connections, with a disconnect button.
- Search, filters and notes in the user list; quick expiry extensions; a
  ready-to-send card with connection details after creating a user.
- Activity page with search and CSV export.
- Warning when the bootstrap administrator password is still in use, and a
  limit on failed logins (8 in 5 minutes per address).
- Unit tests for ACL and `smbstatus` parsing.

### Changed
- New interface, with light and dark themes and a phone layout.
- No external assets: Tailwind's CDN build is gone and the font is bundled, so
  the UI works without internet access.

### Fixed
- Generated passwords use the browser's cryptographic random generator.
- Folder names containing quotes can no longer inject HTML into the page.
- Resuming an expired account asks for a new expiry date instead of being
  suspended again within a minute.

## [1.0.0] - 2026-11-12

First public release. The application itself is unchanged; this release makes
the repository publishable and usable by people other than its author.

### Added
- MIT licence, contribution guide, security policy and code of conduct.
- English `README.md` with a complete installation guide, and an Italian
  translation in `README.it.md`.
- `docs/ARCHITECTURE.md` explaining why Samba and the web app must share one
  container, and how the persistence of `/etc/passwd` is handled.
- `docs/CONFIGURATION.md` with the full environment variable reference.
- `docs/TROUBLESHOOTING.md` covering ACL, port conflict and LXC idmap issues.
- `.env.example`: every setting is now configurable without editing
  `docker-compose.yml`.
- GitHub issue and pull request templates, and a CI workflow that builds the
  image and byte-compiles the Python sources on every push.
- `.gitignore` covering runtime state, so the SQLite database and the
  persisted `/etc/shadow` copies can no longer be committed by accident.

### Changed
- Repository layout flattened: the contents of `smb-user-manager/` are now at
  the repository root, which is what `git clone` users expect.
- Default web UI port published on the host is now `8000` instead of `80`,
  configurable through `WEB_PORT`.
- Host data path, Samba share section, session TTL and timezone are read from
  the environment instead of being hardcoded in the compose file.
- Comments across the Dockerfile, the entrypoint and the install script
  translated to English.

### Removed
- The duplicated older copy of the application that lived at the repository
  root.
- `update.sh`, `cleanup.sh` and `reset-repo-from-prod.sh`: deployment scripts
  tied to the author's own server layout. Updating is now
  `git pull && docker compose up -d --build`.

[Unreleased]: https://github.com/Andrea52-jimny/HomeLab-smbUserManager/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/Andrea52-jimny/HomeLab-smbUserManager/releases/tag/v1.0.0
