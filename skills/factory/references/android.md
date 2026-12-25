# Android and Kotlin Multiplatform notes

**Finding the checks.** Read CI config first. Otherwise take tasks from the module's build file. Common ones: `testDebugUnitTest`, `assembleDebug`, `lintDebug`, `detekt`, `ktlintCheck`, `:shared:allTests`. With product flavors the names include the flavor, such as `testDevDebugUnitTest`. If `gradlew` is not executable in git, use `sh ./gradlew`.

**Keep the per-task check small.** Use the unit tests of the affected module. Leave `assemble` and `lint` for the final check unless the task changes the build, manifest or resources. Builds in several worktrees are slow and use a lot of memory.

**Files that everyone touches.** `libs.versions.toml`, `build.gradle(.kts)`, `settings.gradle(.kts)`, `AndroidManifest.xml`, the navigation graph, DI modules, Room `Database` classes and `strings.xml`. Give them to one early task. Parallel Room migrations always collide.

**Natural split.** Early task: dependencies, models, repository interfaces, empty navigation entries. Then in parallel: data layer, and screens built as stateless composables against the UI state in Contracts. Last: view models wired to both.

**Worth stating in `accept`.** Survives rotation and process death. Works offline or shows an error with retry. Has a tested Room migration when the schema changes. Content descriptions and 48dp touch targets. Release build still works if R8 rules are affected.

**Device tests.** `connectedAndroidTest` needs a running emulator, so do not make it a check unless the developer asked for it. Previews or JVM screenshot tests are safer.

**Ask the developer** before raising `minSdk`, adding a permission, changing signing or the application id, or migrating the build system or UI toolkit.
