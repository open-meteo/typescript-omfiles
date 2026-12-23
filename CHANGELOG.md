# Changelog

## [0.1.1-alpha.1](https://github.com/open-meteo/typescript-omfiles/compare/v0.1.0-alpha.1...v0.1.1-alpha.1) (2026-12-23)


### Performance Improvements

* copy resident cache blocks directly into WASM ([#180](https://github.com/open-meteo/typescript-omfiles/issues/180)) ([8865884](https://github.com/open-meteo/typescript-omfiles/commit/88658844994a900903318a791aedf5f8f53d577f))

## [0.1.0-alpha.1](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.21...v0.1.0-alpha.1) (2026-12-22)


### ⚠ BREAKING CHANGES

* Custom prefetch backends must replace collectPrefetchTasks() with collectPrefetchRanges(). Existing browser cache entries are incompatible and will be downloaded again.

### Features

* build the standalone WASM package with the Rust core ([#169](https://github.com/open-meteo/typescript-omfiles/issues/169)) ([ba13c35](https://github.com/open-meteo/typescript-omfiles/commit/ba13c350d6a784bcd827b6422d0ad83bda2eea9c))


### Bug Fixes

* decode FPX64 arrays with the corrected C reader ([#160](https://github.com/open-meteo/typescript-omfiles/issues/160)) ([0cab881](https://github.com/open-meteo/typescript-omfiles/commit/0cab881a649b81447bdd296980dbb8edf2281805))
* permissions in semantic pr check workflow ([#147](https://github.com/open-meteo/typescript-omfiles/issues/147)) ([64950ba](https://github.com/open-meteo/typescript-omfiles/commit/64950ba12da136b1203e35471cddc2db400bf72c))
* validate reader selections and correct resource management ([#157](https://github.com/open-meteo/typescript-omfiles/issues/157)) ([fe2d97f](https://github.com/open-meteo/typescript-omfiles/commit/fe2d97f79273f31c1f444eb22ca9691b51bac35d))


### Performance Improvements

* coalesce adjacent cache misses and reduce default blocks to 32 KiB ([#164](https://github.com/open-meteo/typescript-omfiles/issues/164)) ([97dde60](https://github.com/open-meteo/typescript-omfiles/commit/97dde600bd1d09a0311772afaa7e40c054e67321))
* optimize hierarchical lookup and cached reads ([#158](https://github.com/open-meteo/typescript-omfiles/issues/158)) ([5137e58](https://github.com/open-meteo/typescript-omfiles/commit/5137e585efa8b6ee8965a347c9430d1fb1fe0c23))
* read eviction metadata from browser cache keys and remove obsolete blocks ([#165](https://github.com/open-meteo/typescript-omfiles/issues/165)) ([c231e75](https://github.com/open-meteo/typescript-omfiles/commit/c231e75c27743163d6601da371576a10cb58d4b1))
* read resident cache blocks and in-memory files synchronously ([#168](https://github.com/open-meteo/typescript-omfiles/issues/168)) ([b9041f5](https://github.com/open-meteo/typescript-omfiles/commit/b9041f58b5c997f7dbebc215110c182799d0a6dc))
* reuse the HTTP file size when opening cached readers ([#167](https://github.com/open-meteo/typescript-omfiles/issues/167)) ([ef41fe2](https://github.com/open-meteo/typescript-omfiles/commit/ef41fe2f91c58882a84d0598d9deb8c7260888bc))


### Miscellaneous Chores

* release 0.1.0-alpha.1 ([#177](https://github.com/open-meteo/typescript-omfiles/issues/177)) ([ae5edaf](https://github.com/open-meteo/typescript-omfiles/commit/ae5edaf5b17e67987db24059fa0a2d53cc3fb53a))

## [0.0.21](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.20...v0.0.21) (2026-10-29)


### Bug Fixes

* allow memory growth and reduce initial wasm heap size ([#139](https://github.com/open-meteo/typescript-omfiles/issues/139)) ([0bf69d2](https://github.com/open-meteo/typescript-omfiles/commit/0bf69d2e06fd31a412ad3785b371a03a971924fd))
* type error in test mock ([2404208](https://github.com/open-meteo/typescript-omfiles/commit/2404208192717ce41b4e7d2b6c6670ca8bed17f8))
* WASM heap could be initialized twice due to concurrent calls ([#138](https://github.com/open-meteo/typescript-omfiles/issues/138)) ([7e906c4](https://github.com/open-meteo/typescript-omfiles/commit/7e906c46cd98f46e38e7920d612d9bd362339b59))

## [0.0.20](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.19...v0.0.20) (2026-09-21)


### Bug Fixes

* rename the wasm build output to `om_file_format` ([#124](https://github.com/open-meteo/typescript-omfiles/issues/124)) ([ac9b95f](https://github.com/open-meteo/typescript-omfiles/commit/ac9b95f81c502573a1d9bb4c7df209526458cab5))

## [0.0.19](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.18...v0.0.19) (2026-09-17)


### Bug Fixes

* isolate block fetches from another reader's abort ([#118](https://github.com/open-meteo/typescript-omfiles/issues/118)) ([a1e34fc](https://github.com/open-meteo/typescript-omfiles/commit/a1e34fc5b1bddfb4f917e6a958f8804299ab8fbf))

## [0.0.18](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.17...v0.0.18) (2026-08-25)


### Features

* add OmHttpBackendPool ([119441e](https://github.com/open-meteo/typescript-omfiles/commit/119441eebe5710d0540ffc3dd290614e4f1ed2dd))

## [0.0.17](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.16...v0.0.17) (2026-06-02)


### Bug Fixes

* bump @types/node from 25.6.0 to 25.7.0 in the openmeteo group ([fae4539](https://github.com/open-meteo/typescript-omfiles/commit/fae4539a6e57546b8fec0fc34b62339b5628e431))
* bump @types/node from 25.6.0 to 25.7.0 in the openmeteo group ([36ede08](https://github.com/open-meteo/typescript-omfiles/commit/36ede0828719475d48cf21e56f2f249611e92a69))
* bump the openmeteo group with 2 updates ([#86](https://github.com/open-meteo/typescript-omfiles/issues/86)) ([3ed1c74](https://github.com/open-meteo/typescript-omfiles/commit/3ed1c74ae013d6a31efb7edf2d23efd9c4f36f02))
* missing types during npm run build ([469c7e9](https://github.com/open-meteo/typescript-omfiles/commit/469c7e95dfd8a9eda7bfe70d1c6f5dae983cb1f0))
* stricter eslint rules and type safety ([#87](https://github.com/open-meteo/typescript-omfiles/issues/87)) ([b354a85](https://github.com/open-meteo/typescript-omfiles/commit/b354a850c9e3fc43deafea80831fcf830d28c24f))

## [0.0.16](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.15...v0.0.16) (2026-05-12)


### Bug Fixes

* bump actions/checkout from 4 to 6 ([#77](https://github.com/open-meteo/typescript-omfiles/issues/77)) ([b46aa65](https://github.com/open-meteo/typescript-omfiles/commit/b46aa65bec5e9c0977dde8d88ebf5a18487a5f87))
* bump actions/setup-node from 4 to 6 ([#76](https://github.com/open-meteo/typescript-omfiles/issues/76)) ([db072a8](https://github.com/open-meteo/typescript-omfiles/commit/db072a840c8ab2ef6590c2446ce05d629fdf920a))
* bump amannn/action-semantic-pull-request from 5.5.3 to 6.1.1 ([#79](https://github.com/open-meteo/typescript-omfiles/issues/79)) ([63bb34a](https://github.com/open-meteo/typescript-omfiles/commit/63bb34a329ed4b5d81c2ec6b1d99a97d7b8889ae))
* bump googleapis/release-please-action from 4 to 5 ([#78](https://github.com/open-meteo/typescript-omfiles/issues/78)) ([4048ef0](https://github.com/open-meteo/typescript-omfiles/commit/4048ef0f1fb58e6436a27d69fd9fd5eeabf53f01))
* bump the openmeteo group across 1 directory with 10 updates ([#81](https://github.com/open-meteo/typescript-omfiles/issues/81)) ([6062121](https://github.com/open-meteo/typescript-omfiles/commit/60621212443881be973e3a73fccce48642b6c2c0))
* change custom throwIfAborted to native one ([#72](https://github.com/open-meteo/typescript-omfiles/issues/72)) ([a4a3c37](https://github.com/open-meteo/typescript-omfiles/commit/a4a3c376ed2151918f8c91db9f2421ac2d034c0b))
* dependabot package-ecosystem config ([b0b6e47](https://github.com/open-meteo/typescript-omfiles/commit/b0b6e47de5c66d5e30d46362c8b9052624443469))
* **deps:** bump upstream C code ([#74](https://github.com/open-meteo/typescript-omfiles/issues/74)) ([99c4fa5](https://github.com/open-meteo/typescript-omfiles/commit/99c4fa5b68245b03aeec4feb8f03df3ac1993a1a))

## [0.0.15](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.14...v0.0.15) (2026-02-12)


### Features

* Support AbortSignal ([#70](https://github.com/open-meteo/typescript-omfiles/issues/70)) ([d6c00ca](https://github.com/open-meteo/typescript-omfiles/commit/d6c00ca7909a1eb61b0d0378a071757229a9b70e))


### Bug Fixes

* bump upstream for long string fix ([#68](https://github.com/open-meteo/typescript-omfiles/issues/68)) ([cb5dbf3](https://github.com/open-meteo/typescript-omfiles/commit/cb5dbf3e809f67093cfc16b7b4e5a717c36d13bc))
* unify types between browser and node ([#69](https://github.com/open-meteo/typescript-omfiles/issues/69)) ([bd8bf6d](https://github.com/open-meteo/typescript-omfiles/commit/bd8bf6d5ed3f62f136eaff590fc0eaf53d95589b))
* update packages ([#66](https://github.com/open-meteo/typescript-omfiles/issues/66)) ([a335ace](https://github.com/open-meteo/typescript-omfiles/commit/a335ace0301ab8ae2264ebac87c55d68adc5f721))

## [0.0.14](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.13...v0.0.14) (2026-02-03)


### Features

* better cache interface ([#62](https://github.com/open-meteo/typescript-omfiles/issues/62)) ([742ca1f](https://github.com/open-meteo/typescript-omfiles/commit/742ca1f4685471efdb1b04a2d9b6042aa52393b0))


### Bug Fixes

* improve readme and function signature ([61585cb](https://github.com/open-meteo/typescript-omfiles/commit/61585cb6f6386f626ba24768c56639d2640466bf))

## [0.0.13](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.12...v0.0.13) (2025-10-31)


### Bug Fixes

* asCachedReader needs to wait for fetchMetadata ([c39b687](https://github.com/open-meteo/typescript-omfiles/commit/c39b687613076cdda0abb9d3b293c35071501286))
* readme ([1210742](https://github.com/open-meteo/typescript-omfiles/commit/121074255ad35aaf80eec397f153f36ff7b458ea))

## [0.0.12](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.11...v0.0.12) (2025-10-14)


### Features

* improve tests and generics for read array ([#47](https://github.com/open-meteo/typescript-omfiles/issues/47)) ([ce78f2d](https://github.com/open-meteo/typescript-omfiles/commit/ce78f2d61207d1994853193be4994802ea91f2ad))
* support reading into sab ([#49](https://github.com/open-meteo/typescript-omfiles/issues/49)) ([96efed8](https://github.com/open-meteo/typescript-omfiles/commit/96efed820b9df64c5e4124d24e1e7590a8a15852))


### Bug Fixes

* support for missing scalar data types ([#50](https://github.com/open-meteo/typescript-omfiles/issues/50)) ([5db66cf](https://github.com/open-meteo/typescript-omfiles/commit/5db66cfd6a34632469a94f8e255f2e39bfe255d5))

## [0.0.11](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.10...v0.0.11) (2025-08-30)


### Bug Fixes

* first read trailer, then fallback to header based approach ([#43](https://github.com/open-meteo/typescript-omfiles/issues/43)) ([93e6ffd](https://github.com/open-meteo/typescript-omfiles/commit/93e6ffd9d3b92f2869abaeb286ee0d3dfede3881))

## [0.0.10](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.9...v0.0.10) (2025-08-28)


### Features

* add avx flag ([6189f7b](https://github.com/open-meteo/typescript-omfiles/commit/6189f7b3c3792baf9fcec42b5a2f4a9a5538d590))
* add option to disable etag validation ([#42](https://github.com/open-meteo/typescript-omfiles/issues/42)) ([fad805c](https://github.com/open-meteo/typescript-omfiles/commit/fad805cb5f6e122caab424296871c7e6cf9d80da))

## [0.0.9](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.8...v0.0.9) (2025-08-10)


### Features

* initialize reader by child name ([#39](https://github.com/open-meteo/typescript-omfiles/issues/39)) ([6fe65b3](https://github.com/open-meteo/typescript-omfiles/commit/6fe65b3ad1d68addef81b79aa1891dc989acf269))

## [0.0.8](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.7...v0.0.8) (2025-07-31)


### Bug Fixes

* improve build flags and minor fixes in decoder ([#36](https://github.com/open-meteo/typescript-omfiles/issues/36)) ([a60e50a](https://github.com/open-meteo/typescript-omfiles/commit/a60e50a89ed8cb08b9f4023af169f29fd6967f6d))

## [0.0.7](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.6...v0.0.7) (2025-07-30)


### Features

* block cache backend ([#34](https://github.com/open-meteo/typescript-omfiles/issues/34)) ([476a012](https://github.com/open-meteo/typescript-omfiles/commit/476a012c8bbd669098f7fcfa0bdfbbe516991697))


### Bug Fixes

* error during decoder init ([#35](https://github.com/open-meteo/typescript-omfiles/issues/35)) ([889c978](https://github.com/open-meteo/typescript-omfiles/commit/889c9786112da8566cbefa0107dd509c771ba159))
* inconsistencies in README ([a57b206](https://github.com/open-meteo/typescript-omfiles/commit/a57b206d2fb07d6d54bf0fabda77b0953907009f))
* more inconsistencies in README ([9653487](https://github.com/open-meteo/typescript-omfiles/commit/96534870d86a88a67bc3915da9cc06747f480e21))

## [0.0.6](https://github.com/open-meteo/typescript-omfiles/compare/v0.0.5...v0.0.6) (2025-06-15)


### Features

* export S3Backend ([a97a2af](https://github.com/open-meteo/typescript-omfiles/commit/a97a2afcfe30f094c6e17b823617366c77e20036))
* publish to npm via github actions ([#7](https://github.com/open-meteo/typescript-omfiles/issues/7)) ([7ef583d](https://github.com/open-meteo/typescript-omfiles/commit/7ef583d700908b9a9c91638c912e9fa454c6751b))
* restructure into two packages ([#6](https://github.com/open-meteo/typescript-omfiles/issues/6)) ([8e1a483](https://github.com/open-meteo/typescript-omfiles/commit/8e1a483dcbc8a830d1cc770d30a1a3a53ad778a3))


### Bug Fixes

* add missing .release-please-manifest.json ([e946af1](https://github.com/open-meteo/typescript-omfiles/commit/e946af11374d51ef3efd823b1e7190333097d1a8))
* Add verbose flag ([f88d7db](https://github.com/open-meteo/typescript-omfiles/commit/f88d7db88bd02db119fee884e3e667278f3aa41a))
* broken example in README.md ([477fc5e](https://github.com/open-meteo/typescript-omfiles/commit/477fc5e01f7eb22b7125ad8124eaeb69227b7321))
* improve esm and cjs modules ([#11](https://github.com/open-meteo/typescript-omfiles/issues/11)) ([8e90da9](https://github.com/open-meteo/typescript-omfiles/commit/8e90da9f4d8dcc1ecc2ddd37c3ac24b8b286e501))
* Module warnings ([#25](https://github.com/open-meteo/typescript-omfiles/issues/25)) ([83ad124](https://github.com/open-meteo/typescript-omfiles/commit/83ad12446c83e24e6a86f580c463787d5cab3b33))
* PR title and merged CHANGELOG.md path for release-please ([894583f](https://github.com/open-meteo/typescript-omfiles/commit/894583f742fd4a17ae780a72acfbab00569293b5))
* README.md formatting ([cb21094](https://github.com/open-meteo/typescript-omfiles/commit/cb21094b1a83d73d147907a4767a016b9cd5315e))
* release-please does not use node-workspace but extra-files instead ([d130b9c](https://github.com/open-meteo/typescript-omfiles/commit/d130b9c3699beab0e650515e9f68dcd02f2605d3))
* release-please node-workspace setup ([#13](https://github.com/open-meteo/typescript-omfiles/issues/13)) ([3a12ffc](https://github.com/open-meteo/typescript-omfiles/commit/3a12ffcb195cc8e1c0fae66ab8dc3f763674ae79))
* remove unknown option monorepo-tags ([ff08120](https://github.com/open-meteo/typescript-omfiles/commit/ff08120334c8f3d61eea6ce197a5b8d9da9350f7))
* single CHANGELOG.md file for all workspace packages ([84e5d3d](https://github.com/open-meteo/typescript-omfiles/commit/84e5d3d8edb5f1d11a73f46828b62679fc3e5871))
* unknown option in release-please-config.json ([1a04269](https://github.com/open-meteo/typescript-omfiles/commit/1a042693940fe6c9cdf30de03a5e9a6b53065952))
* warning about missing source files ([#27](https://github.com/open-meteo/typescript-omfiles/issues/27)) ([dd97161](https://github.com/open-meteo/typescript-omfiles/commit/dd971613b649f0237e30aa4e73aabc43b5d929fd))


### Reverts

* remove broken S3Backend for now ([#18](https://github.com/open-meteo/typescript-omfiles/issues/18)) ([0f5f56b](https://github.com/open-meteo/typescript-omfiles/commit/0f5f56b0ccae663383d26adb9d267747ce3bdac3))

## [0.0.5](https://github.com/open-meteo/typescript-omfiles/compare/omfiles-v0.0.4...omfiles-v0.0.5) (2025-05-23)


### Bug Fixes

* Add verbose flag ([f88d7db](https://github.com/open-meteo/typescript-omfiles/commit/f88d7db88bd02db119fee884e3e667278f3aa41a))

## [0.0.4](https://github.com/open-meteo/typescript-omfiles/compare/omfiles-v0.0.3...omfiles-v0.0.4) (2025-05-21)


### Bug Fixes

* broken example in README.md ([477fc5e](https://github.com/open-meteo/typescript-omfiles/commit/477fc5e01f7eb22b7125ad8124eaeb69227b7321))


### Reverts

* remove broken S3Backend for now ([#18](https://github.com/open-meteo/typescript-omfiles/issues/18)) ([0f5f56b](https://github.com/open-meteo/typescript-omfiles/commit/0f5f56b0ccae663383d26adb9d267747ce3bdac3))

## [0.0.3](https://github.com/open-meteo/typescript-omfiles/compare/omfiles-v0.0.2...omfiles-v0.0.3) (2025-05-21)


### Features

* export S3Backend ([a97a2af](https://github.com/open-meteo/typescript-omfiles/commit/a97a2afcfe30f094c6e17b823617366c77e20036))
* publish to npm via github actions ([#7](https://github.com/open-meteo/typescript-omfiles/issues/7)) ([7ef583d](https://github.com/open-meteo/typescript-omfiles/commit/7ef583d700908b9a9c91638c912e9fa454c6751b))
* restructure into two packages ([#6](https://github.com/open-meteo/typescript-omfiles/issues/6)) ([8e1a483](https://github.com/open-meteo/typescript-omfiles/commit/8e1a483dcbc8a830d1cc770d30a1a3a53ad778a3))


### Bug Fixes

* add missing .release-please-manifest.json ([e946af1](https://github.com/open-meteo/typescript-omfiles/commit/e946af11374d51ef3efd823b1e7190333097d1a8))
* improve esm and cjs modules ([#11](https://github.com/open-meteo/typescript-omfiles/issues/11)) ([8e90da9](https://github.com/open-meteo/typescript-omfiles/commit/8e90da9f4d8dcc1ecc2ddd37c3ac24b8b286e501))
* PR title and merged CHANGELOG.md path for release-please ([894583f](https://github.com/open-meteo/typescript-omfiles/commit/894583f742fd4a17ae780a72acfbab00569293b5))
* release-please does not use node-workspace but extra-files instead ([d130b9c](https://github.com/open-meteo/typescript-omfiles/commit/d130b9c3699beab0e650515e9f68dcd02f2605d3))
* release-please node-workspace setup ([#13](https://github.com/open-meteo/typescript-omfiles/issues/13)) ([3a12ffc](https://github.com/open-meteo/typescript-omfiles/commit/3a12ffcb195cc8e1c0fae66ab8dc3f763674ae79))
* remove unknown option monorepo-tags ([ff08120](https://github.com/open-meteo/typescript-omfiles/commit/ff08120334c8f3d61eea6ce197a5b8d9da9350f7))
* single CHANGELOG.md file for all workspace packages ([84e5d3d](https://github.com/open-meteo/typescript-omfiles/commit/84e5d3d8edb5f1d11a73f46828b62679fc3e5871))
* unknown option in release-please-config.json ([1a04269](https://github.com/open-meteo/typescript-omfiles/commit/1a042693940fe6c9cdf30de03a5e9a6b53065952))

## Changelog

All notable changes to this project will be documented in this file.

This project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) and [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/).
