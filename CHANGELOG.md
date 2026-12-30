# Changelog

All notable changes to Packageawy are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.3.0] - 2026-12-28

### Added

- A **Known exploited** badge marks vulnerabilities on CISA's Known Exploited Vulnerabilities list, including those in nested dependencies. The details show when CISA added the entry, with a link to its catalog.
- Offered versions, upgrade reviews and transitive fix reviews show when a version has a known exploited vulnerability.

### Changed

- The default order puts packages with a known exploited vulnerability first, then the rest by severity. Needs Attention includes them at every severity.
- When a review finds that an upgrade adds a known exploited vulnerability, you confirm that you understand before continuing, at every severity.

### Fixed

- The fixed version shows for vulnerabilities in packages with very long version histories, such as Next.js, Prisma, Wrangler and Gatsby.
- The upgrade list always includes the newest release of the major version you are on.
- The fixed version follows GitHub's advisory, such as 4.18.1 for lodash 4.17.23.
- When the dashboard refreshes during the final check of a Smart Cleanup, the check stops and you can analyze again.
- In JetBrains IDEs, the final counts show after a Smart Cleanup and the dashboard stays in place.
- Undo now explains that opening a backup pauses dependency changes, and how to continue if you leave without choosing.

## [1.2.1] - 2026-12-25

### Changed

- The coordinated upgrade button says how many dependencies it changes.

### Fixed

- In JetBrains IDEs, Packageawy shows again when a dependency change finishes in the Run window, so you can see the result.
- Manage stays visible in a narrow panel, and long package names wrap beside it.
- In JetBrains IDEs, the toolbar Refresh works after you close the project list without choosing a project.
- When a registry setting in `.npmrc` cannot be used, the dashboard names the setting and no longer looks up those package versions on public npm.
- A comment after a registry address in `.npmrc` is no longer read as part of the address.

## [1.2.0] - 2026-12-22

### Added

- The dashboard updates by itself when selected outside files change, including `~/.npmrc`, the `.npmrc` next to the lockfile, workspace `package.json` and `pnpm-workspace.yaml` files above the project, lockfiles between the project and the opened folder, and pnpmfiles. VS Code and JetBrains IDEs also pick up changes to linked `.npmrc` files, including on Windows.

### Fixed

- Refresh allows more time to choose a project without showing "Not available right now".
- Refresh shows the project you picked, also when an earlier result arrives first.
- In JetBrains IDEs, the dashboard catches edits made while it opens. If a file watching reply is lost, the dashboard can recover and let you change dependencies again.
- An older registry response no longer replaces newer package version information.
- The upgrade result stays visible while the dashboard refreshes. Change results clear when you restore from or delete their backup, or when it becomes unavailable.
- After a completed rollback, the backup screen says your dependency files are restored and lets you review the saved files. Packageawy asks for confirmation before deleting the backup.
- A workspace member opened on its own points you to the workspace root. In a pnpm workspace, Packageawy does not run npm in that member.
- The dashboard names registries that use HTTP and explains that update checks require HTTPS.
- In JetBrains IDEs, the install console shows package manager colors and prompts without raw escape codes.
- Yarn and Bun projects no longer get advice to run npm install.
- Registry errors appear when the dashboard first loads and explain certificate failures, refused connections, or other connection problems. When a project has TLS settings, certificate notices explain how update checks handle npm's `cafile` setting.
- Registry names in dashboard notices include the port when it is not the default.
- Change results say when no project checks are set up, instead of reading like a failed check.
- The dashboard names files with invalid JSON or YAML. It points to Retry when project files are invalid, missing, or unreadable.
- If project files, peer dependency settings, or the Git checkout change during an upgrade or fix install, Packageawy no longer reports it as done. The result explains what changed, including edits to a workspace member's `package.json`. Packageawy keeps the backup, does not offer Undo, and shows how to reinstall if the install finishes.
- If that install stops or fails, the result points to recovery. It says `package.json` still contains the upgrade only when the file matches what the upgrade wrote.
- If you confirm an upgrade during a refresh, the review stays open for another try only when the details it checks still match. If they change, start a fresh review.
- Recovery names the operation when explaining what happens if you delete the backup.
- A standalone project with no dependencies no longer shows a missing lockfile notice.
- Incomplete recovery explains how to keep repaired files and gives reinstall advice when files were restored.
- Transitive fix review shows `npm ci` or `pnpm install --frozen-lockfile` for the reviewed lockfile. It describes version changes in plain words and makes notices about unavailable fixes easier to read.
- Removing a single dependency shows Apply dependency removal in the terminal title.
- Excluded build output no longer restarts usage checks in large projects.

## [1.0.5] - 2026-12-10

### Changed

- Packageawy reads files without blocking the editor when it loads its cache, scans for usage and compatibility, or opens a folder setting.
- Loading and analysis screens show "Not available right now" with Retry and Close after 45 seconds without an update. Checks that keep responding can wait up to 3, 5 or 10 minutes, depending on the check.
- VS Code now frees memory used to track completed upgrade, removal and verification tasks.

### Fixed

- Manage rechecks usage after source edits, other project file changes and Git branch switches, also when package.json and the lockfile are the same on both branches. It shows "Checking usage…" and then the result.
- A usage check that ends because files changed while it ran checks again instead of showing "Usage check failed".
- Dashboard replies no longer update a different panel, replace a newer review or reopen a closed review.
- A change result the dashboard cannot show displays "Result display unavailable" with Check status, Show log and Close review instead of a blank or wrong screen.
- Confirm and Retry on a transitive fix show an error when the fix plan is no longer available.
- Smart Cleanup now shows deprecation check results for more than 500 packages.
- A project folder that holds a Packageawy backup made for another location shows a plain message instead of "Could not check for backups". The message tells you to move .packageawy-recovery aside, then refresh Packageawy.
- Upgrade review uses the new `strict-peer-deps` or `legacy-peer-deps` setting after `.npmrc` changes.
- Backup cleanup retries when another IDE leaves a temporary claim file behind.

## [1.0.4] - 2026-12-04

### Changed

- Upgrade review explains what the analysis checks before you start it, and that your project files stay unchanged.
- The Overview tab no longer repeats the Version and Type rows. The header shows the version tag, such as workspace or git.
- The transitive fix card has a shorter description.
- Incomplete or unavailable package manager checks show a short explanation with expandable details.
- Smart Cleanup starts a new review when reopened or when returning from Manage dependency.

### Fixed

- Smart Cleanup rechecks configs outside the project before showing results and removing packages. It stops removal if a checked config changed.
- Smart Cleanup keeps its result screen after removing packages instead of showing "Project changed since analysis".
- Smart Cleanup can be closed and analyzed again when a removal is refused because the project changed.
- Upgrade review selects the offered version again after Undo upgrade.
- Usage checks no longer stay on "Checking usage…" after cancellation or a dashboard refresh. Reopening Manage dependency retries unfinished checks.
- Older usage checks no longer replace newer results.
- The note at the bottom of Manage dependency now stays above the dialog buttons on every tab.
- The dashboard retries its render signal and writes failed deliveries to the Packageawy log.

## [1.0.3] - 2026-11-28

### Fixed

- Transitive fixes now keep edits saved to `package.json` during installation and show Recovery required.
- Smart Cleanup now waits for a running background scan instead of reporting that an analysis is already in progress, including when you analyze again after Cancel.
- Smart Cleanup now reads static JSON and JSON-LD data blocks in Vue, Svelte and Astro files, so these blocks no longer hold back automatic removals.
- Smart Cleanup now handles division and regular expressions when reading Astro frontmatter.

## [1.0.2] - 2026-11-26

### Fixed

- Smart Cleanup no longer holds back automatic removals when a project links AI tool folders, such as `.claude`, `.agents` or `.codex`, from outside the project and does not use them.
- Smart Cleanup now finishes its deprecation check when a new check starts while another one is still running.

## [1.0.1] - 2026-11-24

### Fixed

- Smart Cleanup now resolves stylesheet `@import`, `@use` and `@plugin` targets, so these lines no longer hold back automatic removals for the whole project when their targets can be resolved.
- Packages used only from stylesheets now count as used, including Sass `@forward` and `load-css`, `url()` assets, CSS Modules `composes` and `<style src>`.
- `sass`, `sass-embedded`, `node-sass`, `less` and `stylus` now count as used when the project has matching style files.
- Comments between JSX props and generic JSX elements no longer hold back automatic removals.
- `require.context` and `import.meta.glob` calls with fixed paths into scanned project folders no longer hold back automatic removals.
- Upgrade compatibility checks now report stylesheet imports they could not read.
- Local export lists followed by imports are no longer read as re-exports.

## [1.0.0] - 2026-11-22

### Added

- Interrupted dependency changes now have saved backups and a file recovery screen when the editor reopens.
- Undo now restores dependency files (`package.json` and lockfiles) after upgrades, removals, transitive fixes and Smart Cleanup, including after reopening the editor.
- File recovery now offers `npm ci` or `pnpm install --frozen-lockfile` and reports reinstall results separately.
- Long dependency changes now show Still running while the package manager continues.
- JetBrains IDEs now check the Node.js version before starting the Packageawy engine.

### Changed

- Rollback now checks every dependency file before restoring and keeps backups and displaced files until you delete them.
- Cleanup checks now recognize Vue, Svelte, Astro, `.mts` and `.cts` scripts, more tool config files and `package.json` tool settings.
- Undo now selects the backed-up files for restoration by default and asks separately before keeping the change and deleting its backup.
- Dependency changes and restores now use the correct lockfile, including the workspace root lockfile, and only change files inside the opened workspace.
- Upgrade reviews now appear in full after checks finish and show the findings behind Dependency compatibility warnings.
- Upgrade reviews now offer Retry when another window is changing the project.
- Upgrade reviews in npm workspaces now show what the package manager check included.
- Upgrade, removal and transitive fix results now list package changes and each command's result, with Show terminal for failed checks.
- Upgrade reviews and dependency changes now share a loading display that names the current action.
- Results now distinguish No checks selected from No test scripts to run.
- Smart Cleanup now shows the current cleanup step as text while it runs.
- Smart Cleanup now holds back automatic removals when an import's package name is only known when the code runs.
- Smart Cleanup's headline now matches the result, and Select recommendations is disabled when there is nothing to select.
- Smart Cleanup now points workspace members to Manage dependency for removals.
- The security summary now distinguishes Affected packages from Known vulnerabilities and counts each security report once.
- The security summary now explains both counts through an info button.
- Severity badges now fit their labels, and the green Safe badge explains the latest security check on hover, focus or click.
- Action buttons now have visible borders, and inline info icons stay borderless.
- Dialog actions now stay in one fixed footer, with upgrade and removal button colors that remain readable across editor themes.
- The Packageawy logo now appears across the dashboard and VS Code editor tab, with themed README logos and a dark Marketplace icon.
- Install and verification terminals in VS Code and run consoles in JetBrains IDEs now close after successful commands.
- The JetBrains plugin now shows its release notes in the IDE and on JetBrains Marketplace.

### Fixed

- Project load errors now explain missing files, invalid formats and unsupported lockfile versions, with technical details in the Packageawy log.
- Refreshing a project whose `package.json` was moved or deleted now finishes with a clear error.
- Failed review and version-list requests now show their error and finish loading.
- Cancelling an upgrade inspection now responds promptly while temporary files are removed in the background.
- Loading and refresh spinners now respect reduced motion settings.
- Refreshing the same dependency now keeps your chosen upgrade version while it remains eligible.
- Overlapping scans and dependency file changes no longer let older results replace newer dashboard data.
- Upgrade errors from Manage dependency now appear once and are dismissed when the dialog closes.
- Finding npm and pnpm for upgrades and removals no longer pauses the editor.
- Upgrade reviews now resolve dependency trees for pnpm workspace members with `workspace:` dependencies.
- Dependency changes no longer leave projects locked on Windows or after a VS Code task finishes immediately.
- Smart Cleanup no longer reports successful removals as failed when the lockfile changes during its final check.
- Restart or reopening the panel in JetBrains IDEs now retries correctly after an engine startup failure.
- Restart in JetBrains IDEs now checks for active dependency changes before restarting the engine.
- Removal confirmation now detects changes to the peer dependency policy and registry since the review.
- Internal errors and unrecognized dashboard messages now offer Show Log and pause dependency changes until recovery, Reload or an engine restart.
- Vulnerability checks for offered upgrade versions now continue after an internal error.
- VS Code now reports failures to open files, links or Settings and records them in the Packageawy log.
- Transitive fix analysis now stops package manager commands that run longer than two minutes, without changing project files.
- Dependency changes interrupted by a view reload before modifying files now report that they stopped.
- The Vulnerabilities tab no longer claims an upgrade fixes every known vulnerability before the upgrade review checks it.

## [0.9.7] - 2026-11-12

### Added

- A Packageawy log records registry and npm audit failures, to help with troubleshooting. It names the package, the registry host and the kind of failure only. In VS Code, open it with Packageawy: Show Log. In JetBrains IDEs, the lines are in the IDE log.

### Changed

- When an upgrade is offered, the Available column shows the version the Upgrade button installs. When latest-version information is available and differs, the latest is shown under it.
- The upgrade version list shows a short tag for vulnerable versions, for example 3 vulnerabilities (high). The full details for the selected version appear on hover, focus or click on the warning beside the list.
- When the upgrade version list cannot load, it says why (for example, the registry timed out or needs sign-in) and offers Retry, or Refresh when the project changed. If the full list fails, the tagged releases are shown instead.
- The partial results message says what is missing and what to do, for example No package-lock.json found. Run npm install, then refresh. When update checks fail, it points to the Packageawy log for the reason.

### Fixed

- The vulnerability warning in the Available column now follows the suggested upgrade version. The installed version is no longer marked there.
- A registry response saved in the cache that could not be read is now replaced automatically instead of failing every time.
- When a registry is configured with http://, the Packageawy log now says so instead of reporting a generic failure. Packageawy only connects to registries over https.
- The upgrade review no longer says there is no newer version when the version check failed or the package has no installed version. It says what happened, and offers Refresh where trying again can help.
- The Updates card no longer reads Up to date when some packages were not checked, for example in a project without a lockfile.

## [0.9.6] - 2026-11-11

### Changed

- The dashboard opens faster on a project without saved results. VS Code starts reading the project as soon as the panel opens, exact version pins on the public npm registry are confirmed with one small request instead of the full version list, and fixed versions for vulnerable packages are looked up as soon as the vulnerability results arrive.

### Fixed

- Upgrade reviews count only the vulnerabilities this upgrade affects. Unrelated vulnerabilities elsewhere in the project are no longer listed as remaining, and the review notes how many there are.

## [0.9.5] - 2026-11-10

### Added

- Right-click a `package.json` in the file tree or on its editor tab and choose **Open in Packageawy** to open the dashboard on that project. This works in VS Code and JetBrains IDEs. Suggested by [@Abdulhakiem](https://github.com/Abdulhakiem).
- The `packageawy.security.publicAdvisoryCheck` setting turns the vulnerability checks, identifier lookups and npm audit on or off for each project. When it is off, the Vulnerabilities column reads Off. JetBrains IDEs have the same option under the project's Security settings.
- When no verification scripts are set, reviews for upgrades, removals, and transitive fixes list the project's `typecheck`, `build`, `test`, and `lint` scripts as checkboxes. Checked scripts run after that change, with the same Rollback choice if one fails. Scripts that watch files or start a server are not listed.
- "Remember for this project" saves the checked scripts as the project's verification scripts. In JetBrains IDEs they appear under Settings, Tools, Packageawy, Project.
- After a kept Smart Cleanup, **Restore dependency files** opens recovery to review the saved `package.json` and lockfile.
- Yarn and Bun projects open with their dependencies shown and a note that changes are available for npm and pnpm projects.
- Registries that ask for sign-in get one note per registry, and their packages read **Sign-in needed**. Upgrades for every other package stay available.
- The VSIX and the JetBrains plugin include `ThirdPartyNotices.txt` with the licenses of bundled packages.
- The upgrade review's version list labels **Security fix**, **Publisher LTS** and **Latest stable** versions.
- A removal started from the Manage dialog shows its progress (Installing, Verifying, Refreshing) and then its result in the dialog: what was removed, the install, dependency files, verification, and whether files were restored.
- When verification scripts are checked in the upgrade review, the Verification row names them, for example "build, test will run".
- With vulnerability checks on, upgrade reviews check the proposed dependency tree, including packages with no current advisories. Coordinated upgrade plans are checked too. The review lists added vulnerabilities with package, version and severity, next to the ones it resolves and the ones that remain. If the check cannot run, it reads **Security check unavailable**.
- When an upgrade would add a high or critical vulnerability, the review asks you to tick an acknowledgement before it can be confirmed.
- Offered update versions with known vulnerabilities are marked in the Available version cell, on the Overview card and in the upgrade version list, for example "2.3.0 has 3 known vulnerabilities. Highest severity: high."

### Changed

- Smart Cleanup focuses on unused packages and vulnerability fixes. The Duplicate versions section is removed.
- Smart Cleanup results say when only the dependency files were checked because no build or test scripts are set, and counts match across the header, signals and sections.
- The upgrade review summary and the Manage dependency tabs are shorter and clearer.
- pnpm is found through PATH, `PNPM_HOME`, the standalone installer, Homebrew, Volta, Scoop, winget, mise and asdf, as well as npm's global folder and Corepack. A version named in `packageManager` is preferred.
- Packages under an `@scope` with its own registry in `.npmrc` are looked up on that registry in every scan and review. Workspace members also read the workspace root `.npmrc`.
- npm audit runs for at most one minute, and the table shows without it when it cannot finish.
- Upgrades keep the declared range style. `^1.2.3` stays `^`, `~1.2.3` stays `~`, and an exact version stays exact. `package.json` keeps its key order, indentation, spacing, line endings and final newline when upgrading and removing.
- The Overview card, the dependency table, single upgrade review and bulk review all start on the same suggested version. Change-type badges and summary counts use one rule, so 0.21.1 to 0.22.0 is minor and 0.21.1 to 1.21.1 is major.
- Opening Smart Cleanup closes the Manage dialog first, so only one dialog is open at a time.
- After an upgrade, the Manage dialog footer says the changes were applied, and after a rollback that the files were restored.
- The **Open setting** link on the "Security checks are turned off" banner opens the settings scope that holds the value: folder, workspace or user.
- The registry cache is stored as files in the extension's storage folder instead of VS Code global state. The existing cache moves over once.
- npm audit runs the same resolved `node` and npm that upgrades use, without a shell.
- The **Safe** badge explains that it covers the installed dependency tree.
- Saved dashboard results from earlier versions are refreshed once after updating, so aliased packages are checked under the right name.

### Fixed

- Aliased packages, such as `compat: npm:lodash@4.17.20` and `string-width-cjs`, are checked for vulnerabilities under their real package name.
- Packages whose installed version is unknown read **Not checked** with a hint to install dependencies.
- npm workspace members show the versions installed for that member.
- pnpm `catalog:` dependencies keep their catalog reference.
- Upgrades, removals and fixes at the root of a pnpm workspace run with `-w`.
- Only one dependency change runs per project, including after the dashboard is closed and opened again.
- Prettier 2 plugins count as used.
- Tab and Shift+Tab stay inside every dialog.
- The Manage dialog no longer reopens on its own after a removal, a project switch, or a rescan where the package was gone and later came back.
- Scans and Refresh on Windows no longer print Node's DEP0190 warning.
- Dashboard vulnerability results and upgrade reviews include installed peer dependencies and their descendants.
- Changing the vulnerability check setting cancels a transitive fix check in progress and asks you to review the fix again. The dashboard refreshes after active work finishes.

## [0.9.4] - 2026-11-02

### Changed

- The dashboard header shows the Packageawy logo.
- Smart Cleanup no longer calls a finished plan "partially ready" when it only holds back automatic deduplication. The reason now appears in the Duplicate versions section.

### Fixed

- "Likely unused" now counts packages named in Prettier, Stylelint, commitlint, and lint-staged config files, and commands run from Husky git hooks.
- A `@scope/cli` package now counts as used when its command runs under the scope name, as `@commitlint/cli` runs as `commitlint`.
- `sharp` is no longer reported as unused in Next.js projects, since Next.js loads it for image optimization.

## [0.9.3] - 2026-11-01

### Changed

- New icon: a package with a code prompt, used for the Marketplace, the Activity Bar and the JetBrains plugin.

## [0.9.2] - 2026-10-29

### Fixed

- Transitive fixes in pnpm projects no longer stay on "Checking" when the fix reuses a version that is already installed.
- Likely-unused results come back after `package.json` or the lockfile changes, instead of staying cleared until a manual refresh.
- The Node version note and the Upgrade tooltip no longer name a specific editor.

## [0.9.1] - 2026-10-28

### Added

- A Packageawy icon in the Activity Bar that opens the dashboard with one click.

### Changed

- The display name is now "Packageawy: npm & pnpm Dependency Manager".

### Fixed

- Project discovery skips `.vscode-test` folders, so projects that test a VS Code extension no longer list the downloaded VS Code's own `package.json` files.

## [0.9.0] - 2026-10-21

First public pre-release.

### Added

- A dependency table for npm and pnpm projects with installed, wanted, and latest versions, update type, filters, and search by package, vulnerability ID, or dependency path.
- Monorepo support with a project picker for npm workspaces and pnpm importers.
- Vulnerability details across the whole dependency tree: severity, affected package, dependency path, GHSA and CVE links, and patched versions.
- Upgrade Review with peer, engine, export, and import checks, focused Next.js migration rules, and coordinated upgrade plans when peers conflict.
- Transitive fixes that move a vulnerable child package to a patched version without changing its direct parent.
- Removal Review, bulk dependency management, and Smart Cleanup for unused, deprecated, and duplicate packages.
- "Likely unused" detection that counts peer requirements, `@types/*` packages, and ESLint shorthand names such as `next/core-web-vitals` as usage.
- Safe changes: install scripts off by default, optional verification scripts, a visible VS Code task, and rollback of `package.json` and the lockfile.
- Cached results with background refresh and automatic reloads when dependency files or the Git branch change.

### Security

- Runs only in trusted workspaces.
- Rejects unresolved `${...}` values in project `.npmrc` registry settings and never stores auth tokens.
- Re-reads the project right before every change and stops rollback if it sees dependency files changed.

[1.3.0]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v1.3.0
[1.2.1]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v1.2.1
[1.2.0]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v1.2.0
[1.0.5]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v1.0.5
[1.0.4]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v1.0.4
[1.0.3]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v1.0.3
[1.0.2]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v1.0.2
[1.0.1]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v1.0.1
[1.0.0]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v1.0.0
[0.9.7]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v0.9.7
[0.9.6]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v0.9.6
[0.9.5]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v0.9.5
[0.9.4]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v0.9.4
[0.9.3]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v0.9.3
[0.9.2]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v0.9.2
[0.9.1]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v0.9.1
[0.9.0]: https://github.com/Azzam-Aldulaylan/packageawy/releases/tag/v0.9.0
